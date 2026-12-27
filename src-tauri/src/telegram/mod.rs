mod auth;
mod catalog;
mod connection;
mod downloads;
mod media;
mod peers;
mod transfer;

use crate::error::AppError;
use auth::LoginPhase;
use catalog::{CatalogCache, SourcesState};
use connection::ConnectionActor;
use downloads::DownloadHandle;
use grammers_client::media::Document;
use grammers_client::message::Message;
use grammers_client::peer::User;
use grammers_client::{Client, InvocationError};
use grammers_session::storages::SqliteSession;
use grammers_session::types::PeerRef;
use moka::future::Cache as AsyncCache;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::{info, warn};
use transfer::ChunkCache;

pub use auth::{AuthState, QrAuthState};
pub use catalog::{MediaFile, MediaSource, SourcesConfig};
pub use connection::NewMediaEvent;
pub use downloads::{ActiveDownload, OfflineFile};
pub use peers::PeerDirectory;

#[derive(Clone)]
pub struct TelegramClient {
    conn: Arc<ConnectionActor>,
    data_dir: PathBuf,
    login: Arc<RwLock<LoginPhase>>,

    // Cached get_me() result to avoid repeated API calls.
    cached_me: Arc<RwLock<Option<User>>>,
    // Resolved source_id -> PeerRef, so streaming chunks do not hit the session DB.
    chat_cache: Arc<RwLock<HashMap<String, PeerRef>>>,
    peer_directory: PeerDirectory,

    // Shared 512 KiB block cache; a single-flight AsyncCache keeps concurrent
    // range requests from duplicating Telegram fetches.
    chunk_cache: ChunkCache,

    // Message lookups during streaming, keyed "source:msg_id". A Message pins the
    // document's file_reference, which Telegram expires after a while, hence TTL.
    message_cache: AsyncCache<String, Message>,

    // Decoded thumbnail bytes, keyed by "source:message_id", byte-bounded.
    thumb_cache: AsyncCache<String, Vec<u8>>,

    // Catalog page cache and cached sources config (stored in Saved Messages).
    catalog_cache: CatalogCache,
    sources_state: Arc<RwLock<SourcesState>>,

    // In-flight offline downloads, keyed by "source:message_id".
    downloads: Arc<RwLock<HashMap<String, DownloadHandle>>>,
}

const PLAYABLE_EXTS: [&str; 11] = [
    "mkv", "mp4", "m4v", "avi", "mov", "webm", "ts", "mp3", "m4a", "flac", "ogg",
];

fn file_ext(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((_, ext)) => ext.to_ascii_lowercase(),
        None => String::new(),
    }
}

/// How long Telegram wants us to back off, if this error is a flood wait.
pub(crate) fn flood_wait_secs(err: &InvocationError) -> Option<u32> {
    match err {
        InvocationError::Rpc(rpc) if rpc.is("FLOOD_WAIT") || rpc.is("FLOOD_PREMIUM_WAIT") => {
            rpc.value
        }
        _ => None,
    }
}

/// Sleep out a flood wait, or return false if this error isn't one (or the wait
/// is longer than we're willing to hold a request open for).
async fn handle_flood_wait(err: &InvocationError) -> bool {
    match flood_wait_secs(err) {
        Some(secs) if secs <= 60 => {
            warn!("FLOOD_WAIT: sleeping {}s before retry", secs);
            tokio::time::sleep(std::time::Duration::from_secs(secs as u64 + 1)).await;
            true
        }
        _ => false,
    }
}

/// Whether this error means "the cached Message's `file_reference` is stale",
/// regardless of which spelling Telegram used.
///
/// Telegram reports this as several distinct RPC errors. The API docs list
/// `FILE_REFERENCE_EXPIRED` ("must be refetched"), `FILE_REFERENCE_INVALID`
/// ("must be refreshed"), `FILE_REFERENCE_EMPTY` and the 406
/// `FILEREF_UPGRADE_NEEDED`, and state that FILE_REFERENCE_INVALID "should be
/// treated in the same way" as the expired case. All of them mean the same
/// thing here: drop the cached Message and let the next call refetch it, which
/// is what `get_message_cached` does on a cache miss via `get_messages_by_id`.
///
/// The wildcard is deliberate. `RpcError::is` accepts one `*` (a trailing one
/// means "starts with"), and grammers strips the numeric suffix when parsing a
/// server error message — `FLOOD_WAIT_31` becomes name `FLOOD_WAIT` with
/// `value: 31`. That also collapses the multi-media spellings
/// `FILE_REFERENCE_<n>_EXPIRED` / `_INVALID` onto the plain names, so a single
/// `FILE_REFERENCE_*` prefix test covers every variant.
pub(crate) fn is_stale_file_reference(err: &InvocationError) -> bool {
    err.is("FILE_REFERENCE_*") || err.is("FILEREF_UPGRADE_NEEDED")
}

