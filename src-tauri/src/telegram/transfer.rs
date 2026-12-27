use super::{flood_wait_secs, is_stale_file_reference, TelegramClient};
use crate::error::AppError;
use grammers_client::media::{Downloadable, Media};
use grammers_client::tl;
use grammers_client::{Client, InvocationError};
use grammers_session::Session as _;
use moka::future::Cache;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tracing::{info, warn};

/// Telegram's hard limit for a single upload.getFile request.
pub const CHUNK_SIZE: i64 = 512 * 1024;
/// Global cap on concurrent media-chunk RPCs. Metadata and UI calls use the
/// same connection pool but are not gated by this budget.
const TRANSFER_CONCURRENCY: usize = 8;
const CHUNK_CACHE_BYTES: u64 = 96 * 1024 * 1024;
const CHUNK_CACHE_TTL: Duration = Duration::from_secs(60);
const MAX_BLOCK_ATTEMPTS: u32 = 8;

#[derive(Clone, Hash, Eq, PartialEq, Debug)]
struct ChunkKey {
    source: String,
    message_id: i32,
    media_id: i64,
    index: i64,
}

fn media_identity(media: &Media) -> i64 {
    match media {
        Media::Document(doc) => doc.id(),
        Media::Photo(photo) => photo.id(),
        _ => 0,
    }
}

/// Byte-bounded, single-flight cache of 512 KiB Telegram file blocks, shared by
/// every HTTP range request and offline download.
#[derive(Clone)]
pub struct ChunkCache {
    cache: Cache<ChunkKey, Vec<u8>>,
    semaphore: Arc<Semaphore>,
}

impl Default for ChunkCache {
    fn default() -> Self {
        Self::new()
    }
}

impl ChunkCache {
    pub fn new() -> Self {
        let cache = Cache::builder()
            .weigher(|_key, value: &Vec<u8>| value.len().clamp(1, u32::MAX as usize) as u32)
            .max_capacity(CHUNK_CACHE_BYTES)
            .time_to_live(CHUNK_CACHE_TTL)
            .build();
        Self {
            cache,
            semaphore: Arc::new(Semaphore::new(TRANSFER_CONCURRENCY)),
        }
    }
}

fn file_migrate_dc(err: &InvocationError) -> Option<i32> {
    match err {
        InvocationError::Rpc(rpc) if rpc.is("FILE_MIGRATE") || rpc.code == 303 => {
            rpc.value.map(|v| v as i32)
        }
        _ => None,
    }
}

/// Copy the current account's authorization to a datacenter whose permanent auth
/// key has no user bound yet. grammers does this internally for its own download
/// iterator; raw `upload.getFile` calls need to do it once per DC.
async fn ensure_dc_authorized(
    client: &Client,
    home_dc: i32,
    target_dc: i32,
) -> Result<(), AppError> {
    let exported = client
        .invoke(&tl::functions::auth::ExportAuthorization { dc_id: target_dc })
        .await
        .map_err(AppError::from)?;
    let tl::enums::auth::ExportedAuthorization::Authorization(exported) = exported;
    client
        .invoke_in_dc(
            target_dc,
            &tl::functions::auth::ImportAuthorization {
                id: exported.id,
                bytes: exported.bytes,
            },
        )
        .await
        .map_err(AppError::from)?;
    info!(
        "Authorized datacenter {} for media transfer (home {})",
        target_dc, home_dc
    );
    Ok(())
}

