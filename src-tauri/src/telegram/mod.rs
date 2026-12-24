mod auth;
mod catalog;
mod downloads;
mod media;

use crate::error::AppError;
use auth::LoginPhase;
use downloads::DownloadHandle;
use grammers_client::types::media::Document;
use grammers_client::types::{Chat, Message, User};
use grammers_client::{Client, Config, InitParams, InvocationError, ReconnectionPolicy};
use grammers_session::Session;
use std::collections::{HashMap, VecDeque};
use std::ops::ControlFlow;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;
use tracing::{info, warn};

pub use auth::{AuthState, QrAuthState};
pub use catalog::{MediaFile, MediaSource, SourcesConfig};
pub use downloads::{ActiveDownload, OfflineFile};

// API credentials will be loaded from .env
const SESSION_FILE_NAME: &str = "teledrive.session";

/// Grammers' `FixedReconnect` stops for good once its attempt count is spent,
/// which kills a long-lived desktop session after a few seconds of network loss
/// (laptop sleep, Wi-Fi switch, VPN toggle). Back off exponentially, cap the
/// delay, and never give up: the client recovers whenever the network does.
struct BackoffReconnect;

static BACKOFF: BackoffReconnect = BackoffReconnect;

impl ReconnectionPolicy for BackoffReconnect {
    fn should_retry(&self, attempts: usize) -> ControlFlow<(), Duration> {
        let secs = 1u64 << attempts.min(5);
        ControlFlow::Continue(Duration::from_secs(secs.min(30)))
    }
}

#[derive(Clone)]
pub struct TelegramClient {
    client: Arc<RwLock<Option<Client>>>,
    data_dir: PathBuf,
    login: Arc<RwLock<LoginPhase>>,
    session_path: Arc<RwLock<Option<PathBuf>>>,   // Path to save session

    // OPTIMIZATION: Cache for get_me() result to avoid repeated API calls
    cached_me: Arc<RwLock<Option<User>>>,

    // OPTIMIZATION: Cache for chat lookups by ID (used in list_media_from_source)
    chat_cache: Arc<RwLock<HashMap<i64, Chat>>>,

    // OPTIMIZATION: Cache for message lookups during streaming (source:msg_id -> Message)
    // Uses VecDeque for LRU ordering, HashMap for O(1) lookup
    // Entries carry the time they were fetched: a Message pins the document's
    // file_reference, which Telegram expires after a while.
    message_cache: Arc<RwLock<(VecDeque<String>, HashMap<String, (Instant, Message)>)>>,

    // OPTIMIZATION: decoded thumbnail bytes, keyed by "source:message_id".
    // Scrolling the grid asks for the same thumbs repeatedly and every miss is a
    // Telegram round-trip plus a file download.
    thumb_cache: Arc<RwLock<HashMap<String, Vec<u8>>>>,