/// Build a `MediaFile` from a document, or `None` if it isn't something we can play.
pub(crate) fn media_file(message_id: i32, doc: &Document) -> Option<MediaFile> {
    let mime = doc.mime_type().unwrap_or("");
    let name = doc.name().unwrap_or("");

    let playable = mime.starts_with("video")
        || mime.starts_with("audio")
        || PLAYABLE_EXTS.contains(&file_ext(name).as_str());
    if !playable {
        return None;
    }

    Some(MediaFile {
        message_id,
        file_name: name.to_string(),
        file_size: doc.size().unwrap_or(0) as i64,
        mime_type: if mime.is_empty() {
            "application/octet-stream".to_string()
        } else {
            mime.to_string()
        },
        duration: doc.duration().map(|d| d.round() as i32),
        height: doc.resolution().map(|(_, height)| height),
        has_thumb: !doc.thumbs().is_empty(),
        source_id: None,
    })
}

/// Add a media source to a result list, skipping duplicates.
///
/// `contacts.search` can surface the same chat through both its chat and user
/// lists.
fn push_source(results: &mut Vec<MediaSource>, id: String, source_type: &str, name: &str) {
    if id.is_empty() || results.iter().any(|r| r.id == id) {
        return;
    }
    results.push(MediaSource {
        id,
        source_type: source_type.to_string(),
        name: name.to_string(),
        is_default: false,
    });
}

impl TelegramClient {
    fn api_credentials() -> Result<(i32, String), AppError> {
        let api_id = if let Some(id) = option_env!("RELEASE_API_ID") {
            id.parse()
                .map_err(|_| AppError::InvalidInput("RELEASE_API_ID must be a valid integer".into()))?
        } else {
            std::env::var("API_ID")
                .map_err(|_| AppError::InvalidInput("API_ID environment variable not found".into()))?
                .parse()
                .map_err(|_| AppError::InvalidInput("API_ID must be a valid integer".into()))?
        };
        let api_hash = option_env!("RELEASE_API_HASH")
            .map(str::to_string)
            .or_else(|| std::env::var("API_HASH").ok())
            .ok_or(AppError::InvalidInput("API_HASH environment variable not found".into()))?;
        Ok((api_id, api_hash))
    }

