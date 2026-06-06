use grammers_client::types::photo_sizes::PhotoSize;
use grammers_client::types::{Chat, LoginToken, Message, PasswordToken, User};
use grammers_client::{Client, Config, InitParams, SignInError};
use grammers_session::Session;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::{error, info, warn}; // Changed from `log` to `tracing`

// API credentials will be loaded from .env
const SESSION_FILE_NAME: &str = "teledrive.session";

#[derive(Clone)]
pub struct TelegramClient {
    client: Arc<RwLock<Option<Client>>>,
    phone_number: Arc<RwLock<Option<String>>>,
    login_token: Arc<RwLock<Option<LoginToken>>>, // Store the token object
    password_token: Arc<RwLock<Option<PasswordToken>>>, // Store the 2FA token
    session_path: Arc<RwLock<Option<PathBuf>>>,   // Path to save session

    // OPTIMIZATION: Cache for get_me() result to avoid repeated API calls
    cached_me: Arc<RwLock<Option<User>>>,

    // OPTIMIZATION: Cache for chat lookups by ID (used in list_media_from_source)
    chat_cache: Arc<RwLock<HashMap<i64, Chat>>>,

    // OPTIMIZATION: Cache for message lookups during streaming (source:msg_id -> Message)
    // This dramatically reduces API calls during video playback
    message_cache: Arc<RwLock<HashMap<String, Message>>>,
}

#[derive(serde::Serialize, Debug)]
pub struct AuthState {
    pub success: bool,
    pub step: String, // "phone", "code", "password", "ready"
    pub error: Option<String>,
}

#[derive(serde::Serialize, Debug)]
pub struct MediaFile {
    pub message_id: i32,
    pub file_name: String,
    pub file_size: i64,
    pub mime_type: String,
    pub duration: Option<i32>,
    pub has_thumb: bool, // Indicates if Telegram thumbnail is available
}

// Watch progress marker for identifying the data message in Saved Messages
const WATCH_DATA_MARKER: &str = "MIRAI_WATCH_DATA::";