    // In-flight offline downloads, keyed by "source:message_id". Holds the
    // cancellation flag so a download can be stopped from the UI.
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
    // ponytail: 60s ceiling; anything longer is a rate-limited account, not a
    // blip, and the user is better served by an error than a frozen player.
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
/// server error message â€” `FLOOD_WAIT_31` becomes name `FLOOD_WAIT` with
/// `value: 31`. That also collapses the multi-media spellings
/// `FILE_REFERENCE_<n>_EXPIRED` / `_INVALID` onto the plain names, so a single
/// `FILE_REFERENCE_*` prefix test covers every variant.
pub(crate) fn is_stale_file_reference(err: &InvocationError) -> bool {
    err.is("FILE_REFERENCE_*") || err.is("FILEREF_UPGRADE_NEEDED")
}

/// Build a `MediaFile` from a document, or `None` if it isn't something we can play.
fn media_file(message_id: i32, doc: &Document) -> Option<MediaFile> {
    let mime = doc.mime_type().unwrap_or("");
    let name = doc.name();

    let playable = mime.starts_with("video")
        || mime.starts_with("audio")
        || PLAYABLE_EXTS.contains(&file_ext(name).as_str());
    if !playable {
        return None;
    }

    Some(MediaFile {
        message_id,
        file_name: name.to_string(),
        file_size: doc.size(),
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
            client: Arc::new(RwLock::new(None)),
            data_dir,
            login: Arc::new(RwLock::new(LoginPhase::Idle)),
            session_path: Arc::new(RwLock::new(None)),
            cached_me: Arc::new(RwLock::new(None)),
            chat_cache: Arc::new(RwLock::new(HashMap::new())),
            message_cache: Arc::new(RwLock::new((VecDeque::new(), HashMap::new()))),
            thumb_cache: Arc::new(RwLock::new(HashMap::new())),
            downloads: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    fn get_session_path(&self) -> PathBuf {
        self.data_dir.join(SESSION_FILE_NAME)
    }

    pub async fn init(&self) -> Result<(), AppError> {
        info!("Initializing Telegram Client...");
        let session_path = self.get_session_path();
        info!("Session path: {:?}", session_path);

        // Use compile-time environment variables for release builds,
        // fallback to runtime environment variables for local developers
        let (api_id, api_hash) = Self::api_credentials()?;

        let client = Client::connect(Config {
            session: Session::load_file_or_create(&session_path)?,
            api_id,
            api_hash,
            params: InitParams {
                // Identify this app in Telegram's "Active Sessions" list instead
                // of showing up as an anonymous device.
                device_model: "Desktop".to_string(),
                system_version: std::env::consts::OS.to_string(),
                app_version: env!("CARGO_PKG_VERSION").to_string(),
                lang_code: "en".to_string(),
                system_lang_code: "en".to_string(),
                // Pick up anything posted while the app was closed; without this
                // those messages are silently dropped.
                catch_up: true,
                // Grammers sleeps automatically on flood waits up to this many
                // seconds, and retries once. Keep it below the per-chunk stream
                // timeout (45s) so an automatic sleep can never be cancelled
                // mid-wait by our own timeout; anything longer surfaces to
                // `handle_flood_wait`.
                flood_sleep_threshold: 30,
                // One consumer drains updates (`watch_for_new_media`); a bounded
                // queue keeps a burst of channel posts from growing memory.
                update_queue_limit: Some(1000),
                reconnection_policy: &BACKOFF,
                ..Default::default()
            },
        })
        .await
        .map_err(|e| AppError::Network(e.to_string()))?;

        // Check if authorized
        let authorized = client.is_authorized().await?;
        info!("Client authorized: {}", authorized);

        *self.client.write().await = Some(client);
        *self.session_path.write().await = Some(session_path);
        Ok(())
    }

    /// Save the current session to disk.
    ///
    /// Grammers only synchronises state into the in-memory session; the file is
    /// written solely by this call, so it has to run periodically to persist
    /// update state and any data-centre migration.
    pub async fn save_session(&self) -> Result<(), AppError> {
        let client_guard = self.client.read().await;
        if let Some(client) = client_guard.as_ref() {
            if let Some(path) = self.session_path.read().await.as_ref() {
                client
                    .session()
                    .save_to_file(path)
                    .map_err(|e| AppError::Io(format!("Failed to save session: {}", e)))?;

                // The session file holds the account's auth key.
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ =
                        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
                }
            }
        }
        Ok(())
    }

    pub async fn is_authorized(&self) -> bool {
        if let Some(client) = self.client.read().await.as_ref() {
            match client.is_authorized().await {
                Ok(auth) => auth,
                Err(_) => false,
            }
        } else {
            false
        }
    }

    /// Check if client has been initialized (connected to Telegram)
    pub async fn is_initialized(&self) -> bool {
        self.client.read().await.is_some()
    }

    /// Get current user info (public API, returns username string)
    pub async fn get_me(&self) -> Result<String, AppError> {
        let user = self.get_cached_user().await?;
        Ok(user
            .username()
            .map(|u| u.to_string())
            .unwrap_or_else(|| "Unknown".to_string()))
    }

    /// Helper: Get Chat object by source ID (with caching)
    /// source_id can be "me" or a chat/channel ID
    pub async fn get_chat_by_source_id(&self, source_id: &str) -> Result<Chat, AppError> {
        // 1. Handle "me" (Saved Messages)
        if source_id == "me" {
            return Ok(Chat::User(self.get_cached_user().await?));
        }

        let chat_id: i64 = source_id.parse().map_err(|_| AppError::InvalidInput("Invalid source ID".into()))?;

        // 2. Check cache first
        {
            let cache = self.chat_cache.read().await;
            if let Some(chat) = cache.get(&chat_id) {
                return Ok(chat.clone());
            }
        }

        // Both early returns above run without the client lock held, so this is
        // the only path that takes it â€” no nested read (see list_media_from_source).
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        // 3. Search in dialogs
        // Note: This iterates dialogs to find the chat. For very large account usage,
        // we might need more efficient ways (like resolve_username if we had it, or get_entity)
        // But get_entity often requires access hash which we might not have reliably without dialogs.
        let mut dialogs = client.iter_dialogs();
        while let Some(dialog) = dialogs.next().await.map_err(AppError::from)? {
            let chat = dialog.chat();
            if chat.id() == chat_id {
                // Found it! Cache and return
                let mut cache = self.chat_cache.write().await;
                cache.insert(chat_id, chat.clone());
                return Ok(chat.clone());
            }
        }

        Err(AppError::NotFound(format!("Chat not found for ID: {}", source_id)))
    }

    /// OPTIMIZATION: Get cached User object, fetching only if not cached
    /// Returns the cached User for internal use (avoids repeated API calls)
    async fn get_cached_user(&self) -> Result<User, AppError> {
        // Check cache first
        {
            let cache_guard = self.cached_me.read().await;
            if let Some(ref user) = *cache_guard {
                return Ok(user.clone());
            }
        }

        // Not cached, fetch from API
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;
        let me = client.get_me().await?;

        // Store in cache
        {
            let mut cache_guard = self.cached_me.write().await;
            *cache_guard = Some(me.clone());
        }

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
        InvocationError::Rpc(
            RpcError::from(tl::types::RpcError {
                error_code: 400,
                error_message: message.to_string(),
            }),
        )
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
        let read = InvocationError::Read(
            grammers_mtsender::ReadError::Io(std::io::Error::new(
                std::io::ErrorKind::ConnectionReset,
                "reset",
            )),
        );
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
