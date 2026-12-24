use super::{handle_flood_wait, is_stale_file_reference, TelegramClient};
use crate::error::AppError;
use grammers_client::types::photo_sizes::PhotoSize;
use grammers_client::types::{Chat, Message};
use std::time::{Duration, Instant};
use tracing::{error, info, warn};

/// A cached Message pins the document's file_reference, and Telegram expires
/// those. Kept well inside the expiry window so a paused stream never resumes
/// onto a dead reference.
// ponytail: fixed TTL; the FILE_REFERENCE_EXPIRED branch in stream_file_chunk is
// the backstop for when Telegram expires one sooner.
const MESSAGE_CACHE_TTL: Duration = Duration::from_secs(10 * 60);

impl TelegramClient {
    /// Fetch a message by ID via the shared LRU cache, avoiding redundant
    /// Telegram API calls when the same message is looked up more than once
    /// (e.g. get_file_info followed by the first stream_file_chunk call).
    async fn get_message_cached(&self, source: &str, chat: &Chat, message_id: i32) -> Result<Message, AppError> {
        use std::time::Duration;

        let cache_key = format!("{}:{}", source, message_id);

        if let Some((fetched_at, cached)) = self.message_cache.read().await.1.get(&cache_key) {
            // An entry older than the TTL still holds a file_reference Telegram
            // may have expired; refetching is cheaper than a failed download.
            if fetched_at.elapsed() < MESSAGE_CACHE_TTL {
                return Ok(cached.clone());
            }
        }

        const MAX_RETRIES: u32 = 3;
        let fetched_msg = {
            let client_guard = self.client.read().await;
            let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

            let mut retry_count = 0;
            loop {
                match client.get_messages_by_id(chat, &[message_id]).await {
                    Ok(msgs) => {
                        let message = msgs
                            .first()
                            .ok_or(AppError::NotFound("Message not found".into()))?
                            .as_ref()
                            .ok_or(AppError::NotFound("Message was deleted".into()))?;
                        break message.clone();
                    }
                    Err(e) => {
                        // A flood wait isn't transient â€” burning retries on a
                        // 200ms backoff just fails faster. Wait it out instead,
                        // without spending a retry.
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
                        // Long enough to sit through a reconnect (see init).
                        tokio::time::sleep(Duration::from_millis(500 * retry_count as u64)).await;
                    }
                }
            }
        };

        // Store in cache for future lookups (LRU with max 10 entries)
        const MAX_CACHE: usize = 10;
        let (order, map) = &mut *self.message_cache.write().await;
        // Refreshing an existing key must not leave a second copy in `order`, or
        // a later eviction drops a live entry.
        order.retain(|key| key != &cache_key);
        if map.len() >= MAX_CACHE {
            if let Some(old_key) = order.pop_front() {
                map.remove(&old_key);
            }
        }
        order.push_back(cache_key.clone());
        map.insert(cache_key, (Instant::now(), fetched_msg.clone()));

        Ok(fetched_msg)
    }

    /// Drop a cached message so the next lookup refetches it. Used when Telegram
    /// rejects the document's file reference as expired.
    async fn invalidate_message(&self, source: &str, message_id: i32) {
        let cache_key = format!("{}:{}", source, message_id);
        let (order, map) = &mut *self.message_cache.write().await;
        order.retain(|key| key != &cache_key);
        map.remove(&cache_key);
    }

