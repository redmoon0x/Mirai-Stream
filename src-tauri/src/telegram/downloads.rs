use super::TelegramClient;
use crate::error::AppError;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// A download that is currently running, for the downloads panel.
#[derive(serde::Serialize, Clone, Debug)]
pub struct ActiveDownload {
    pub message_id: i32,
    pub source_id: String,
    pub file_name: String,
    pub downloaded: i64,
    pub total: i64,
}

pub(super) struct DownloadHandle {
    info: ActiveDownload,
    cancel: Arc<AtomicBool>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
pub struct OfflineFile {
    pub message_id: i32,
    pub source_id: String,
    pub file_name: String,
    pub file_size: i64,
    pub local_path: String,
}

impl TelegramClient {
    fn downloads_path(&self) -> Result<PathBuf, AppError> {
        let path = self.data_dir.join("downloads");
        std::fs::create_dir_all(&path)?;
        Ok(path)
    }

    /// Start an offline download, registering it so the UI can list and cancel it.
    pub async fn download_offline(
        &self,
        message_id: i32,
        source_id: Option<String>,
        file_name: String,
        // Optional sink for (downloaded, total) byte counts, so the UI can show
        // real progress instead of a frozen button.
        progress: Option<tokio::sync::mpsc::UnboundedSender<(i64, i64)>>,
    ) -> Result<OfflineFile, AppError> {
        let source = source_id.clone().unwrap_or_else(|| "me".to_string());
        let key = format!("{}:{}", source, message_id);
        let cancel = Arc::new(AtomicBool::new(false));

        {
            let mut downloads = self.downloads.write().await;
            if downloads.contains_key(&key) {
                return Err(AppError::InvalidInput("This file is already downloading".to_string()));
            }
            downloads.insert(
                key.clone(),
                DownloadHandle {
                    info: ActiveDownload {
                        message_id,
                        source_id: source.clone(),
                        file_name: file_name.clone(),
                        downloaded: 0,
                        total: 0,
                    },
                    cancel: cancel.clone(),
                },
            );
        }

        let result = self
            .download_offline_inner(message_id, source_id, file_name, progress, cancel)
            .await;

        self.downloads.write().await.remove(&key);
        result
    }

    async fn download_offline_inner(
        &self,
        message_id: i32,
        source_id: Option<String>,
        file_name: String,
        progress: Option<tokio::sync::mpsc::UnboundedSender<(i64, i64)>>,
        cancel: Arc<AtomicBool>,
    ) -> Result<OfflineFile, AppError> {
        use tokio::io::{AsyncSeekExt, AsyncWriteExt};
        let source = source_id.unwrap_or_else(|| "me".to_string());
        let (file_size, _, _) = self.get_file_info(message_id, Some(source.clone())).await?;
        let registry_key = format!("{}:{}", source, message_id);
        let safe_name: String = file_name.chars().map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' } else { c }
        }).collect();
        let key = format!("{}_{}_{}", source.replace(|c: char| !c.is_ascii_alphanumeric(), "_"), message_id, safe_name);
        let final_path = self.downloads_path()?.join(&key);
        let part_path = final_path.with_extension(format!("{}part", final_path.extension().and_then(|x| x.to_str()).map(|x| format!("{x}.")).unwrap_or_default()));
        let mut offset = tokio::fs::metadata(&part_path).await.map(|m| m.len() as i64).unwrap_or(0);
        if offset > file_size {
            tokio::fs::remove_file(&part_path).await?;
            offset = 0;
        }
        let mut output = tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(&part_path)
            .await?;
        output.seek(std::io::SeekFrom::Start(offset as u64)).await?;
        const CHUNK_SIZE: i64 = 524_288;
        const PARALLEL_CHUNKS: i64 = 4;
        // Partial files are normally chunk-aligned. If an older/incomplete write is not,
        // truncate back to the last complete block so parallel requests never overlap.
        let aligned_offset = offset - (offset % CHUNK_SIZE);
        if aligned_offset != offset {
            output.set_len(aligned_offset as u64).await?;
            output.seek(std::io::SeekFrom::Start(aligned_offset as u64)).await?;
            offset = aligned_offset;
        }

