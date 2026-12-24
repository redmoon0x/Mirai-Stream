//! Playback position tracking, so the UI can offer "continue watching".
//!
//! Playback happens in an external player, so the position is derived from the
//! bytes this app has actually served for a stream: the local HTTP layer is the
//! only place that knows how far the player has read. Positions are device-local
//! (you watch on this machine), so they live in a small JSON file next to the
//! session rather than in Telegram.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;

const FILE_NAME: &str = "resume.json";

/// Positions are written to disk at most this often; the in-memory map is always
/// current, so a crash loses at most a few seconds of progress.
const SAVE_INTERVAL_MS: u64 = 5_000;

/// Below this fraction there is nothing worth resuming; above the upper bound the
/// media is effectively finished and the entry is dropped.
const MIN_FRACTION: f64 = 0.02;
const MAX_FRACTION: f64 = 0.97;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ResumeEntry {
    pub message_id: i32,
    pub source_id: String,
    pub position_bytes: i64,
    pub file_size: i64,
    pub duration: Option<i32>,
    pub updated_at: i64,
}

impl ResumeEntry {
    /// Playback position in seconds, estimated from the byte offset. Assumes a
    /// roughly constant bitrate, which holds well enough for video files.
    pub fn position_secs(&self) -> Option<i64> {
        let duration = self.duration? as i64;
        if self.file_size <= 0 || duration <= 0 {
            return None;
        }
        Some((duration * self.position_bytes / self.file_size).clamp(0, duration))
    }
}

#[derive(Clone)]
pub struct ResumeStore {
    path: PathBuf,
    entries: Arc<RwLock<HashMap<String, ResumeEntry>>>,
    last_save_ms: Arc<AtomicU64>,
}

fn entry_key(source_id: &str, message_id: i32) -> String {
    format!("{}:{}", source_id, message_id)
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl ResumeStore {
    pub fn load(data_dir: &Path) -> Self {
        let path = data_dir.join(FILE_NAME);
        let entries = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<Vec<ResumeEntry>>(&text).ok())
            .unwrap_or_default()
            .into_iter()
            .map(|entry| (entry_key(&entry.source_id, entry.message_id), entry))
            .collect();

        Self {
            path,
            entries: Arc::new(RwLock::new(entries)),
            last_save_ms: Arc::new(AtomicU64::new(0)),
        }
    }

    /// Record how far a stream has been served. Called periodically while a
    /// stream is open, and once when it ends.
    pub async fn record(
        &self,
        source_id: &str,
        message_id: i32,
        position_bytes: i64,
        file_size: i64,
        duration: Option<i32>,
    ) {
        if file_size <= 0 {
            return;
        }

        let position = position_bytes.clamp(0, file_size);
        let fraction = position as f64 / file_size as f64;
        let key = entry_key(source_id, message_id);

        {
            let mut entries = self.entries.write().await;
            if fraction < MIN_FRACTION || fraction > MAX_FRACTION {
                entries.remove(&key);
            } else {
                entries.insert(
                    key,
                    ResumeEntry {
                        message_id,
                        source_id: source_id.to_string(),
                        position_bytes: position,
                        file_size,
                        duration,
                        updated_at: now_secs(),
                    },
                );
            }
        }

        self.save_throttled().await;
    }

    pub async fn get(&self, source_id: &str, message_id: i32) -> Option<ResumeEntry> {
        self.entries
            .read()
            .await
            .get(&entry_key(source_id, message_id))
            .cloned()
    }

    /// Most recently watched first.
    pub async fn list(&self) -> Vec<ResumeEntry> {
        let mut entries: Vec<ResumeEntry> =
            self.entries.read().await.values().cloned().collect();
        entries.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        entries
    }

    pub async fn clear(&self, source_id: &str, message_id: i32) {
        if self
            .entries
            .write()
            .await
            .remove(&entry_key(source_id, message_id))
            .is_some()
        {
            self.save_throttled().await;
        }
    }

    async fn save_throttled(&self) {
        let now = now_ms();
        let last = self.last_save_ms.load(Ordering::Relaxed);
        if now.saturating_sub(last) < SAVE_INTERVAL_MS {
            return;
        }
        self.last_save_ms.store(now, Ordering::Relaxed);
        self.save().await;
    }

    async fn save(&self) {
        let entries: Vec<ResumeEntry> = self.entries.read().await.values().cloned().collect();
        let Ok(json) = serde_json::to_vec_pretty(&entries) else {
            return;
        };

        // Replace atomically: a crash mid-write must not leave a truncated file.
        let path = self.path.clone();
        let tmp = path.with_extension("json.tmp");
        let _ = tokio::task::spawn_blocking(move || {
            if std::fs::write(&tmp, json).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        })
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn position_secs_scales_the_byte_offset_by_duration() {
        let entry = ResumeEntry {
            message_id: 1,
            source_id: "me".into(),
            position_bytes: 500,
            file_size: 1000,
            duration: Some(600),
            updated_at: 0,
        };
        assert_eq!(entry.position_secs(), Some(300));
    }

    #[test]
    fn position_secs_is_absent_without_a_duration() {
        let entry = ResumeEntry {
            message_id: 1,
            source_id: "me".into(),
            position_bytes: 500,
            file_size: 1000,
            duration: None,
            updated_at: 0,
        };
        assert_eq!(entry.position_secs(), None);
    }
}