    // Core Streaming Function - Zero-Storage MTProto streaming (OPTIMIZED: uses cached user)
    // With timeout, retry logic, and robust error handling for smooth streaming
    pub async fn stream_file_chunk(
        &self,
        message_id: i32,
        source_id: Option<String>,
        offset: i64,
        limit: i32,
    ) -> Result<Vec<u8>, AppError> {
        use std::time::Duration;
        use tokio::time::timeout;

        // Telegram serves 512KB per round-trip; on a congested DC that can take
        // far longer than 15s. Timing out early just burns retries and leaves
        // the player with a truncated stream.
        const CHUNK_TIMEOUT: Duration = Duration::from_secs(45);
        const MAX_RETRIES: u32 = 3; // Maximum retry attempts
        const CHUNK_SIZE: i32 = 524288; // 512KB chunks - maximum allowed by grammers library

        // Get chat to fetch from (default to "me")
        let source = source_id.unwrap_or_else(|| "me".to_string());
        let chat = self.get_chat_by_source_id(&source).await?;
        let msg = self.get_message_cached(&source, &chat, message_id).await?;

        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        // Get media from message
        let media = msg.media().ok_or(AppError::NotFound("No media in message".into()))?;

        // Log video info for debugging (only on first chunk to reduce log spam)
        if offset == 0 {
            if let grammers_client::types::Media::Document(ref doc) = media {
                info!(
                    "Starting stream: name={}, size={}, chunk_size={}",
                    doc.name(),
                    doc.size(),
                    CHUNK_SIZE
                );
            }
        }

        // Wrap media in Downloadable enum
        let downloadable = grammers_client::types::Downloadable::Media(media);

        // Calculate chunk positioning.
        // grammers' `skip_chunks` computes `limit * n` in **i32** before widening
        // to i64, so the product has to stay below i32::MAX or release builds
        // silently corrupt the offset: 4000 * 524288 = 2_097_152_000.
        const MAX_SAFE_SKIP: i32 = 4000;
        debug_assert!(
            (MAX_SAFE_SKIP as i64) * (CHUNK_SIZE as i64) <= i32::MAX as i64,
            "skip_chunks would overflow the i32 multiply inside grammers"
        );

        let total_chunks_to_skip = offset / CHUNK_SIZE as i64;
        let offset_in_chunk = (offset % CHUNK_SIZE as i64) as usize;

        let mut download = client.iter_download(&downloadable).chunk_size(CHUNK_SIZE);

        // Apply skip_chunks in safe increments to avoid i32 overflow
        let mut remaining_skip = total_chunks_to_skip;
        while remaining_skip > 0 {
            let skip_now = remaining_skip.min(MAX_SAFE_SKIP as i64) as i32;
            download = download.skip_chunks(skip_now);
            remaining_skip -= skip_now as i64;
        }

        let mut chunk_data = Vec::with_capacity(limit as usize);
        let mut remaining = limit as usize;
        let mut is_first_chunk = true;
        let mut consecutive_errors = 0;

        while remaining > 0 {
            // Apply timeout to prevent indefinite hangs
            let chunk_result = timeout(CHUNK_TIMEOUT, download.next()).await;

            match chunk_result {
                Ok(Ok(Some(bytes))) => {
                    consecutive_errors = 0; // Reset error counter on success

                    // For the first chunk, skip to the correct offset within the chunk
                    let start = if is_first_chunk { offset_in_chunk } else { 0 };
                    is_first_chunk = false;

                    if start >= bytes.len() {
                        continue; // Edge case: offset beyond this chunk
                    }

                    let available = &bytes[start..];
                    let to_take = remaining.min(available.len());
                    chunk_data.extend_from_slice(&available[..to_take]);
                    remaining -= to_take;
                }
                Ok(Ok(None)) => {
                    // End of file reached
                    break;
                }
                Ok(Err(e)) => {
                    // See get_message_cached: wait out flood limits rather than
                    // spending the retry budget on them.
                    if handle_flood_wait(&e).await {
                        continue;
                    }
                    // A stale file reference is dropped from the cache and the call fails, so the
                    // caller's retry refetches the Message and gets a current one.
                    if is_stale_file_reference(&e) {
                        warn!(
                            "Stale file reference for message {} ({}), refetching",
                            message_id, e
                        );
                        self.invalidate_message(&source, message_id).await;
                        return Err(AppError::StaleFileReference(e.to_string()));
                    }
                    consecutive_errors += 1;
                    if consecutive_errors >= MAX_RETRIES {
                        error!(
                            "Download error after {} retries at offset {}: {}",
                            MAX_RETRIES, offset, e
                        );
                        return Err(AppError::from_invocation_with_prefix(e, "Download error: "));
                    }
                    warn!(
                        "Transient download error (retry {}): {}",
                        consecutive_errors, e
                    );
                    // Brief pause before retry
                    tokio::time::sleep(Duration::from_millis(100 * consecutive_errors as u64))
                        .await;
                    continue;
                }
                Err(_timeout_err) => {
                    consecutive_errors += 1;
                    if consecutive_errors >= MAX_RETRIES {
                        error!(
                            "Chunk download timed out after {} attempts at offset {}",
                            MAX_RETRIES, offset
                        );
                        return Err(AppError::Network("Chunk download timed out".to_string()));
                    }
                    warn!(
                        "Chunk download timeout (retry {}/{}), continuing...",
                        consecutive_errors, MAX_RETRIES
                    );
                    // Brief pause before retry
                    tokio::time::sleep(Duration::from_millis(100 * consecutive_errors as u64))
                        .await;
                    continue;
                }
            }
        }

        // Only log completion for successful non-empty chunks
        if !chunk_data.is_empty() && offset % (CHUNK_SIZE as i64 * 10) == 0 {
            info!(
                "Streamed {} bytes for message {} at offset {}",
                chunk_data.len(),
                message_id,
                offset
            );
        }

        Ok(chunk_data)
    }