        self.update_download(&registry_key, offset, Some(file_size)).await;
        if let Some(tx) = &progress {
            let _ = tx.send((offset, file_size));
        }

        while offset < file_size {
            if cancel.load(Ordering::Relaxed) {
                output.flush().await.ok();
                // The .part file is kept so the download can resume later.
                return Err(AppError::Cancelled);
            }

            let batch_start = offset;
            let mut tasks = tokio::task::JoinSet::new();
            for index in 0..PARALLEL_CHUNKS {
                let chunk_offset = batch_start + index * CHUNK_SIZE;
                if chunk_offset >= file_size { break; }
                let client = self.clone();
                let source = source.clone();
                tasks.spawn(async move {
                    let bytes = client
                        .stream_file_chunk(message_id, Some(source), chunk_offset, CHUNK_SIZE as i32)
                        .await?;
                    Ok::<_, AppError>((chunk_offset, bytes))
                });
            }
            let mut chunks = Vec::new();
            while let Some(result) = tasks.join_next().await {
                if cancel.load(Ordering::Relaxed) {
                    tasks.abort_all();
                    output.flush().await.ok();
                    // The .part file is kept so the download can resume later.
                    return Err(AppError::Cancelled);
                }
                chunks.push(result.map_err(|e| AppError::Telegram(e.to_string()))??);
            }
            chunks.sort_by_key(|(chunk_offset, _)| *chunk_offset);
            for (chunk_offset, bytes) in chunks {
                if chunk_offset != offset || bytes.is_empty() {
                    return Err(AppError::Telegram("Telegram returned an incomplete download block".into()));
                }
                output.write_all(&bytes).await?;
                offset += bytes.len() as i64;
            }

            self.update_download(&registry_key, offset, None).await;
            if let Some(tx) = &progress {
                let _ = tx.send((offset, file_size));
            }
        }
        if offset < file_size { return Err(AppError::Telegram("Telegram returned an incomplete download".into())); }
        output.flush().await?;
        drop(output);
        tokio::fs::rename(&part_path, &final_path).await?;
        let item = OfflineFile {
            message_id,
            source_id: source,
            file_name,
            file_size,
            local_path: final_path.to_string_lossy().to_string(),
        };
        let metadata_path = final_path.with_extension(format!("{}mirai.json", final_path.extension().and_then(|x| x.to_str()).map(|x| format!("{x}.")).unwrap_or_default()));
        tokio::fs::write(metadata_path, serde_json::to_vec(&item).map_err(|e| AppError::Io(e.to_string()))?).await?;
        Ok(item)
    }

    /// Update the reported progress of an in-flight download.
    async fn update_download(&self, key: &str, downloaded: i64, total: Option<i64>) {
        if let Some(handle) = self.downloads.write().await.get_mut(key) {
            handle.info.downloaded = downloaded;
            if let Some(total) = total {
                handle.info.total = total;
            }
        }
    }

    /// Ask a running download to stop. Returns false if it was not running.
    pub async fn cancel_download(&self, message_id: i32, source_id: Option<String>) -> bool {
        let source = source_id.unwrap_or_else(|| "me".to_string());
        let key = format!("{}:{}", source, message_id);
        let downloads = self.downloads.read().await;
        match downloads.get(&key) {
            Some(handle) => {
                handle.cancel.store(true, Ordering::Relaxed);
                true
            }
            None => false,
        }
    }

    pub async fn list_active_downloads(&self) -> Vec<ActiveDownload> {
        self.downloads
            .read()
            .await
            .values()
            .map(|handle| handle.info.clone())
            .collect()
    }

    pub async fn list_offline_files(&self) -> Result<Vec<OfflineFile>, AppError> {
        let mut result = Vec::new();
        let mut entries = tokio::fs::read_dir(self.downloads_path()?).await?;
        while let Some(entry) = entries.next_entry().await? {
            let path = entry.path();
            if path.to_string_lossy().ends_with(".mirai.json") {
                if let Ok(data) = tokio::fs::read(&path).await {
                    if let Ok(item) = serde_json::from_slice::<OfflineFile>(&data) {
                        if std::path::Path::new(&item.local_path).exists() { result.push(item); }
                    }
                }
            }
        }
        Ok(result)
    }
}
