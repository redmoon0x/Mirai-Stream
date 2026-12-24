use crate::error::AppError;
use grammers_client::types::media::Document;
use grammers_client::types::photo_sizes::PhotoSize;
use grammers_client::types::{Chat, LoginToken, Media, Message, PasswordToken, User};
use grammers_client::{
    Client, Config, InitParams, InvocationError, ReconnectionPolicy, SignInError, Update,
};
use grammers_session::Session;
use grammers_tl_types as tl;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use qrcode::{render::svg, QrCode};

use std::collections::{HashMap, VecDeque};
use std::ops::ControlFlow;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;
use tracing::{error, info, warn}; // Changed from `log` to `tracing`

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

/// Episode of the interactive login flow. One enum keeps impossible
/// combinations out of the client: a code token without its phone, a password
/// token while still waiting for a code, or a QR data-centre id mid-password.
enum LoginPhase {
    Idle,
    AwaitingCode {
        #[allow(dead_code)]
        phone: String,
        token: LoginToken,
    },
    AwaitingPassword(Box<PasswordToken>),
    AwaitingQr { dc_id: i32 },
}

/// Telegram's default data-centre when a QR login has not migrated yet.
const DEFAULT_QR_DC_ID: i32 = 2;

impl LoginPhase {
    fn qr_dc_id(&self) -> i32 {
        match self {
            LoginPhase::AwaitingQr { dc_id } => *dc_id,
            _ => DEFAULT_QR_DC_ID,
        }
    }

    fn code_token(&self) -> Result<&LoginToken, AppError> {
        match self {
            LoginPhase::AwaitingCode { token, .. } => Ok(token),
            _ => Err(AppError::AuthRequired(
                "No login token (restart auth)".into(),
            )),
        }
    }

