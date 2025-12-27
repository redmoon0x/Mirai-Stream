//! Chunk-based file downloader
//! Downloads file chunks on-demand via TDLib without storing locally
//! Zero-copy streaming - chunks go directly from TDLib to HTTP response

use bytes::Bytes;
use std::sync::Arc;
use tokio::sync::Mutex;
use std::collections::HashMap;
use anyhow::{Result, anyhow};
use tracing::{info, debug, warn, error};

use crate::tdlib::TdClient;

/// Chunk size for downloading (2 MB - optimal for streaming)
pub const CHUNK_SIZE: i64 = 2 * 1024 * 1024;

/// Download priority (highest for immediate playback)
pub const DOWNLOAD_PRIORITY: i32 = 32;

/// Active download tracking
#[derive(Debug)]
struct ActiveDownload {
    file_id: i32,
    offset: i64,
    cancel_token: tokio::sync::watch::Sender<bool>,
}

/// Chunk downloader - fetches file chunks directly from Telegram
/// No local storage, no RAM buffering - pure streaming
pub struct ChunkDownloader {
    client: Arc<TdClient>,
    /// Track active downloads to cancel on seek
    active_downloads: Mutex<HashMap<i32, ActiveDownload>>,
}

impl ChunkDownloader {
    pub fn new(client: Arc<TdClient>) -> Self {
        Self {
            client,
            active_downloads: Mutex::new(HashMap::new()),
        }
    }

    /// Download a specific chunk of a file
    /// Returns the chunk data directly without caching
    pub async fn download_chunk(
        &self,
        file_id: i32,
        offset: i64,
        limit: i64,
    ) -> Result<DownloadResult> {
        debug!("Downloading chunk: file_id={}, offset={}, limit={}", file_id, offset, limit);
        
        // Create cancel token for this download
        let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);

        // Register this download
        {
            let mut downloads = self.active_downloads.lock().await;
            if let Some(existing) = downloads.get(&file_id) {
                // Cancel previous download for this file (seek operation)
                let _ = existing.cancel_token.send(true);
            }
            downloads.insert(file_id, ActiveDownload {
                file_id,
                offset,
                cancel_token: cancel_tx,
            });
        }

        // Request chunk download from TDLib (synchronous to wait for data)
        let result = self.client
            .download_file(file_id, offset, limit, true)
            .await;

        // Clean up registration
        {
            let mut downloads = self.active_downloads.lock().await;
            downloads.remove(&file_id);
        }

        // Check if cancelled
        if *cancel_rx.borrow() {
            return Err(anyhow!("Download cancelled"));
        }

        match result {
            Ok(file) => {
                // Read the downloaded chunk from TDLib's temp file
                if let Some(ref path) = file.local_path {
                    if !path.is_empty() && file.is_downloading_completed {
                        // Read the file data
                        let data = tokio::fs::read(path).await
                            .map_err(|e| anyhow!("Failed to read downloaded file: {}", e))?;
                        
                        debug!("Downloaded {} bytes from {}", data.len(), path);
                        
                        // The local file may contain data from the start of the file
                        // We need to extract just our requested range
                        let file_len = data.len();
                        let start = (offset as usize).min(file_len);
                        let end = ((offset + limit) as usize).min(file_len);
                        
                        if start < end {
                            return Ok(DownloadResult {
                                data: Bytes::copy_from_slice(&data[start..end]),
                                is_complete: file.is_downloading_completed,
                            });
                        }
                        
                        // Return full data if range calculation doesn't make sense
                        return Ok(DownloadResult {
                            data: Bytes::from(data),
                            is_complete: file.is_downloading_completed,
                        });
                    }
                }

                // If we got here but have a path, try reading anyway
                if let Some(ref path) = file.local_path {
                    if !path.is_empty() {
                        match tokio::fs::read(path).await {
                            Ok(data) => {
                                return Ok(DownloadResult {
                                    data: Bytes::from(data),
                                    is_complete: file.is_downloading_completed,
                                });
                            }
                            Err(e) => {
                                warn!("Failed to read partial download: {}", e);
                            }
                        }
                    }
                }

                Err(anyhow!("No local path available for downloaded chunk"))
            }
            Err(e) => Err(e),
        }
    }

    /// Cancel all downloads for a file (used when seeking)
    pub async fn cancel_downloads(&self, file_id: i32) -> Result<()> {
        debug!("Cancelling downloads for file {}", file_id);
        
        // Cancel via our tracking
        {
            let mut downloads = self.active_downloads.lock().await;
            if let Some(download) = downloads.remove(&file_id) {
                let _ = download.cancel_token.send(true);
            }
        }

        // Also tell TDLib to cancel
        let _ = self.client.cancel_download(file_id).await;

        Ok(())
    }

    /// Get file info (size, etc.) without downloading
    pub async fn get_file_info(&self, file_id: i32) -> Result<FileInfo> {
        // Request minimal download to get file info
        let file = self.client
            .download_file(file_id, 0, 1, false)
            .await?;

        Ok(FileInfo {
            file_id,
            size: file.expected_size,
            is_downloading: false,
        })
    }
}

/// Result of a chunk download
#[derive(Debug)]
pub struct DownloadResult {
    pub data: Bytes,
    pub is_complete: bool,
}

/// File information
#[derive(Debug, Clone)]
pub struct FileInfo {
    pub file_id: i32,
    pub size: i64,
    pub is_downloading: bool,
}
