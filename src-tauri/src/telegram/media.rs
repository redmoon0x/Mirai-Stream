use super::transfer::CHUNK_SIZE;
use super::{handle_flood_wait, is_stale_file_reference, TelegramClient};
use crate::error::AppError;
use grammers_client::media::{Media, PhotoSize};
use grammers_client::message::Message;
use grammers_client::Client;
use grammers_session::types::{PeerId, PeerRef};
use std::time::Duration;
use tracing::{info, warn};

fn thumbnail_area(size: &PhotoSize) -> i64 {
    match size {
        PhotoSize::Size(s) => i64::from(s.width) * i64::from(s.height),
        PhotoSize::Progressive(s) => i64::from(s.width) * i64::from(s.height),
        PhotoSize::Cached(s) => i64::from(s.width) * i64::from(s.height),
        _ => 0,
    }
}

async fn fetch_message(
    client: &Client,
    peer: PeerRef,
    message_id: i32,
) -> Result<Message, AppError> {
    const MAX_RETRIES: u32 = 3;
    let mut retry_count = 0;
    loop {
        match client.get_messages_by_id(peer, &[message_id]).await {
            Ok(msgs) => {
                let message = msgs
                    .first()
                    .ok_or(AppError::NotFound("Message not found".into()))?
                    .as_ref()
                    .ok_or(AppError::NotFound("Message was deleted".into()))?;
                return Ok(message.clone());
            }
            Err(e) => {
                // A flood wait isn't transient — burning retries on a 200ms
                // backoff just fails faster. Wait it out instead.
                if handle_flood_wait(&e).await {
                    continue;
                }
                retry_count += 1;
                if retry_count >= MAX_RETRIES {
                    return Err(AppError::from_invocation_with_prefix(
                        e,
                        &format!("Failed to get message after {} retries: ", MAX_RETRIES),
                    ));
                }
                warn!(
                    "Retry {}/{} getting message {}: {}",
                    retry_count, MAX_RETRIES, message_id, e
                );
                tokio::time::sleep(Duration::from_millis(500 * retry_count as u64)).await;
            }
        }
    }
}

impl TelegramClient {
    /// grammers 0.12's `get_messages_by_id` filters responses by comparing the
    /// message's peer id with the requested one. Saved Messages messages arrive
    /// with the concrete self user id, while the "me" source is addressed with
    /// the self-user sentinel, so the filter would drop every result. Look
    /// Saved Messages up under the concrete id instead.
    async fn message_lookup_peer(&self, peer: PeerRef) -> PeerRef {
        if peer.id != PeerId::self_user() {
            return peer;
        }
        match self.get_cached_user().await {
            Ok(me) => me
                .id()
                .bare_id()
                .and_then(PeerId::user)
                .map(|id| id.to_ambient_ref())
                .unwrap_or(peer),
            Err(_) => peer,
        }
    }

    /// Fetch a message by ID via the shared cache. `try_get_with` coalesces
    /// concurrent lookups for the same message into a single Telegram RPC.
    async fn get_message_cached(
        &self,
        source: &str,
        peer: PeerRef,
        message_id: i32,
    ) -> Result<Message, AppError> {
        let cache_key = format!("{}:{}", source, message_id);
        let client = self.client_snapshot()?;
        let peer = self.message_lookup_peer(peer).await;
        self.message_cache
            .try_get_with(cache_key, async move {
                fetch_message(&client, peer, message_id).await
            })
            .await
            .map_err(|e| (*e).clone())
    }

    /// Drop a cached message so the next lookup refetches it. Used when Telegram
    /// rejects the document's file reference as expired.
    pub(crate) async fn invalidate_message(&self, source: &str, message_id: i32) {
        let cache_key = format!("{}:{}", source, message_id);
        self.message_cache.invalidate(&cache_key).await;
    }

    /// Fetch a byte range from a Telegram document through the shared block
    /// cache and global transfer budget.
    pub async fn stream_file_chunk(
        &self,
        message_id: i32,
        source_id: Option<String>,
        offset: i64,
        limit: i32,
    ) -> Result<Vec<u8>, AppError> {
        if limit <= 0 {
            return Ok(Vec::new());
        }

        let source = source_id.unwrap_or_else(|| "me".to_string());
        let peer = self.resolve_source_peer(&source).await?;
        let msg = self.get_message_cached(&source, peer, message_id).await?;
        let client = self.client_snapshot()?;

        let media = msg
            .media()
            .ok_or_else(|| AppError::NotFound("No media in message".into()))?;

        if offset == 0 {
            if let Media::Document(ref doc) = media {
                info!(
                    "Starting stream: name={}, size={}, chunk_size={}",
                    doc.name().unwrap_or(""),
                    doc.size().unwrap_or(0),
                    CHUNK_SIZE
                );
            }
        }

        let start = offset.max(0);
        let end = start + i64::from(limit);
        let last_index = (end - 1) / CHUNK_SIZE;
        let mut index = start / CHUNK_SIZE;
        let mut data = Vec::with_capacity(limit as usize);

        while index <= last_index {
            let block = match self
                .fetch_chunk_block(&source, &client, message_id, &media, index)
                .await
            {
                Ok(block) => block,
                Err(e) => {
                    if matches!(e, AppError::StaleFileReference(_)) {
                        warn!(
                            "Stale file reference for message {} ({}), refetching",
                            message_id, e
                        );
                        self.invalidate_message(&source, message_id).await;
                    }
                    return Err(e);
                }
            };

            if block.is_empty() {
                break;
            }

            let block_start = index * CHUNK_SIZE;
            let from = (start - block_start).max(0) as usize;
            if from < block.len() {
                let to = (end - block_start).min(block.len() as i64).max(0) as usize;
                if to > from {
                    data.extend_from_slice(&block[from..to]);
                }
            }

            // A short block means Telegram reached the end of the file.
            if block.len() < CHUNK_SIZE as usize || index == last_index {
                break;
            }
            index += 1;
        }

        if !data.is_empty() && offset % (CHUNK_SIZE * 10) == 0 {
            info!(
                "Streamed {} bytes for message {} at offset {}",
                data.len(),
                message_id,
                offset
            );
        }

        Ok(data)
    }

