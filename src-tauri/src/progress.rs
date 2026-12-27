//! Playback position tracking, so the UI can offer "continue watching".
//!
//! External players (mpv via IPC, VLC via HTTP status) report the exact playback
//! time. Byte-offset tracking from the local HTTP stream stays as a fallback
//! when no player-reported position exists, and never overwrites a
//! player-reported position. Positions are device-local (you watch on this
//! machine), so they live in a small JSON file next to the session rather than
//! in Telegram.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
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

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ResumeSource {
    #[default]
    Bytes,
    Player,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ResumeEntry {
    pub message_id: i32,
    pub source_id: String,
    pub position_bytes: i64,
    pub file_size: i64,
    pub duration: Option<i32>,
    /// Exact playback position in seconds reported by the external player.
    #[serde(default)]
    pub position_secs: Option<i64>,
    #[serde(default)]
    pub source: ResumeSource,
    pub updated_at: i64,
}

impl ResumeEntry {
    /// Exact player-reported time when available, otherwise an estimate derived
    /// from the byte offset and duration.
    pub fn position_secs(&self) -> Option<i64> {
        if let Some(secs) = self.position_secs {
            let clamped = match self.duration {
                Some(duration) if duration > 0 => secs.clamp(0, duration as i64),
                _ => secs.max(0),
            };
            return Some(clamped);
        }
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
    /// Keys where the external player reported a position (or completion) during
    /// the current app run, so trailing HTTP byte reads cannot overwrite or
    /// resurrect an entry after the player stops.
    player_locked: Arc<RwLock<HashSet<String>>>,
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
            player_locked: Arc::new(RwLock::new(HashSet::new())),
            last_save_ms: Arc::new(AtomicU64::new(0)),
        }
    }

    /// Record how far a stream has been served. Acts as a fallback when the
    /// external player has not reported an exact time for this item.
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

        if self.player_locked.read().await.contains(&key) {
            return;
        }

        {
            let mut entries = self.entries.write().await;
            if let Some(existing) = entries.get(&key) {
                if existing.source == ResumeSource::Player {
                    return;
                }
            }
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
                        position_secs: None,
                        source: ResumeSource::Bytes,
                        updated_at: now_secs(),
                    },
                );
            }
        }

        self.save_throttled().await;
    }

    /// Record an exact playback position reported by an external player.
    pub async fn record_seconds(
        &self,
        source_id: &str,
        message_id: i32,
        position_secs: i64,
        duration_secs: Option<i32>,
    ) {
        if position_secs < 0 {
            return;
        }

        let key = entry_key(source_id, message_id);
        self.player_locked.write().await.insert(key.clone());

        {
            let mut entries = self.entries.write().await;
            let existing = entries.get(&key);
            let effective_duration = duration_secs
                .filter(|&d| d > 0)
                .or_else(|| existing.and_then(|e| e.duration).filter(|&d| d > 0));
            let position_bytes = existing.map(|e| e.position_bytes).unwrap_or(0);
            let file_size = existing.map(|e| e.file_size).unwrap_or(0);

            if let Some(duration) = effective_duration {
                let clamped = position_secs.clamp(0, duration as i64);
                let fraction = clamped as f64 / duration as f64;
                if fraction < MIN_FRACTION || fraction > MAX_FRACTION {
                    entries.remove(&key);
                } else {
                    entries.insert(
                        key,
                        ResumeEntry {
                            message_id,
                            source_id: source_id.to_string(),
                            position_bytes,
                            file_size,
                            duration: Some(duration),
                            position_secs: Some(clamped),
                            source: ResumeSource::Player,
                            updated_at: now_secs(),
                        },
                    );
                }
            } else if position_secs > 0 {
                entries.insert(
                    key,
                    ResumeEntry {
                        message_id,
                        source_id: source_id.to_string(),
                        position_bytes,
                        file_size,
                        duration: None,
                        position_secs: Some(position_secs),
                        source: ResumeSource::Player,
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
        entries.sort_by_key(|entry| std::cmp::Reverse(entry.updated_at));
        entries
    }

    pub async fn clear(&self, source_id: &str, message_id: i32) {
        let key = entry_key(source_id, message_id);
        self.player_locked.write().await.remove(&key);
        if self.entries.write().await.remove(&key).is_some() {
            self.save_throttled().await;
        }
    }

    /// Write the current state to disk immediately, bypassing the save throttle.
    pub async fn flush(&self) {
        self.last_save_ms.store(now_ms(), Ordering::Relaxed);
        self.save().await;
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

    fn temp_store(name: &str) -> (ResumeStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "mirai-progress-test-{}-{}",
            name,
            now_ms()
        ));
        let _ = std::fs::create_dir_all(&dir);
        (ResumeStore::load(&dir), dir)
    }

    #[test]
    fn position_secs_scales_the_byte_offset_by_duration() {
        let entry = ResumeEntry {
            message_id: 1,
            source_id: "me".into(),
            position_bytes: 500,
            file_size: 1000,
            duration: Some(600),
            position_secs: None,
            source: ResumeSource::Bytes,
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
            position_secs: None,
            source: ResumeSource::Bytes,
            updated_at: 0,
        };
        assert_eq!(entry.position_secs(), None);
    }

    #[test]
    fn exact_player_position_takes_precedence_over_byte_estimate() {
        let entry = ResumeEntry {
            message_id: 1,
            source_id: "me".into(),
            position_bytes: 500,
            file_size: 1000,
            duration: Some(600),
            position_secs: Some(123),
            source: ResumeSource::Player,
            updated_at: 0,
        };
        assert_eq!(entry.position_secs(), Some(123));
    }

    #[test]
    fn deserializes_legacy_resume_json_without_new_fields() {
        let legacy = r#"[{
            "message_id": 42,
            "source_id": "me",
            "position_bytes": 250,
            "file_size": 1000,
            "duration": 400,
            "updated_at": 1700000000
        }]"#;
        let entries: Vec<ResumeEntry> = serde_json::from_str(legacy).expect("legacy JSON parses");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].source, ResumeSource::Bytes);
        assert_eq!(entries[0].position_secs, None);
        assert_eq!(entries[0].position_secs(), Some(100));
    }

    #[tokio::test]
    async fn byte_record_does_not_overwrite_player_position() {
        let (store, dir) = temp_store("no-overwrite");
        store.record("me", 7, 500, 1000, Some(600)).await;
        store.record_seconds("me", 7, 120, Some(600)).await;
        store.record("me", 7, 900, 1000, Some(600)).await;

        let entry = store.get("me", 7).await.expect("entry exists");
        assert_eq!(entry.source, ResumeSource::Player);
        assert_eq!(entry.position_secs(), Some(120));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn finished_player_position_blocks_byte_fallback_resurrection() {
        let (store, dir) = temp_store("finished-lock");
        store.record_seconds("me", 9, 595, Some(600)).await;
        assert!(store.get("me", 9).await.is_none());

        store.record("me", 9, 500, 1000, Some(600)).await;
        assert!(store.get("me", 9).await.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn record_seconds_clamps_and_stores_without_duration() {
        let (store, dir) = temp_store("no-duration");
        store.record_seconds("src", 11, 245, None).await;
        let entry = store.get("src", 11).await.expect("entry exists");
        assert_eq!(entry.source, ResumeSource::Player);
        assert_eq!(entry.position_secs(), Some(245));
        assert_eq!(entry.duration, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn clear_allows_new_byte_records_after_player_lock() {
        let (store, dir) = temp_store("clear-unlock");
        store.record_seconds("me", 12, 595, Some(600)).await;
        store.clear("me", 12).await;
        store.record("me", 12, 300, 1000, Some(600)).await;
        let entry = store.get("me", 12).await.expect("entry restored");
        assert_eq!(entry.source, ResumeSource::Bytes);
        assert_eq!(entry.position_secs(), Some(180));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
