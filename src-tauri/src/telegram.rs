use std::sync::Arc;
use tokio::sync::RwLock;
use grammers_client::{Client, Config, SignInError, InitParams};
use grammers_client::types::{LoginToken, PasswordToken}; 
use grammers_session::Session;
use grammers_tl_types::{
    functions::messages, // `upload` removed as unused
    // `InputDocumentFileLocation`, `InputMessagesFilterVideo` removed as unused
    // `InputFileLocation` removed as unused
};
use std::path::PathBuf;
use tracing::{info, error, warn}; // Changed from `log` to `tracing`

// Hardcoded credentials as per user preference
const API_ID: i32 = REDACTED_API_ID;
const API_HASH: &str = "REDACTED_API_HASH";
const SESSION_FILE_NAME: &str = "teledrive.session";

#[derive(Clone)]
pub struct TelegramClient {
    client: Arc<RwLock<Option<Client>>>,
    phone_number: Arc<RwLock<Option<String>>>,
    login_token: Arc<RwLock<Option<LoginToken>>>, // Store the token object
    password_token: Arc<RwLock<Option<PasswordToken>>>, // Store the 2FA token
    session_path: Arc<RwLock<Option<PathBuf>>>, // Path to save session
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
    pub size: i64,
    pub mime_type: String,
    pub duration: Option<i32>,
    pub has_thumb: bool,  // Indicates if Telegram thumbnail is available
}