    fn password_token(&self) -> Result<&PasswordToken, AppError> {
        match self {
            LoginPhase::AwaitingPassword(token) => Ok(token.as_ref()),
            _ => Err(AppError::AuthRequired("No password token".into())),
        }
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

#[derive(serde::Serialize, Debug)]
pub struct AuthState {
    pub success: bool,
    pub step: String, // "phone", "code", "password", "ready"
    pub error: Option<String>,
}

#[derive(serde::Serialize, Debug)]
pub struct QrAuthState {
    pub success: bool,
    pub step: String, // "scan", "waiting", "ready"
    pub qr_svg: Option<String>,
    // Base64url token. Telegram returns the same token until it expires, so the
    // client compares this to avoid re-rendering an identical QR every poll.
    pub token: Option<String>,
    pub expires: Option<i32>,
    pub error: Option<String>,
}

#[derive(serde::Serialize, Debug)]
pub struct MediaFile {
    pub message_id: i32,
    pub file_name: String,
    pub file_size: i64,
    pub mime_type: String,
    pub duration: Option<i32>,
    pub height: Option<i32>, // Video height in px, for the quality badge
    pub has_thumb: bool,     // Indicates if Telegram thumbnail is available
    // Only set for account-wide search, where a result can come from any chat.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
}

/// A download that is currently running, for the downloads panel.
#[derive(serde::Serialize, Clone, Debug)]
pub struct ActiveDownload {
    pub message_id: i32,
    pub source_id: String,
    pub file_name: String,
    pub downloaded: i64,
    pub total: i64,
}

struct DownloadHandle {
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

// Sources marker for identifying the sources config message in Saved Messages
const SOURCES_MARKER: &str = "MIRAI_SOURCES::";

/// Media source (chat/channel/group to fetch movies from)
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
pub struct MediaSource {
    pub id: String,          // Chat ID ("me" for saved messages, or numeric ID)
    pub source_type: String, // "saved", "channel", "group", "user"
    pub name: String,        // Display name
    pub is_default: bool,    // Whether this is the default source
}

/// Sources configuration stored in Telegram
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
pub struct SourcesConfig {
    pub version: i32,
    pub sources: Vec<MediaSource>,
    pub active_source_id: String,
}

/// Server-side filters that between them cover every way a playable file can be
/// posted: as a streamable video, or as a plain attachment (an .mkv or .mp3 sent
/// with "send as file" carries no video attribute and only matches Document).
/// Searching with these lets Telegram do the filtering instead of us walking
/// every text message in the chat.
const MEDIA_FILTERS: [tl::enums::MessagesFilter; 2] = [
    tl::enums::MessagesFilter::InputMessagesFilterVideo,
    tl::enums::MessagesFilter::InputMessagesFilterDocument,
];

const PLAYABLE_EXTS: [&str; 11] = [
    "mkv", "mp4", "m4v", "avi", "mov", "webm", "ts", "mp3", "m4a", "flac", "ogg",
];

/// A cached Message pins the document's file_reference, and Telegram expires
/// those. Kept well inside the expiry window so a paused stream never resumes
/// onto a dead reference.
// ponytail: fixed TTL; the FILE_REFERENCE_EXPIRED branch in stream_file_chunk is
// the backstop for when Telegram expires one sooner.
const MESSAGE_CACHE_TTL: Duration = Duration::from_secs(10 * 60);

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
/// server error message — `FLOOD_WAIT_31` becomes name `FLOOD_WAIT` with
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
        let mut output = tokio::fs::OpenOptions::new().create(true).write(true).open(&part_path).await?;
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

    pub async fn send_code(&self, phone: String) -> Result<AuthState, AppError> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        match client.request_login_code(&phone).await {
            Ok(token) => {
                *self.login.write().await = LoginPhase::AwaitingCode {
                    phone,
                    token,
                };
                Ok(AuthState {
                    success: true,
                    step: "code".to_string(),
                    error: None,
                })
            }
            Err(e) => Ok(AuthState {
                success: false,
                step: "phone".to_string(),
                error: Some(e.to_string()),
            }),
        }
    }

    fn qr_scan_state(token: tl::types::auth::LoginToken) -> Result<QrAuthState, AppError> {
        let encoded = URL_SAFE_NO_PAD.encode(&token.token);
        let url = format!("tg://login?token={}", encoded);
        let code = QrCode::new(url.as_bytes()).map_err(|e| AppError::InvalidInput(e.to_string()))?;
        let svg = code
            .render::<svg::Color>()
            .min_dimensions(240, 240)
            .dark_color(svg::Color("#111318"))
            .light_color(svg::Color("#ffffff"))
            .build();
        Ok(QrAuthState {
            success: true,
            step: "scan".to_string(),
            qr_svg: Some(svg),
            token: Some(encoded),
            expires: Some(token.expires),
            error: None,
        })
    }

    async fn finish_qr_login(
        &self,
        client: Client,
        authorization: tl::enums::auth::Authorization,
        dc_id: i32,
    ) -> Result<QrAuthState, AppError> {
        let auth = match authorization {
            tl::enums::auth::Authorization::Authorization(auth) => auth,
            tl::enums::auth::Authorization::SignUpRequired(_) => {
                return Err(AppError::AuthRequired(
                    "This account must be created in the official Telegram app first".into(),
                ))
            }
        };
        let is_bot = matches!(&auth.user, tl::enums::User::User(user) if user.bot);
        client.session().set_user(auth.user.id(), dc_id, is_bot);
        *self.client.write().await = Some(client);
        *self.login.write().await = LoginPhase::Idle;
        self.save_session().await?;
        Ok(QrAuthState {
            success: true,
            step: "ready".to_string(),
            qr_svg: None,
            token: None,
            expires: None,
            error: None,
        })
    }

    pub async fn start_qr_login(&self) -> Result<QrAuthState, AppError> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;
        let (api_id, api_hash) = Self::api_credentials()?;
        let result = client
            .invoke(&tl::functions::auth::ExportLoginToken {
                api_id,
                api_hash,
                except_ids: Vec::new(),
            })
            .await
            .map_err(AppError::from)?;
        drop(client_guard);
        match result {
            tl::enums::auth::LoginToken::Token(token) => {
                let dc_id = self.login.read().await.qr_dc_id();
                *self.login.write().await = LoginPhase::AwaitingQr { dc_id };
                Self::qr_scan_state(token)
            }
            tl::enums::auth::LoginToken::Success(success) => {
                let client = self.client.read().await.as_ref().cloned().ok_or(AppError::NotInitialized)?;
                let dc_id = self.login.read().await.qr_dc_id();
                self.finish_qr_login(client, success.authorization, dc_id).await
            }
            tl::enums::auth::LoginToken::MigrateTo(migrate) => {
                self.import_qr_token(migrate.dc_id, migrate.token).await
            }
        }
    }