    pub async fn get_file_info(
        &self,
        message_id: i32,
        source_id: Option<String>,
    ) -> Result<(i64, String, Option<i32>), AppError> {
        let source = source_id.unwrap_or_else(|| "me".to_string());
        let chat = self.get_chat_by_source_id(&source).await?;
        let msg = self.get_message_cached(&source, &chat, message_id).await?;

        match msg.media() {
            Some(grammers_client::types::Media::Document(d)) => Ok((
                d.size() as i64,
                d.mime_type()
                    .unwrap_or("application/octet-stream")
                    .to_string(),
                d.duration().map(|secs| secs.round() as i32),
            )),
            _ => Err(AppError::NotFound("Not a document".to_string())),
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

        // The grid asks for the same thumbnails on every scroll and re-render.
        if let Some(cached) = self.thumb_cache.read().await.get(&cache_key) {
            return Ok(cached.clone());
        }

        // Resolve the chat before taking the client lock (see list_media_from_source).
        let chat = self.get_chat_by_source_id(&source).await?;
        let msg = self.get_message_cached(&source, &chat, message_id).await?;

        // Clone the client so the download does not hold the lock open: `init`
        // and `logout` take it for writing and would otherwise stall behind it.
        let client = {
            let guard = self.client.read().await;
            guard.as_ref().cloned().ok_or(AppError::NotInitialized)?
        };

        let media = msg.media().ok_or(AppError::NotFound("No media in message".into()))?;

        let thumb_data = match media {
            grammers_client::types::Media::Document(ref doc) => {
                let thumbs = doc.thumbs();
                if thumbs.is_empty() {
                    return Err(AppError::NotFound("No thumbnails available".to_string()));
                }

                // Select the best quality thumbnail: the most detailed one, but
                // not too big.
                let thumb = thumbs
                    .iter()
                    .max_by_key(|t| match t {
                        PhotoSize::Size(s) => s.width * s.height,
                        PhotoSize::Progressive(s) => s.width * s.height,
                        _ => 0,
                    })
                    .ok_or(AppError::NotFound("No suitable thumbnail size found".into()))?;

                let downloadable =
                    grammers_client::types::Downloadable::PhotoSize(thumb.clone());
                let mut download = client.iter_download(&downloadable).chunk_size(65536);

                let mut data = Vec::new();
                let max_size = 1024 * 1024; // Cap at 1MB for safety

                loop {
                    match download.next().await {
                        Ok(Some(chunk)) => {
                            data.extend_from_slice(&chunk);
                            if data.len() > max_size {
                                warn!(
                                    "Thumbnail for message {} exceeded 1MB, truncating",
                                    message_id
                                );
                                break;
                            }
                        }
                        Ok(None) => break,
                        Err(e) => {
                            // Same stale-reference handling as stream_file_chunk:
                            // the thumb is fetched with the Message's own
                            // file_reference, so an old cached Message fails here
                            // too. Drop it so the next request refetches.
                            if is_stale_file_reference(&e) {
                                warn!(
                                    "Stale file reference for thumbnail {} ({}), refetching",
                                    message_id, e
                                );
                                self.invalidate_message(&source, message_id).await;
                                return Err(AppError::StaleFileReference(e.to_string()));
                            }
                            return Err(AppError::from_invocation_with_prefix(e, "Download failed: "));
                        }
                    }
                }

                if data.is_empty() {
                    return Err(AppError::NotFound("Failed to download thumbnail data".to_string()));
                }

                data
            }
            _ => return Err(AppError::NotFound("Not a document".to_string())),
        };

        // Bounded: enough thumbnails to cover a couple of screens of grid.
        const MAX_THUMBS: usize = 256;
        {
            let mut cache = self.thumb_cache.write().await;
            if cache.len() >= MAX_THUMBS {
                cache.clear();
            }
            cache.insert(cache_key, thumb_data.clone());
        }

        Ok(thumb_data)
    }
}