impl TelegramClient {
    pub fn new() -> Self {
        Self {
            client: Arc::new(RwLock::new(None)),
            phone_number: Arc::new(RwLock::new(None)),
            login_token: Arc::new(RwLock::new(None)),
            password_token: Arc::new(RwLock::new(None)),
            session_path: Arc::new(RwLock::new(None)),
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

        let client = Client::connect(Config {
            session: Session::load_file_or_create(&session_path).map_err(|e| e.to_string())?,
            api_id: API_ID,
            api_hash: API_HASH.to_string(),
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
                client.session().save_to_file(path)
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
        let token = token_guard.as_ref().ok_or("No login token (restart auth)")?;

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

    pub async fn get_me(&self) -> Result<String, String> {
         let client_guard = self.client.read().await;
         let client = client_guard.as_ref().ok_or("Client not initialized")?;
         let me = client.get_me().await.map_err(|e| e.to_string())?;
         Ok(me.username().map(|u| u.to_string()).unwrap_or_else(|| "Unknown".to_string()))
    }

    // List "Saved Messages" media
    pub async fn list_media(&self, limit: usize, offset_id: i32) -> Result<Vec<MediaFile>, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = client.get_me().await.map_err(|e| e.to_string())?;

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
                         if doc.mime_type().map(|m| m.starts_with("video") || m.starts_with("audio")).unwrap_or(false) {
                             // Check if document has a thumbnail
                             let has_thumb = !doc.thumbs().is_empty();
                             
                             files.push(MediaFile {
                                 message_id: msg.id(),
                                 file_name: doc.name().to_string(),
                                 size: doc.size() as i64,
                                 mime_type: doc.mime_type().unwrap_or("application/octet-stream").to_string(),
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

    pub async fn search_media(&self, query: String, limit: usize) -> Result<Vec<MediaFile>, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = client.get_me().await.map_err(|e| e.to_string())?;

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
                             
                             info!("Found media: name={:?}, mime={}, size={}, id={}, has_thumb={}", 
                                   doc.name(), mime, doc.size(), doc.id(), has_thumb);
                             
                             files.push(MediaFile {
                                 message_id: msg.id(),
                                 file_name: doc.name().to_string(),
                                 size: doc.size() as i64,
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

    
    // Core Streaming Function - Zero-Storage MTProto streaming
    pub async fn stream_file_chunk(&self, message_id: i32, offset: i64, limit: i32) -> Result<Vec<u8>, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        
        // Get current user (for Saved Messages)
        let me = client.get_me().await.map_err(|e| e.to_string())?;
        
        // Fetch the specific message by ID
        let msgs = client.get_messages_by_id(me, &[message_id]).await.map_err(|e| e.to_string())?;
        let msg = msgs.first().ok_or("Message not found")?.as_ref().ok_or("Message was deleted")?;
        
        // Get media from message
        let media = msg.media().ok_or("No media in message")?;
        
        // Log video info for debugging
        if let grammers_client::types::Media::Document(ref doc) = media {
            info!("Streaming document: name={}, size={}, offset={}, limit={}", 
                  doc.name(), doc.size(), offset, limit);
        }
        
        // Wrap media in Downloadable enum 
        let downloadable = grammers_client::types::Downloadable::Media(media);
        
        // Use iter_download for zero-storage streaming
        // This fetches bytes directly into memory via MTProto's upload.getFile
        // 
        // Note: DownloadIter uses chunk_size and skip_chunks to control offset.
        // We set a chunk size aligned with Telegram's requirements (MIN_CHUNK_SIZE = 4096)
        // and calculate how many chunks to skip based on the requested offset.
        
        const CHUNK_SIZE: i32 = 524288; // 512KB chunks (divisible by 4096)
        
        let chunks_to_skip = (offset / CHUNK_SIZE as i64) as i32;
        let offset_in_chunk = (offset % CHUNK_SIZE as i64) as usize;
        
        let mut download = client.iter_download(&downloadable)
            .chunk_size(CHUNK_SIZE)
            .skip_chunks(chunks_to_skip);
        
        let mut chunk_data = Vec::with_capacity(limit as usize);
        let mut remaining = limit as usize;
        let mut is_first_chunk = true;
        
        while remaining > 0 {
            match download.next().await {
                Ok(Some(bytes)) => {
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
                Ok(None) => break, // End of file
                Err(e) => return Err(format!("Download error: {}", e)),
            }
        }
        
        info!("Streamed {} bytes for message {}", chunk_data.len(), message_id);
        Ok(chunk_data)
    }

    
    pub async fn get_file_size(&self, message_id: i32) -> Result<i64, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = client.get_me().await.map_err(|e| e.to_string())?;
        let msgs = client.get_messages_by_id(me, &[message_id]).await.map_err(|e| e.to_string())?;
        let msg = msgs.first().ok_or("Message not found")?.as_ref().ok_or("Message deleted")?;
         match msg.media() {
            Some(grammers_client::types::Media::Document(d)) => Ok(d.size() as i64),
             _ => Err("Not a document".to_string()),
        }
    }

    /// Get thumbnail bytes for a video message
    pub async fn get_thumbnail(&self, message_id: i32) -> Result<Vec<u8>, String> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or("Client not initialized")?;
        let me = client.get_me().await.map_err(|e| e.to_string())?;
        
        let msgs = client.get_messages_by_id(me, &[message_id]).await.map_err(|e| e.to_string())?;
        let msg = msgs.first().ok_or("Message not found")?.as_ref().ok_or("Message deleted")?;
        
        let media = msg.media().ok_or("No media in message")?;
        
        match media {
            grammers_client::types::Media::Document(ref doc) => {
                // Get the thumbnail from document
                let thumbs = doc.thumbs();
                if thumbs.is_empty() {
                    return Err("No thumbnails available".to_string());
                }
                
                // Get the best quality thumbnail (usually the last one)
                // Download the document's thumbnail via the Downloadable::Media
                // We use the thumb attribute which should be a PhotoSize
                let downloadable = grammers_client::types::Downloadable::Media(media);
                
                // Download thumbnail - iter_download with small chunk and take first
                let mut download = client.iter_download(&downloadable)
                    .chunk_size(1024 * 64); // 64KB chunks for small thumbnails
                
                let mut thumb_data = Vec::new();
                // Thumbnails are small, so we just download the whole thing
                // But we cap at 500KB for safety
                let max_size = 500 * 1024;
                
                while let Ok(Some(chunk)) = download.next().await {
                    thumb_data.extend_from_slice(&chunk);
                    if thumb_data.len() > max_size {
                        break;
                    }
                }
                
                if thumb_data.is_empty() {
                    return Err("Failed to download thumbnail".to_string());
                }
                
                info!("Downloaded thumbnail: {} bytes for message {}", thumb_data.len(), message_id);
                Ok(thumb_data)
            }
            _ => Err("Not a document".to_string()),
        }
    }
}