    pub async fn get_file_info(
        &self,
        message_id: i32,
        source_id: Option<String>,
    ) -> Result<(i64, String, Option<i32>), AppError> {
        let source = source_id.unwrap_or_else(|| "me".to_string());
        let peer = self.resolve_source_peer(&source).await?;
        let msg = self.get_message_cached(&source, peer, message_id).await?;

        match msg.media() {
            Some(Media::Document(d)) => {
                let size = d
                    .size()
                    .ok_or_else(|| AppError::NotFound("Missing file size".to_string()))?
                    as i64;
                Ok((
                    size,
                    d.mime_type()
                        .unwrap_or("application/octet-stream")
                        .to_string(),
                    d.duration().map(|secs| secs.round() as i32),
                ))
            }
            _ => Err(AppError::NotFound("Not a document".to_string())),
        }
    }

    async fn download_thumbnail_bytes(
        &self,
        client: &Client,
        message_id: i32,
        media: &Media,
    ) -> Result<Vec<u8>, AppError> {
        let Media::Document(ref doc) = media else {
            return Err(AppError::NotFound("Not a document".to_string()));
        };
        let thumbs = doc.thumbs();
        if thumbs.is_empty() {
            return Err(AppError::NotFound("No thumbnails available".to_string()));
        }
        let thumb = thumbs
            .iter()
            .max_by_key(|t| thumbnail_area(t))
            .ok_or_else(|| AppError::NotFound("No suitable thumbnail size found".into()))?;

        let max_size = 1024 * 1024;
        let mut attempts = 0;
        let mut data = Vec::new();

        loop {
            let mut download = client.iter_download(thumb).chunk_size(65536);
            let mut failed = None;
            let mut timed_out = false;

            loop {
                match tokio::time::timeout(Duration::from_secs(30), download.next()).await {
                    Ok(Ok(Some(chunk))) => {
                        data.extend_from_slice(&chunk);
                        if data.len() > max_size {
                            warn!(
                                "Thumbnail for message {} exceeded 1MB, truncating",
                                message_id
                            );
                            break;
                        }
                    }
                    Ok(Ok(None)) => break,
                    Ok(Err(e)) => {
                        failed = Some(e);
                        break;
                    }
                    Err(_) => {
                        timed_out = true;
                        break;
                    }
                }
            }

            if let Some(e) = failed {
                if is_stale_file_reference(&e) {
                    return Err(AppError::StaleFileReference(e.to_string()));
                }
                if handle_flood_wait(&e).await && attempts < 3 {
                    attempts += 1;
                    continue;
                }
                if attempts < 3 {
                    attempts += 1;
                    data.clear();
                    tokio::time::sleep(Duration::from_millis(100 * attempts as u64)).await;
                    continue;
                }
                return Err(AppError::from_invocation_with_prefix(e, "Download failed: "));
            }

            if timed_out && attempts < 3 {
                attempts += 1;
                data.clear();
                continue;
            }

            if data.is_empty() {
                if attempts < 3 {
                    attempts += 1;
                    continue;
                }
                return Err(AppError::NotFound(
                    "Failed to download thumbnail data".to_string(),
                ));
            }
            return Ok(data);
        }
    }

    /// Get thumbnail bytes for a video message
    pub async fn get_thumbnail(
        &self,
        message_id: i32,
        source_id: Option<String>,
    ) -> Result<Vec<u8>, AppError> {
        let source = source_id.unwrap_or_else(|| "me".to_string());
        let cache_key = format!("{}:{}", source, message_id);
        let peer = self.resolve_source_peer(&source).await?;
        let msg = self.get_message_cached(&source, peer, message_id).await?;
        let media = msg
            .media()
            .ok_or_else(|| AppError::NotFound("No media in message".into()))?;
        let client = self.client_snapshot()?;
        let this = self.clone();

        let result = self
            .thumb_cache
            .try_get_with(cache_key, async move {
                this.download_thumbnail_bytes(&client, message_id, &media)
                    .await
            })
            .await
            .map_err(|e| (*e).clone());

        match result {
            Ok(data) => Ok(data),
            Err(e) => {
                if matches!(e, AppError::StaleFileReference(_)) {
                    warn!(
                        "Stale file reference for thumbnail {} ({}), refetching",
                        message_id, e
                    );
                    self.invalidate_message(&source, message_id).await;
                }
                Err(e)
            }
        }
    }
}