    async fn import_qr_token(&self, dc_id: i32, token: Vec<u8>) -> Result<QrAuthState, AppError> {
        *self.login.write().await = LoginPhase::AwaitingQr { dc_id };
        let path = self.session_path.read().await.clone().ok_or(AppError::InvalidInput("Session path unavailable".into()))?;
        let session = Session::load_file_or_create(path)?;
        // Grammers 0.7 selects the connection DC from the stored user.
        // A temporary user entry lets us connect to Telegram's requested DC.
        session.set_user(0, dc_id, false);
        let (api_id, api_hash) = Self::api_credentials()?;
        let client = Client::connect(Config {
            session,
            api_id,
            api_hash,
            params: InitParams::default(),
        })
        .await
        .map_err(|e| AppError::Network(e.to_string()))?;
        let result = client
            .invoke(&tl::functions::auth::ImportLoginToken { token })
            .await
            .map_err(AppError::from)?;
        match result {
            tl::enums::auth::LoginToken::Token(token) => {
                *self.client.write().await = Some(client);
                Self::qr_scan_state(token)
            }
            tl::enums::auth::LoginToken::Success(success) => {
                self.finish_qr_login(client, success.authorization, dc_id).await
            }
            tl::enums::auth::LoginToken::MigrateTo(_) => {
                Err(AppError::Telegram("Telegram requested an unexpected second data-center migration".into()))
            }
        }
    }

    pub async fn sign_in(&self, code: String) -> Result<AuthState, AppError> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        // Hold the phase lock during the async call so a concurrent login step
        // cannot move the flow out from under us.
        let mut phase = self.login.write().await;
        let token = phase.code_token()?;