    pub fn new(data_dir: PathBuf) -> Self {
        // Best effort: a failure here surfaces on the first write that matters.
        let _ = std::fs::create_dir_all(&data_dir);
        Self {
            conn: Arc::new(ConnectionActor::new(data_dir.clone())),
            data_dir,
            login: Arc::new(RwLock::new(LoginPhase::Idle)),
            cached_me: Arc::new(RwLock::new(None)),
            chat_cache: Arc::new(RwLock::new(HashMap::new())),
            peer_directory: PeerDirectory::new(),
            chunk_cache: ChunkCache::new(),
            message_cache: AsyncCache::builder()
                .max_capacity(512)
                .time_to_live(std::time::Duration::from_secs(10 * 60))
                .build(),
            thumb_cache: AsyncCache::builder()
                .weigher(|_key, value: &Vec<u8>| value.len().clamp(1, u32::MAX as usize) as u32)
                .max_capacity(32 * 1024 * 1024)
                .time_to_live(std::time::Duration::from_secs(24 * 60 * 60))
                .build(),
            catalog_cache: CatalogCache::new(),
            sources_state: Arc::new(RwLock::new(SourcesState::default())),
            downloads: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn subscribe_new_media(&self) -> tokio::sync::broadcast::Receiver<NewMediaEvent> {
        self.conn.subscribe()
    }

    pub(crate) fn client_snapshot(&self) -> Result<Client, AppError> {
        self.conn.client()
    }

    pub(crate) fn session_arc(&self) -> Result<Arc<SqliteSession>, AppError> {
        self.conn.session()
    }

    pub(crate) fn clear_connections(&self) {
        self.conn.clear();
    }

    pub async fn init(&self) -> Result<(), AppError> {
        let (api_id, _) = Self::api_credentials()?;
        self.conn.init(api_id).await
    }

    pub async fn is_authorized(&self) -> bool {
        if let Ok(client) = self.client_snapshot() {
            client.is_authorized().await.unwrap_or_default()
        } else {
            false
        }
    }

    /// Check if client has been initialized (connected to Telegram)
    pub async fn is_initialized(&self) -> bool {
        self.conn.is_initialized()
    }

    /// Get current user info (public API, returns username string)
    pub async fn get_me(&self) -> Result<String, AppError> {
        let user = self.get_cached_user().await?;
        Ok(user
            .username()
            .map(|u| u.to_string())
            .unwrap_or_else(|| "Unknown".to_string()))
    }

    /// Get cached User object, fetching only if not cached
    pub(crate) async fn get_cached_user(&self) -> Result<User, AppError> {
        if let Some(user) = self.cached_me.read().await.clone() {
            return Ok(user);
        }

        let client = self.client_snapshot()?;
        let me = client.get_me().await?;

        *self.cached_me.write().await = Some(me.clone());
        info!("Cached user info for: {:?}", me.username());
        Ok(me)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grammers_mtsender::RpcError;
    use grammers_tl_types as tl;

    /// Build the error the way the server sends it: a raw `rpc_error` whose
    /// message is a string, which grammers then splits into name + value.
    fn server_error(message: &str) -> InvocationError {
        InvocationError::Rpc(RpcError::from(tl::types::RpcError {
            error_code: 400,
            error_message: message.to_string(),
        }))
    }

    #[test]
    fn every_documented_file_reference_failure_is_treated_as_stale() {
        // Names taken from the upload.getFile error table.
        for message in [
            "FILE_REFERENCE_EXPIRED",
            "FILE_REFERENCE_INVALID",
            "FILE_REFERENCE_EMPTY",
            "FILEREF_UPGRADE_NEEDED",
        ] {
            assert!(
                is_stale_file_reference(&server_error(message)),
                "{message} should be treated as a stale reference"
            );
        }
    }

    #[test]
    fn the_indexed_multi_media_spellings_collapse_onto_the_same_names() {
        // grammers strips the numeric suffix, so these arrive as
        // FILE_REFERENCE_EXPIRED / FILE_REFERENCE_INVALID.
        for message in ["FILE_REFERENCE_1_EXPIRED", "FILE_REFERENCE_2_INVALID"] {
            let err = server_error(message);
            assert!(is_stale_file_reference(&err), "{message} should be stale");
        }
    }

    #[test]
    fn source_results_are_deduplicated_by_id() {
        // contacts.search can report the same chat through both its chat and
        // user lists, and the UI treats a repeated id as a separate source.
        let mut results: Vec<MediaSource> = Vec::new();
        push_source(&mut results, "123".into(), "channel", "Movies");
        push_source(&mut results, "123".into(), "channel", "Movies");
        push_source(&mut results, "456".into(), "user", "Alice");
        push_source(&mut results, String::new(), "user", "unnamed");

        assert_eq!(results.len(), 2);
        assert_eq!(results[0].id, "123");
        assert_eq!(results[1].name, "Alice");
    }

    #[test]
    fn unrelated_errors_are_not_mistaken_for_a_stale_reference() {
        for message in [
            "FLOOD_WAIT_30",
            "OFFSET_INVALID",
            "LIMIT_INVALID",
            "FILE_ID_INVALID",
            "LOCATION_INVALID",
            "CHANNEL_PRIVATE",
            "CDN_METHOD_INVALID",
        ] {
            assert!(
                !is_stale_file_reference(&server_error(message)),
                "{message} must NOT invalidate the cached message"
            );
        }
    }

    #[test]
    fn a_transport_failure_is_not_a_stale_reference() {
        // Only an Rpc error can name a server condition.
        let read = InvocationError::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "reset",
        ));
        assert!(!is_stale_file_reference(&read));
    }

    #[test]
    fn flood_wait_detection_survives_the_numeric_suffix() {
        // Guards the behaviour is_stale_file_reference relies on: grammers
        // turns "FLOOD_WAIT_31" into name "FLOOD_WAIT" + value 31.
        let err = server_error("FLOOD_WAIT_31");
        assert_eq!(flood_wait_secs(&err), Some(31));
        assert_eq!(flood_wait_secs(&server_error("FLOOD_PREMIUM_WAIT_5")), Some(5));
        assert_eq!(flood_wait_secs(&server_error("FILE_ID_INVALID")), None);
    }
}