/// Watch progress data stored in Telegram Saved Messages
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
pub struct WatchProgressData {
    pub version: i32,
    pub items: std::collections::HashMap<String, WatchProgressItem>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
pub struct WatchProgressItem {
    pub position: f64,     // Playback position in seconds
    pub duration: f64,     // Total duration in seconds
    pub file_name: String, // Movie filename
    pub last_watched: i64, // Unix timestamp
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

impl TelegramClient {
    pub fn new() -> Self {
        Self {
            client: Arc::new(RwLock::new(None)),
            phone_number: Arc::new(RwLock::new(None)),
            login_token: Arc::new(RwLock::new(None)),
            password_token: Arc::new(RwLock::new(None)),
            session_path: Arc::new(RwLock::new(None)),
            cached_me: Arc::new(RwLock::new(None)),
            chat_cache: Arc::new(RwLock::new(HashMap::new())),
            message_cache: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    fn get_session_path() -> PathBuf {
        let mut path = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        #[cfg(target_os = "windows")]
        {
            path.push(".teledrive");
        }
        #[cfg(not(target_os = "windows"))]
        {
            if let Ok(home) = std::env::var("HOME") {
                path = PathBuf::from(home).join(".teledrive");
            }
        }

        if !path.exists() {
            let _ = std::fs::create_dir_all(&path);
        }
        path.join(SESSION_FILE_NAME)
    }

    pub async fn init(&self) -> Result<(), String> {
        info!("Initializing Telegram Client...");
        let session_path = Self::get_session_path();
        info!("Session path: {:?}", session_path);

        // Load environment variables from .env (for local development)
        dotenv::dotenv().ok();

        // Use compile-time environment variables for release builds,
        // fallback to runtime environment variables for local developers
        let api_id: i32 = if let Some(id) = option_env!("RELEASE_API_ID") {
            id.parse()
                .map_err(|_| "RELEASE_API_ID must be a valid integer")?
        } else {
            std::env::var("API_ID")
                .map_err(|_| "API_ID environment variable not found. Please get one from my.telegram.org and set it in your .env file.")?
                .parse()
                .map_err(|_| "API_ID must be a valid integer")?
        };

        let api_hash = if let Some(hash) = option_env!("RELEASE_API_HASH") {
            hash.to_string()
        } else {
            std::env::var("API_HASH")
                .map_err(|_| "API_HASH environment variable not found. Please get one from my.telegram.org and set it in your .env file.")?
        };

        let client = Client::connect(Config {
            session: Session::load_file_or_create(&session_path).map_err(|e| e.to_string())?,
            api_id,
            api_hash,
            params: InitParams::default(),
        })
        .await
        .map_err(|e| e.to_string())?;

        // Check if authorized
        let authorized = client.is_authorized().await.map_err(|e| e.to_string())?;
        info!("Client authorized: {}", authorized);

        *self.client.write().await = Some(client);
        *self.session_path.write().await = Some(session_path);
        Ok(())
    }

    /// Save the current session to disk
    async fn save_session(&self) -> Result<(), String> {
        let client_guard = self.client.read().await;
        if let Some(client) = client_guard.as_ref() {
            if let Some(path) = self.session_path.read().await.as_ref() {
                client
                    .session()
                    .save_to_file(path)
                    .map_err(|e| format!("Failed to save session: {}", e))?;
                info!("Session saved to {:?}", path);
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

    pub async fn send_code(&self, phone: String) -> Result<AuthState, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;

        match client.request_login_code(&phone).await {
            Ok(token) => {
                *self.phone_number.write().await = Some(phone);
                *self.login_token.write().await = Some(token);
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

    pub async fn sign_in(&self, code: String) -> Result<AuthState, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;

        // Hold the lock during the async call
        let token_guard = self.login_token.read().await;
        let token = token_guard
            .as_ref()
            .ok_or("No login token (restart auth)")?;

        match client.sign_in(token, &code).await {
            Ok(_) => {
                // Drop locks before saving session
                drop(token_guard);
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
                *self.password_token.write().await = Some(token.clone());
                Ok(AuthState {
                    success: true,
                    step: "password".to_string(),
                    error: token.hint().map(|s| s.to_string()),
                })
            }
            Err(e) => Ok(AuthState {
                success: false,
                step: "code".to_string(),
                error: Some(e.to_string()),
            }),
        }
    }

    pub async fn check_password(&self, password: String) -> Result<AuthState, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;

        let token_guard = self.password_token.read().await;
        let token = token_guard.as_ref().ok_or("No password token")?;

        // Clone the token as required
        match client.check_password(token.clone(), &password).await {
            Ok(_) => {
                // Drop locks before saving session
                drop(token_guard);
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
    pub async fn get_me(&self) -> Result<String, String> {
        let user = self.get_cached_user().await?;
        Ok(user
            .username()
            .map(|u| u.to_string())
            .unwrap_or_else(|| "Unknown".to_string()))
    }

    /// Helper: Get Chat object by source ID (with caching)
    /// source_id can be "me" or a chat/channel ID
    pub async fn get_chat_by_source_id(&self, source_id: &str) -> Result<Chat, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;

        // 1. Handle "me" (Saved Messages)
        if source_id == "me" {
            return Ok(Chat::User(self.get_cached_user().await?));
        }

        let chat_id: i64 = source_id.parse().map_err(|_| "Invalid source ID")?;

        // 2. Check cache first
        {
            let cache = self.chat_cache.read().await;
            if let Some(chat) = cache.get(&chat_id) {
                return Ok(chat.clone());
            }
        }

        // 3. Search in dialogs
        // Note: This iterates dialogs to find the chat. For very large account usage,
        // we might need more efficient ways (like resolve_username if we had it, or get_entity)
        // But get_entity often requires access hash which we might not have reliably without dialogs.
        let mut dialogs = client.iter_dialogs();
        while let Some(dialog) = dialogs.next().await.map_err(|e| e.to_string())? {
            let chat = dialog.chat();
            if chat.id() == chat_id {
                // Found it! Cache and return
                let mut cache = self.chat_cache.write().await;
                cache.insert(chat_id, chat.clone());
                return Ok(chat.clone());
            }
        }

        Err(format!("Chat not found for ID: {}", source_id))
    }

    /// OPTIMIZATION: Get cached User object, fetching only if not cached
    /// Returns the cached User for internal use (avoids repeated API calls)
    async fn get_cached_user(&self) -> Result<User, String> {
        // Check cache first
        {
            let cache_guard = self.cached_me.read().await;
            if let Some(ref user) = *cache_guard {
                return Ok(user.clone());
            }
        }

        // Not cached, fetch from API
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = client.get_me().await.map_err(|e| e.to_string())?;

        // Store in cache
        {
            let mut cache_guard = self.cached_me.write().await;
            *cache_guard = Some(me.clone());
        }

        info!("Cached user info for: {:?}", me.username());
        Ok(me)
    }

    // List "Saved Messages" media (OPTIMIZED: uses cached user)
    pub async fn list_media(&self, limit: usize, offset_id: i32) -> Result<Vec<MediaFile>, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = self.get_cached_user().await?;

        let mut files = Vec::new();
        // Use iter_messages with limit
        let mut messages = client.iter_messages(me).limit(limit);

        if offset_id > 0 {
            messages = messages.offset_id(offset_id);
        }

        while let Some(msg) = messages.next().await.map_err(|e| e.to_string())? {
            if let Some(media) = msg.media() {
                match media {
                    grammers_client::types::Media::Document(doc) => {
                        if doc
                            .mime_type()
                            .map(|m| m.starts_with("video") || m.starts_with("audio"))
                            .unwrap_or(false)
                        {
                            // Check if document has a thumbnail
                            let has_thumb = !doc.thumbs().is_empty();

                            files.push(MediaFile {
                                message_id: msg.id(),
                                file_name: doc.name().to_string(),
                                file_size: doc.size() as i64,
                                mime_type: doc
                                    .mime_type()
                                    .unwrap_or("application/octet-stream")
                                    .to_string(),
                                duration: None,
                                has_thumb,
                            });
                        }
                    }
                    _ => {}
                }
            }
        }

        Ok(files)
    }

    pub async fn search_media(
        &self,
        query: String,
        limit: usize,
    ) -> Result<Vec<MediaFile>, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = self.get_cached_user().await?;

        let mut files = Vec::new();
        let mut messages = client.search_messages(me).query(&query).limit(limit);

        while let Some(msg) = messages.next().await.map_err(|e| e.to_string())? {
            if let Some(media) = msg.media() {
                match media {
                    grammers_client::types::Media::Document(doc) => {
                        let mime = doc.mime_type().unwrap_or("unknown");
                        if mime.starts_with("video") || mime.starts_with("audio") {
                            // Check if document has a thumbnail
                            let has_thumb = !doc.thumbs().is_empty();

                            info!(
                                "Found media: name={:?}, mime={}, size={}, id={}, has_thumb={}",
                                doc.name(),
                                mime,
                                doc.size(),
                                doc.id(),
                                has_thumb
                            );

                            files.push(MediaFile {
                                message_id: msg.id(),
                                file_name: doc.name().to_string(),
                                file_size: doc.size() as i64,
                                mime_type: mime.to_string(),
                                duration: None,
                                has_thumb,
                            });
                        } else {
                            info!("Skipping document: mime={}, name={:?}", mime, doc.name());
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(files)
    }

    // Core Streaming Function - Zero-Storage MTProto streaming (OPTIMIZED: uses cached user)
    // With timeout, retry logic, and robust error handling for smooth streaming
    pub async fn stream_file_chunk(
        &self,
        message_id: i32,
        source_id: Option<String>,
        offset: i64,
        limit: i32,
    ) -> Result<Vec<u8>, String> {
        use std::time::Duration;
        use tokio::time::timeout;

        const CHUNK_TIMEOUT: Duration = Duration::from_secs(15); // Timeout per chunk fetch
        const MAX_RETRIES: u32 = 3; // Maximum retry attempts
        const CHUNK_SIZE: i32 = 524288; // 512KB chunks - maximum allowed by grammers library

        let client_guard = self.client.read().await;
        let _client = client_guard.as_ref().ok_or("Client not initialized")?;

        // Get chat to fetch from (default to "me")
        let source = source_id.unwrap_or_else(|| "me".to_string());

        // Drop the lock before calling get_chat_by_source_id to avoid lock contention
        drop(client_guard);
        let chat = self.get_chat_by_source_id(&source).await?;

        // Re-acquire the lock after getting chat
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;

        // Create cache key for this message
        let cache_key = format!("{}:{}", source, message_id);

        // Try to get message from cache first
        let msg = {
            let cache = self.message_cache.read().await;
            cache.get(&cache_key).cloned()
        };

        let msg = match msg {
            Some(cached_msg) => cached_msg,
            None => {
                // Not in cache, fetch from Telegram with retry
                let mut retry_count = 0;
                let fetched_msg = loop {
                    match client.get_messages_by_id(&chat, &[message_id]).await {
                        Ok(msgs) => {
                            let message = msgs
                                .first()
                                .ok_or("Message not found")?
                                .as_ref()
                                .ok_or("Message was deleted")?;
                            break message.clone();
                        }
                        Err(e) => {
                            retry_count += 1;
                            if retry_count >= MAX_RETRIES {
                                return Err(format!(
                                    "Failed to get message after {} retries: {}",
                                    MAX_RETRIES, e
                                ));
                            }
                            warn!(
                                "Retry {}/{} getting message {}: {}",
                                retry_count, MAX_RETRIES, message_id, e
                            );
                            tokio::time::sleep(Duration::from_millis(200 * retry_count as u64))
                                .await;
                        }
                    }
                };

                // Store in cache for future chunk requests
                {
                    let mut cache = self.message_cache.write().await;
                    // Limit cache size to prevent memory bloat (keep last 10 messages)
                    if cache.len() >= 10 {
                        // Remove oldest entry (simple approach - just clear if too big)
                        let first_key = cache.keys().next().cloned();
                        if let Some(key) = first_key {
                            cache.remove(&key);
                        }
                    }
                    cache.insert(cache_key, fetched_msg.clone());
                }

                fetched_msg
            }
        };

        // Get media from message
        let media = msg.media().ok_or("No media in message")?;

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

        // Calculate chunk positioning - avoid i32 overflow in grammers skip_chunks
        // grammers does (limit * n) as i64 internally but limit*n can overflow i32
        const MAX_SAFE_SKIP: i32 = 4000; // Stay safely under i32::MAX / CHUNK_SIZE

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
                    consecutive_errors += 1;
                    if consecutive_errors >= MAX_RETRIES {
                        error!(
                            "Download error after {} retries at offset {}: {}",
                            MAX_RETRIES, offset, e
                        );
                        return Err(format!("Download error: {}", e));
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
                        return Err("Chunk download timed out".to_string());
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
    ) -> Result<(i64, String), String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;

        let source = source_id.unwrap_or_else(|| "me".to_string());
        let chat = self.get_chat_by_source_id(&source).await?;

        let msgs = client
            .get_messages_by_id(&chat, &[message_id])
            .await
            .map_err(|e| e.to_string())?;
        let msg = msgs
            .first()
            .ok_or("Message not found")?
            .as_ref()
            .ok_or("Message deleted")?;
        match msg.media() {
            Some(grammers_client::types::Media::Document(d)) => Ok((
                d.size() as i64,
                d.mime_type()
                    .unwrap_or("application/octet-stream")
                    .to_string(),
            )),
            _ => Err("Not a document".to_string()),
        }
    }

    /// Get thumbnail bytes for a video message
    pub async fn get_thumbnail(
        &self,
        message_id: i32,
        source_id: Option<String>,
    ) -> Result<Vec<u8>, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;

        let source = source_id.unwrap_or_else(|| "me".to_string());
        let chat = self.get_chat_by_source_id(&source).await?;

        let msgs = client
            .get_messages_by_id(&chat, &[message_id])
            .await
            .map_err(|e| e.to_string())?;
        let msg = msgs
            .first()
            .ok_or("Message not found")?
            .as_ref()
            .ok_or("Message deleted")?;

        let media = msg.media().ok_or("No media in message")?;

        match media {
            grammers_client::types::Media::Document(ref doc) => {
                // Get the thumbnail from document
                let thumbs = doc.thumbs();
                if thumbs.is_empty() {
                    return Err("No thumbnails available".to_string());
                }

                // Select the best quality thumbnail
                // We want the most detailed one, but not too big
                let thumb = thumbs
                    .iter()
                    .max_by_key(|t| match t {
                        PhotoSize::Size(s) => s.width * s.height,
                        PhotoSize::Progressive(s) => s.width * s.height,
                        _ => 0,
                    })
                    .ok_or("No suitable thumbnail size found")?;

                info!(
                    "Downloading thumbnail for message {}: {:?}",
                    message_id, thumb
                );
                let downloadable = grammers_client::types::Downloadable::PhotoSize(thumb.clone());

                // Download thumbnail - iter_download with small chunk
                let mut download = client.iter_download(&downloadable).chunk_size(65536); // 64KB chunks

                let mut thumb_data = Vec::new();
                let max_size = 1024 * 1024; // Cap at 1MB for safety

                loop {
                    match download.next().await {
                        Ok(Some(chunk)) => {
                            thumb_data.extend_from_slice(&chunk);
                            if thumb_data.len() > max_size {
                                warn!(
                                    "Thumbnail for message {} exceeded 1MB, truncating",
                                    message_id
                                );
                                break;
                            }
                        }
                        Ok(None) => break,
                        Err(e) => return Err(format!("Download failed: {}", e)),
                    }
                }

                if thumb_data.is_empty() {
                    return Err("Failed to download thumbnail data".to_string());
                }

                info!(
                    "Downloaded thumbnail: {} bytes for message {}",
                    thumb_data.len(),
                    message_id
                );
                Ok(thumb_data)
            }
            _ => Err("Not a document".to_string()),
        }
    }

    /// Get watch progress data from Telegram Saved Messages
    /// Searches for a message starting with MIRAI_WATCH_DATA:: marker
    pub async fn get_watch_progress(&self) -> Result<WatchProgressData, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = self.get_cached_user().await?;

        // Search for the watch data message using the marker
        let mut messages = client.search_messages(me).query(WATCH_DATA_MARKER).limit(1);

        while let Some(msg) = messages.next().await.map_err(|e| e.to_string())? {
            if let Some(text) = msg.text().strip_prefix(WATCH_DATA_MARKER) {
                match serde_json::from_str::<WatchProgressData>(text) {
                    Ok(data) => {
                        info!("Loaded watch progress: {} items", data.items.len());
                        return Ok(data);
                    }
                    Err(e) => {
                        warn!("Failed to parse watch progress: {}", e);
                    }
                }
            }
        }

        // Return empty data if no progress found
        Ok(WatchProgressData {
            version: 1,
            items: std::collections::HashMap::new(),
        })
    }

    /// Save watch progress data to Telegram Saved Messages
    /// Creates a new message or edits existing one
    pub async fn save_watch_progress(&self, data: String) -> Result<bool, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = self.get_cached_user().await?;

        // First, try to find existing watch data message
        let mut existing_msg_id: Option<i32> = None;
        let mut messages = client
            .search_messages(&me)
            .query(WATCH_DATA_MARKER)
            .limit(1);

        while let Some(msg) = messages.next().await.map_err(|e| e.to_string())? {
            if msg.text().starts_with(WATCH_DATA_MARKER) {
                existing_msg_id = Some(msg.id());
                break;
            }
        }

        let full_message = format!("{}{}", WATCH_DATA_MARKER, data);

        if let Some(msg_id) = existing_msg_id {
            // Edit existing message
            info!("Editing existing watch progress message (id: {})", msg_id);

            // Get the message to edit
            let msgs = client
                .get_messages_by_id(&me, &[msg_id])
                .await
                .map_err(|e| e.to_string())?;
            if let Some(Some(msg)) = msgs.first() {
                msg.edit(full_message).await.map_err(|e| {
                    error!("Failed to edit watch progress: {}", e);
                    e.to_string()
                })?;
                info!("Watch progress updated successfully");
                return Ok(true);
            }
        }

        // Send new message if no existing one
        info!("Creating new watch progress message");
        client.send_message(&me, full_message).await.map_err(|e| {
            error!("Failed to save watch progress: {}", e);
            e.to_string()
        })?;

        info!("Watch progress saved successfully");
        Ok(true)
    }

    /// Get sources configuration from Telegram Saved Messages
    pub async fn get_sources(&self) -> Result<SourcesConfig, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = self.get_cached_user().await?;

        // Search for the sources config message
        let mut messages = client.search_messages(me).query(SOURCES_MARKER).limit(1);

        while let Some(msg) = messages.next().await.map_err(|e| e.to_string())? {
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
    pub async fn save_sources(&self, data: String) -> Result<bool, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = self.get_cached_user().await?;

        // Find existing sources message
        let mut existing_msg_id: Option<i32> = None;
        let mut messages = client.search_messages(&me).query(SOURCES_MARKER).limit(1);

        while let Some(msg) = messages.next().await.map_err(|e| e.to_string())? {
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
                .map_err(|e| e.to_string())?;
            if let Some(Some(msg)) = msgs.first() {
                msg.edit(full_message).await.map_err(|e| e.to_string())?;
                info!("Sources config updated");
                return Ok(true);
            }
        }

        // Send new message
        info!("Creating new sources config message");
        client
            .send_message(&me, full_message)
            .await
            .map_err(|e| e.to_string())?;
        info!("Sources config saved");
        Ok(true)
    }

    /// List media from a specific source (chat/channel/group)
    pub async fn list_media_from_source(
        &self,
        source_id: String,
        limit: usize,
        offset_id: i32,
    ) -> Result<Vec<MediaFile>, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;

        // Get the chat using shared helper
        let chat = self.get_chat_by_source_id(&source_id).await?;

        let mut files = Vec::new();
        let mut messages = client.iter_messages(&chat).limit(limit);

        if offset_id > 0 {
            messages = messages.offset_id(offset_id);
        }

        while let Some(msg) = messages.next().await.map_err(|e| e.to_string())? {
            if let Some(media) = msg.media() {
                match media {
                    grammers_client::types::Media::Document(doc) => {
                        if doc
                            .mime_type()
                            .map(|m| m.starts_with("video") || m.starts_with("audio"))
                            .unwrap_or(false)
                        {
                            let has_thumb = !doc.thumbs().is_empty();

                            files.push(MediaFile {
                                message_id: msg.id(),
                                file_name: doc.name().to_string(),
                                file_size: doc.size() as i64,
                                mime_type: doc
                                    .mime_type()
                                    .unwrap_or("application/octet-stream")
                                    .to_string(),
                                duration: None,
                                has_thumb,
                            });
                        }
                    }
                    _ => {}
                }
            }
        }

        info!(
            "Listed {} media files from source {}",
            files.len(),
            source_id
        );
        Ok(files)
    }

    /// Search for a chat by username or title to add as source
    pub async fn search_chats(&self, query: String) -> Result<Vec<MediaSource>, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;

        let mut results = Vec::new();

        // Try to resolve as username first
        if let Ok(Some(chat)) = client.resolve_username(&query).await {
            let (id, source_type, name) = match &chat {
                grammers_client::types::Chat::User(u) => (
                    u.id().to_string(),
                    "user".to_string(),
                    u.first_name().to_string(),
                ),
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

            results.push(MediaSource {
                id,
                source_type,
                name,
                is_default: false,
            });
        }

        // Also search in dialogs
        let mut dialogs = client.iter_dialogs();
        let mut count = 0;
        while let Some(dialog) = dialogs.next().await.map_err(|e| e.to_string())? {
            let chat = dialog.chat();
            let title = match &chat {
                grammers_client::types::Chat::User(u) => u.first_name().to_string(),
                grammers_client::types::Chat::Group(g) => g.title().to_string(),
                grammers_client::types::Chat::Channel(c) => c.title().to_string(),
            };

            if title.to_lowercase().contains(&query.to_lowercase()) {
                let (id, source_type) = match &chat {
                    grammers_client::types::Chat::User(u) => {
                        (u.id().to_string(), "user".to_string())
                    }
                    grammers_client::types::Chat::Group(g) => {
                        (g.id().to_string(), "group".to_string())
                    }
                    grammers_client::types::Chat::Channel(c) => {
                        (c.id().to_string(), "channel".to_string())
                    }
                };

                // Avoid duplicates
                if !results.iter().any(|r| r.id == id) {
                    results.push(MediaSource {
                        id,
                        source_type,
                        name: title,
                        is_default: false,
                    });
                }
            }

            count += 1;
            if count > 100 || results.len() >= 10 {
                break;
            }
        }

        info!("Found {} chats matching '{}'", results.len(), query);
        Ok(results)
    }

    /// Get all dialogs that have video media (for discover functionality)
    pub async fn get_dialogs_with_media(&self) -> Result<Vec<MediaSource>, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;

        let mut results = Vec::new();
        let mut dialogs = client.iter_dialogs();
        let mut count = 0;
        let max_dialogs = 50; // Limit for performance

        while let Some(dialog) = dialogs.next().await.map_err(|e| e.to_string())? {
            let chat = dialog.chat();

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

            // Check if this chat has any video files
            let mut has_video = false;
            let chat_clone = chat.clone();
            let mut messages = client.iter_messages(chat_clone).limit(20); // Check first 20 messages

            while let Some(msg) = messages.next().await.map_err(|e| e.to_string())? {
                if let Some(media) = msg.media() {
                    if let grammers_client::types::Media::Document(doc) = media {
                        if doc
                            .mime_type()
                            .map(|m| m.starts_with("video"))
                            .unwrap_or(false)
                        {
                            has_video = true;
                            break;
                        }
                    }
                }
            }

            if has_video {
                results.push(MediaSource {
                    id,
                    source_type,
                    name,
                    is_default: false,
                });
            }

            count += 1;
            if count >= max_dialogs {
                break;
            }
        }

        info!("Discovered {} sources with video content", results.len());
        Ok(results)
    }

    pub async fn logout(&self) -> Result<(), String> {
        let client = {
            let guard = self.client.read().await;
            guard.as_ref().cloned()
        };

        if let Some(client) = client {
            if client.is_authorized().await.map_err(|e| e.to_string())? {
                client.sign_out().await.map_err(|e| e.to_string())?;
            }
        }

        if let Some(path) = self.session_path.read().await.clone() {
            if path.exists() {
                std::fs::remove_file(&path)
                    .map_err(|e| format!("Failed to remove session file: {}", e))?;
            }
        }

        *self.client.write().await = None;
        *self.phone_number.write().await = None;
        *self.login_token.write().await = None;
        *self.password_token.write().await = None;
        *self.cached_me.write().await = None;
        self.chat_cache.write().await.clear();
        self.message_cache.write().await.clear();

        self.init().await
    }
}