        match client.sign_in(token, &code).await {
            Ok(_) => {
                *phase = LoginPhase::Idle;
                // Drop locks before saving session
                drop(phase);
                drop(client_guard);
                // Save session after successful sign-in
                if let Err(e) = self.save_session().await {
                    warn!("Failed to save session: {}", e);
                }
                Ok(AuthState {
                    success: true,
                    step: "ready".to_string(),
                    error: None,
                })
            }
            Err(SignInError::PasswordRequired(token)) => {
                let hint = token.hint().map(|s| s.to_string());
                *phase = LoginPhase::AwaitingPassword(Box::new(token));
                Ok(AuthState {
                    success: true,
                    step: "password".to_string(),
                    error: hint,
                })
            }
            Err(e) => Ok(AuthState {
                success: false,
                step: "code".to_string(),
                error: Some(e.to_string()),
            }),
        }
    }

    pub async fn check_password(&self, password: String) -> Result<AuthState, AppError> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        let mut phase = self.login.write().await;
        let token = phase.password_token()?;

        // Clone the token as required
        match client.check_password(token.clone(), &password).await {
            Ok(_) => {
                *phase = LoginPhase::Idle;
                // Drop locks before saving session
                drop(phase);
                drop(client_guard);
                // Save session after successful 2FA
                if let Err(e) = self.save_session().await {
                    warn!("Failed to save session: {}", e);
                }
                Ok(AuthState {
                    success: true,
                    step: "ready".to_string(),
                    error: None,
                })
            }
            Err(e) => Ok(AuthState {
                success: false,
                step: "password".to_string(),
                error: Some(e.to_string()),
            }),
        }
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
        // the only path that takes it — no nested read (see list_media_from_source).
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

    /// Collect playable media from a chat, letting Telegram filter server-side.
    /// One search per entry in `MEDIA_FILTERS`, merged newest-first, because a
    /// movie may be posted either as a video or as a plain file attachment.
    async fn collect_media(
        &self,
        chat: &Chat,
        query: Option<&str>,
        offset_id: i32,
        limit: usize,
    ) -> Result<Vec<MediaFile>, AppError> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        let mut seen = std::collections::HashSet::new();
        let mut files: Vec<MediaFile> = Vec::new();

        for filter in MEDIA_FILTERS {
            let mut search = client.search_messages(chat).filter(filter).limit(limit);
            if let Some(query) = query {
                search = search.query(query);
            }
            if offset_id > 0 {
                search = search.offset_id(offset_id);
            }

            loop {
                match search.next().await {
                    Ok(Some(msg)) => {
                        if let Some(Media::Document(doc)) = msg.media() {
                            if let Some(file) = media_file(msg.id(), &doc) {
                                if seen.insert(file.message_id) {
                                    files.push(file);
                                }
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(e) => {
                        if handle_flood_wait(&e).await {
                            continue;
                        }
                        return Err(e.into());
                    }
                }
            }
        }

        files.sort_unstable_by(|a, b| b.message_id.cmp(&a.message_id));
        files.truncate(limit);
        Ok(files)
    }

    /// Await the next incoming message carrying playable media, and return the
    /// chat it landed in plus the file. This is Telegram's own push channel —
    /// the UI used to re-list every source every 20 seconds to spot new files.
    pub async fn next_new_media(&self) -> Result<(String, MediaFile), AppError> {
        loop {
            // Clone the client out of the guard: `next_update` parks until
            // something arrives, and holding a read lock that long would block
            // logout (and, with a write-preferring RwLock, every other reader).
            let client = {
                let guard = self.client.read().await;
                guard.as_ref().cloned().ok_or(AppError::NotInitialized)?
            };

            match client.next_update().await {
                Ok(Update::NewMessage(msg)) => {
                    if let Some(Media::Document(doc)) = msg.media() {
                        if let Some(file) = media_file(msg.id(), &doc) {
                            // Saved Messages is our own user chat; report it under
                            // the "me" id the rest of the app addresses it by.
                            let chat_id = msg.chat().id();
                            let source = match self.get_cached_user().await {
                                Ok(me) if me.id() == chat_id => "me".to_string(),
                                _ => chat_id.to_string(),
                            };
                            return Ok((source, file));
                        }
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    if !handle_flood_wait(&e).await {
                        return Err(e.into());
                    }
                }
            }
        }
    }

    // List "Saved Messages" media (OPTIMIZED: uses cached user)
    pub async fn list_media(&self, limit: usize, offset_id: i32) -> Result<Vec<MediaFile>, AppError> {
        let me = Chat::User(self.get_cached_user().await?);
        self.collect_media(&me, None, offset_id, limit).await
    }

    /// Server-side search within a source. Unlike filtering the already-loaded
    /// page in the UI, this reaches the whole chat history.
    pub async fn search_media(
        &self,
        query: String,
        source_id: Option<String>,
        limit: usize,
    ) -> Result<Vec<MediaFile>, AppError> {
        let source = source_id.unwrap_or_else(|| "me".to_string());
        let chat = self.get_chat_by_source_id(&source).await?;
        self.collect_media(&chat, Some(&query), 0, limit).await
    }

    /// Search the whole account in one request, instead of one search per source.
    ///
    /// Each result carries the chat it came from, since it may be a chat the user
    /// has not added as a source.
    ///
    /// The media filters matter: an unfiltered global search returns ordinary
    /// text messages too, so a chat that merely mentions the title can fill the
    /// whole result window and crowd out the files. Asking Telegram for video
    /// and document messages only makes the search about media.
    pub async fn search_all_media(
        &self,
        query: String,
        limit: usize,
    ) -> Result<Vec<MediaFile>, AppError> {
        let client = {
            let guard = self.client.read().await;
            guard.as_ref().cloned().ok_or(AppError::NotInitialized)?
        };
        let me = self.get_cached_user().await?;

        let mut files = Vec::new();
        let mut seen = std::collections::HashSet::new();

        for filter in MEDIA_FILTERS {
            let mut search = client
                .search_all_messages()
                .query(&query)
                .filter(filter)
                .limit(limit);

            loop {
                match search.next().await {
                    Ok(Some(msg)) => {
                        let Some(Media::Document(doc)) = msg.media() else {
                            continue;
                        };
                        let Some(mut file) = media_file(msg.id(), &doc) else {
                            continue;
                        };

                        let chat_id = msg.chat().id();
                        let source = if me.id() == chat_id {
                            "me".to_string()
                        } else {
                            chat_id.to_string()
                        };

                        // The video and document filters overlap for some files.
                        if !seen.insert(format!("{}:{}", source, file.message_id)) {
                            continue;
                        }

                        file.source_id = Some(source);
                        files.push(file);
                    }
                    Ok(None) => break,
                    Err(e) => {
                        if handle_flood_wait(&e).await {
                            continue;
                        }
                        return Err(e.into());
                    }
                }
            }
        }

        Ok(files)
    }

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
                        // A flood wait isn't transient — burning retries on a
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

    /// Get sources configuration from Telegram Saved Messages
    pub async fn get_sources(&self) -> Result<SourcesConfig, AppError> {
        // Resolve the user before taking the client lock (see list_media_from_source).
        let me = self.get_cached_user().await?;
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        // Search for the sources config message
        let mut messages = client.search_messages(me).query(SOURCES_MARKER).limit(1);

        while let Some(msg) = messages.next().await.map_err(AppError::from)? {
            if let Some(text) = msg.text().strip_prefix(SOURCES_MARKER) {
                match serde_json::from_str::<SourcesConfig>(text) {
                    Ok(config) => {
                        info!("Loaded sources config: {} sources", config.sources.len());
                        return Ok(config);
                    }
                    Err(e) => {
                        warn!("Failed to parse sources config: {}", e);
                    }
                }
            }
        }

        // Return default config with just Saved Messages
        Ok(SourcesConfig {
            version: 1,
            sources: vec![MediaSource {
                id: "me".to_string(),
                source_type: "saved".to_string(),
                name: "Saved Messages".to_string(),
                is_default: true,
            }],
            active_source_id: "me".to_string(),
        })
    }

    /// Save sources configuration to Telegram Saved Messages
    pub async fn save_sources(&self, data: String) -> Result<bool, AppError> {
        // Resolve the user before taking the client lock (see list_media_from_source).
        let me = self.get_cached_user().await?;
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        // Find existing sources message
        let mut existing_msg_id: Option<i32> = None;
        let mut messages = client.search_messages(&me).query(SOURCES_MARKER).limit(1);

        while let Some(msg) = messages.next().await.map_err(AppError::from)? {
            if msg.text().starts_with(SOURCES_MARKER) {
                existing_msg_id = Some(msg.id());
                break;
            }
        }

        let full_message = format!("{}{}", SOURCES_MARKER, data);

        if let Some(msg_id) = existing_msg_id {
            info!("Editing existing sources config (id: {})", msg_id);
            let msgs = client
                .get_messages_by_id(&me, &[msg_id])
                .await
                .map_err(AppError::from)?;
            if let Some(Some(msg)) = msgs.first() {
                msg.edit(full_message).await.map_err(AppError::from)?;
                info!("Sources config updated");
                return Ok(true);
            }
        }

        // Send new message
        info!("Creating new sources config message");
        client
            .send_message(&me, full_message)
            .await
            .map_err(AppError::from)?;
        info!("Sources config saved");
        Ok(true)
    }

    /// List media from a specific source (chat/channel/group)
    pub async fn list_media_from_source(
        &self,
        source_id: String,
        limit: usize,
        offset_id: i32,
    ) -> Result<Vec<MediaFile>, AppError> {
        // Resolve the chat before taking the client lock: `get_chat_by_source_id`
        // acquires the same lock, and tokio's RwLock is write-preferring, so a
        // nested read deadlocks if a writer (logout/init) is queued in between.
        let chat = self.get_chat_by_source_id(&source_id).await?;
        let files = self.collect_media(&chat, None, offset_id, limit).await?;

        info!(
            "Listed {} media files from source {}",
            files.len(),
            source_id
        );
        Ok(files)
    }

    /// Search for a chat by username or title to add as source.
    ///
    /// `contacts.search` covers both the account's contacts and its dialogs,
    /// which is what "add a source" needs. The previous implementation called
    /// `resolve_username` on whatever the user typed — the docs warn it is
    /// "expensive to call, and can quickly cause long flood waits" — and then
    /// walked the whole dialog list on top.
    pub async fn search_chats(&self, query: String) -> Result<Vec<MediaSource>, AppError> {
        let client = {
            let guard = self.client.read().await;
            guard.as_ref().cloned().ok_or(AppError::NotInitialized)?
        };

        let query = query.trim().trim_start_matches('@').to_string();
        if query.is_empty() {
            return Ok(Vec::new());
        }

        let found = client
            .invoke(&tl::functions::contacts::Search {
                q: query.clone(),
                limit: 20,
            })
            .await
            .map_err(AppError::from)?;

        let found = match found {
            tl::enums::contacts::Found::Found(found) => found,
            // Generated TL enums only ever have the one variant today, but the
            // wildcard keeps this compiling if that changes.
            #[allow(unreachable_patterns)]
            _ => return Ok(Vec::new()),
        };

        let mut results: Vec<MediaSource> = Vec::new();

        // Raw TL chats convert back through grammers so the ids match the ones
        // `get_chat_by_source_id` compares against elsewhere.
        for raw in found.chats {
            let chat = Chat::from_raw(raw);
            let source_type = match &chat {
                Chat::User(_) => "user",
                Chat::Group(_) => "group",
                Chat::Channel(_) => "channel",
            };
            push_source(&mut results, chat.id().to_string(), source_type, chat.name());
        }

        for raw in found.users {
            let user = User::from_raw(raw);
            push_source(&mut results, user.id().to_string(), "user", user.first_name());
        }

        info!("Found {} chats matching '{}'", results.len(), query);
        Ok(results)
    }

    /// Get all dialogs that have video media (for discover functionality)
    pub async fn get_dialogs_with_media(&self) -> Result<Vec<MediaSource>, AppError> {
        // Clone the client so the scan and the probes do not hold the lock open.
        let client = {
            let guard = self.client.read().await;
            guard.as_ref().cloned().ok_or(AppError::NotInitialized)?
        };

        // Gather the candidate chats first; nothing here touches the network
        // beyond the dialog iterator itself.
        let mut candidates = Vec::new();
        let mut dialogs = client.iter_dialogs();
        let max_dialogs = 50; // Limit for performance

        while let Some(dialog) = dialogs.next().await.map_err(AppError::from)? {
            if candidates.len() >= max_dialogs {
                break;
            }

            // `Dialog::chat` borrows from the dialog, which is dropped at the
            // end of this iteration; the probe task needs an owned copy.
            let chat = dialog.chat().clone();
            let (id, source_type, name) = match &chat {
                grammers_client::types::Chat::User(u) => {
                    // Skip bots and self
                    if u.is_bot() {
                        continue;
                    }
                    (
                        u.id().to_string(),
                        "user".to_string(),
                        u.first_name().to_string(),
                    )
                }
                grammers_client::types::Chat::Group(g) => (
                    g.id().to_string(),
                    "group".to_string(),
                    g.title().to_string(),
                ),
                grammers_client::types::Chat::Channel(c) => (
                    c.id().to_string(),
                    "channel".to_string(),
                    c.title().to_string(),
                ),
            };

            candidates.push((id, source_type, name, chat));
        }

        // Ask Telegram whether each chat holds any video at all, rather than
        // scanning recent messages — a movie channel with recent chatter used to
        // read as empty. Probing serially made this take tens of seconds and
        // invited flood waits, so run a bounded number at once.
        const CONCURRENT_PROBES: usize = 6;
        let mut pending = candidates.into_iter();
        let mut probes = tokio::task::JoinSet::new();
        let mut results = Vec::new();

        loop {
            while probes.len() < CONCURRENT_PROBES {
                let Some((id, source_type, name, chat)) = pending.next() else {
                    break;
                };
                let client = client.clone();
                probes.spawn(async move {
                    let has_video = client
                        .search_messages(chat)
                        .filter(tl::enums::MessagesFilter::InputMessagesFilterVideo)
                        .limit(1)
                        .next()
                        .await
                        .map(|message| message.is_some())
                        // A chat we cannot probe is not worth failing the whole
                        // discover list over.
                        .unwrap_or(false);
                    (id, source_type, name, has_video)
                });
            }

            match probes.join_next().await {
                None => break,
                Some(Ok((id, source_type, name, true))) => results.push(MediaSource {
                    id,
                    source_type,
                    name,
                    is_default: false,
                }),
                Some(Ok(_)) => {}
                Some(Err(e)) => warn!("Dialog probe failed: {}", e),
            }
        }

        info!("Discovered {} sources with video content", results.len());
        Ok(results)
    }

    pub async fn logout(&self) -> Result<(), AppError> {
        let client = {
            let guard = self.client.read().await;
            guard.as_ref().cloned()
        };

        if let Some(client) = client {
            if client.is_authorized().await? {
                client.sign_out().await?;
            }
        }

        if let Some(path) = self.session_path.read().await.clone() {
            if path.exists() {
                std::fs::remove_file(&path)
                    .map_err(|e| AppError::Io(format!("Failed to remove session file: {}", e)))?;
            }
        }

        *self.client.write().await = None;
        *self.login.write().await = LoginPhase::Idle;
        *self.cached_me.write().await = None;
        self.chat_cache.write().await.clear();
        self.thumb_cache.write().await.clear();
        let (order, map) = &mut *self.message_cache.write().await;
        order.clear();
        map.clear();

        self.init().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grammers_mtsender::RpcError;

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

    #[test]
    fn login_phase_rejects_wrong_step() {
        for phase in [LoginPhase::Idle, LoginPhase::AwaitingQr { dc_id: 5 }] {
            assert!(matches!(
                phase.code_token(),
                Err(AppError::AuthRequired(message)) if message.contains("No login token")
            ));
            assert!(matches!(
                phase.password_token(),
                Err(AppError::AuthRequired(message)) if message.contains("No password token")
            ));
        }
        assert_eq!(LoginPhase::Idle.qr_dc_id(), DEFAULT_QR_DC_ID);
        assert_eq!(LoginPhase::AwaitingQr { dc_id: 4 }.qr_dc_id(), 4);
    }
}