async fn fetch_block_raw(
    client: &Client,
    location: tl::enums::InputFileLocation,
    mut dc_id: i32,
    home_dc: i32,
    offset: i64,
    limit: i32,
) -> Result<Vec<u8>, AppError> {
    let request = tl::functions::upload::GetFile {
        precise: true,
        cdn_supported: false,
        location,
        offset,
        limit,
    };

    let mut attempt: u32 = 0;
    loop {
        match client.invoke_in_dc(dc_id, &request).await {
            Ok(tl::enums::upload::File::File(file)) => return Ok(file.bytes),
            Ok(tl::enums::upload::File::CdnRedirect(_)) => {
                return Err(AppError::Network(
                    "Telegram requested a CDN download, which is not supported".to_string(),
                ));
            }
            Err(err) => {
                if let Some(new_dc) = file_migrate_dc(&err) {
                    if new_dc > 0 && new_dc != dc_id {
                        warn!(
                            "File migrated from DC {} to DC {}, retrying",
                            dc_id, new_dc
                        );
                        dc_id = new_dc;
                        continue;
                    }
                }

                if err.is("AUTH_KEY_UNREGISTERED") && dc_id != home_dc {
                    ensure_dc_authorized(client, home_dc, dc_id).await?;
                    continue;
                }

                if let Some(secs) = flood_wait_secs(&err) {
                    if secs <= 60 {
                        warn!("FLOOD_WAIT: sleeping {}s before retrying chunk", secs);
                        tokio::time::sleep(Duration::from_secs(u64::from(secs) + 1)).await;
                        continue;
                    }
                    return Err(AppError::from_invocation_with_prefix(err, "Download error: "));
                }

                if is_stale_file_reference(&err) {
                    return Err(AppError::StaleFileReference(err.to_string()));
                }

                attempt += 1;
                let transient = matches!(
                    err,
                    InvocationError::Io(_) | InvocationError::Transport(_) | InvocationError::Dropped(_)
                );
                if transient && attempt < MAX_BLOCK_ATTEMPTS {
                    let delay_ms = (200u64 << (attempt - 1).min(4)).min(3_000);
                    warn!(
                        "Transient chunk error at offset {} (attempt {}/{}): {}",
                        offset, attempt, MAX_BLOCK_ATTEMPTS, err
                    );
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    continue;
                }

                return Err(AppError::from_invocation_with_prefix(
                    err,
                    "Download error: ",
                ));
            }
        }
    }
}

impl TelegramClient {
    /// Fetch one 512 KiB-aligned block, serving it from the shared cache when
    /// possible and coalescing concurrent requests for the same block.
    pub(crate) async fn fetch_chunk_block(
        &self,
        source: &str,
        client: &Client,
        message_id: i32,
        media: &Media,
        index: i64,
    ) -> Result<Vec<u8>, AppError> {
        if index < 0 {
            return Err(AppError::InvalidInput("Negative chunk index".into()));
        }
        let location = media
            .to_raw_input_location()
            .ok_or_else(|| AppError::NotFound("Media is not downloadable".into()))?;
        let home_dc = self
            .session_arc()?
            .home_dc_id()
            .map_err(|e| AppError::Io(e.to_string()))?;
        let dc_id = media.dc_id().unwrap_or(home_dc);

        let key = ChunkKey {
            source: source.to_string(),
            message_id,
            media_id: media_identity(media),
            index,
        };
        let cache = self.chunk_cache.cache.clone();
        let semaphore = Arc::clone(&self.chunk_cache.semaphore);
        let client = client.clone();
        let offset = index * CHUNK_SIZE;

        cache
            .try_get_with(key, async move {
                let _permit = semaphore
                    .acquire()
                    .await
                    .map_err(|e| AppError::Network(e.to_string()))?;
                fetch_block_raw(
                    &client,
                    location,
                    dc_id,
                    home_dc,
                    offset,
                    CHUNK_SIZE as i32,
                )
                .await
            })
            .await
            .map_err(|err| (*err).clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grammers_mtsender::RpcError;

    fn rpc(code: i32, message: &str) -> InvocationError {
        InvocationError::Rpc(RpcError::from(tl::types::RpcError {
            error_code: code,
            error_message: message.to_string(),
        }))
    }

    #[test]
    fn file_migrate_reads_the_target_datacenter() {
        assert_eq!(file_migrate_dc(&rpc(303, "FILE_MIGRATE_4")), Some(4));
        assert_eq!(file_migrate_dc(&rpc(400, "FILE_ID_INVALID")), None);
    }

    #[test]
    fn chunk_size_is_telegram_maximum() {
        assert_eq!(CHUNK_SIZE, 524288);
    }
}
