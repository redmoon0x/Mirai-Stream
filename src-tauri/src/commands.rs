//! Tauri commands
//! All frontend-invokable commands for authentication, media listing, and playback

use tauri::{AppHandle, State, Manager};
use std::sync::Arc;
use std::process::Command as StdCommand;
use anyhow::Result;
use tracing::{info, error, debug};
use serde::{Serialize, Deserialize};

use crate::state::AppState;
use crate::tdlib::{TdClient, TdConfig, AuthState};
use crate::streaming;
use crate::data::{MediaFile, fetch_media_files, search_media_files};

/// Response wrapper for commands
#[derive(Serialize)]
pub struct CommandResult<T: Serialize> {
    pub success: bool,
    pub data: Option<T>,
    pub error: Option<String>,
}

impl<T: Serialize> CommandResult<T> {
    pub fn ok(data: T) -> Self {
        Self {
            success: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn err(message: impl Into<String>) -> Self {
        Self {
            success: false,
            data: None,
            error: Some(message.into()),
        }
    }
}

/// Initialize TDLib with API credentials
#[tauri::command]
pub async fn init_tdlib(
    api_id: i32,
    api_hash: String,
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<()>, String> {
    info!("Initializing TDLib with api_id: {}", api_id);

    // Use a directory outside the project to avoid triggering dev server file watcher
    let data_dir = std::env::temp_dir().join("teledrive_data");
    let files_dir = std::env::temp_dir().join("teledrive_files");
    
    // Create directories if they don't exist
    let _ = std::fs::create_dir_all(&data_dir);
    let _ = std::fs::create_dir_all(&files_dir);

    // Create TDLib config
    let config = TdConfig {
        api_id,
        api_hash,
        database_directory: data_dir.to_string_lossy().to_string(),
        files_directory: files_dir.to_string_lossy().to_string(),
    };

    // Store config
    *state.td_config.write().await = config.clone();

    // Create TDLib client
    match TdClient::new(config).await {
        Ok(client) => {
            let client = Arc::new(client);
            
            // Start streaming server
            match streaming::start_server(client.clone()).await {
                Ok((port, streaming_state)) => {
                    info!("Streaming server started on port {}", port);
                    *state.streaming_port.write().await = Some(port);
                    *state.streaming_state.write().await = Some(streaming_state);
                }
                Err(e) => {
                    error!("Failed to start streaming server: {}", e);
                    return Ok(CommandResult::err(format!("Failed to start streaming server: {}", e)));
                }
            }

            // Store client
            *state.td_client.write().await = Some(client);

            Ok(CommandResult::ok(()))
        }
        Err(e) => {
            error!("Failed to create TDLib client: {}", e);
            Ok(CommandResult::err(format!("Failed to create TDLib client: {}", e)))
        }
    }
}

/// Get current authentication state
#[tauri::command]
pub async fn get_auth_state(
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<AuthState>, String> {
    let auth_state = state.get_auth_state().await;
    Ok(CommandResult::ok(auth_state))
}

/// Submit phone number for authentication
#[tauri::command]
pub async fn submit_phone_number(
    phone: String,
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<()>, String> {
    info!("Submitting phone number: {}", phone);
    
    // Validate phone format - must start with +
    let phone = if phone.starts_with('+') {
        phone
    } else {
        format!("+{}", phone)
    };
    info!("Phone number (formatted): {}", phone);
    
    info!("Getting TDLib client...");
    let client = state.get_client().await
        .ok_or_else(|| "TDLib not initialized".to_string())?;
    
    info!("Got client, checking auth state...");
    let auth_state = state.get_auth_state().await;
    info!("Current auth state: {:?}", auth_state);

    info!("Calling send_phone_number with timeout...");
    
    // Use timeout to prevent hanging forever
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        client.send_phone_number(&phone)
    ).await;
    
    match result {
        Ok(Ok(_)) => {
            info!("Phone number submitted successfully");
            Ok(CommandResult::ok(()))
        },
        Ok(Err(e)) => {
            error!("Failed to submit phone: {}", e);
            Ok(CommandResult::err(format!("Failed to submit phone: {}", e)))
        },
        Err(_) => {
            error!("Phone number submission timed out after 30 seconds");
            Ok(CommandResult::err("Request timed out. Please try again.".to_string()))
        }
    }
}

/// Submit authentication code
#[tauri::command]
pub async fn submit_auth_code(
    code: String,
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<()>, String> {
    info!("Submitting auth code");
    
    let client = state.get_client().await
        .ok_or_else(|| "TDLib not initialized".to_string())?;

    match client.send_auth_code(&code).await {
        Ok(_) => Ok(CommandResult::ok(())),
        Err(e) => Ok(CommandResult::err(format!("Failed to submit code: {}", e))),
    }
}

/// Submit 2FA password
#[tauri::command]
pub async fn submit_password(
    password: String,
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<()>, String> {
    info!("Submitting 2FA password");
    
    let client = state.get_client().await
        .ok_or_else(|| "TDLib not initialized".to_string())?;

    match client.send_password(&password).await {
        Ok(_) => Ok(CommandResult::ok(())),
        Err(e) => Ok(CommandResult::err(format!("Failed to submit password: {}", e))),
    }
}

/// Logout and clear session
#[tauri::command]
pub async fn logout(
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<()>, String> {
    info!("Logging out");
    
    let client = state.get_client().await
        .ok_or_else(|| "TDLib not initialized".to_string())?;

    match client.logout().await {
        Ok(_) => {
            // Clear cached data
            state.metadata_cache.clear();
            *state.saved_messages_chat_id.write().await = None;
            Ok(CommandResult::ok(()))
        }
        Err(e) => Ok(CommandResult::err(format!("Failed to logout: {}", e))),
    }
}

/// Fetch media files from Saved Messages
#[tauri::command]
pub async fn get_media_files(
    offset_message_id: i64,
    limit: i32,
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<Vec<MediaFile>>, String> {
    info!("Fetching media files, offset: {}, limit: {}", offset_message_id, limit);
    
    info!("Getting TDLib client...");
    let client = state.get_client().await
        .ok_or_else(|| "TDLib not initialized".to_string())?;
    info!("Got TDLib client");

    // Process any pending updates
    info!("Processing updates...");
    client.process_updates().await;
    info!("Updates processed");

    // Get or cache Saved Messages chat ID
    info!("Acquiring read lock on saved_messages_chat_id...");
    let cached_id = state.saved_messages_chat_id.read().await;
    info!("Got read lock, checking value...");
    let chat_id = match *cached_id {
        Some(id) => {
            info!("Using cached chat ID: {}", id);
            drop(cached_id); // Release lock before returning
            id
        },
        None => {
            drop(cached_id); // Release lock before making TDLib call
            info!("Fetching chat ID from TDLib...");
            let result = tokio::time::timeout(
                std::time::Duration::from_secs(15),
                client.get_saved_messages_chat_id()
            ).await;
            
            match result {
                Ok(Ok(id)) => {
                    info!("Got chat ID: {}", id);
                    *state.saved_messages_chat_id.write().await = Some(id);
                    id
                }
                Ok(Err(e)) => {
                    error!("Failed to get Saved Messages: {}", e);
                    return Ok(CommandResult::err(format!("Failed to get Saved Messages: {}", e)));
                }
                Err(_) => {
                    error!("Timeout getting Saved Messages chat ID");
                    return Ok(CommandResult::err("Timeout getting Saved Messages".to_string()));
                }
            }
        }
    };

    info!("Fetching media files from chat {}...", chat_id);
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        fetch_media_files(&client, chat_id, offset_message_id, limit)
    ).await;
    
    match result {
        Ok(Ok(files)) => {
            info!("Got {} media files", files.len());
            // Register file sizes in streaming state
            if let Some(streaming) = state.streaming_state.read().await.as_ref() {
                for file in &files {
                    streaming.register_file(file.file_id, file.file_size);
                    state.metadata_cache.insert(file.file_id, file.file_size, file.mime_type.clone());
                }
            }
            Ok(CommandResult::ok(files))
        }
        Ok(Err(e)) => {
            error!("Failed to fetch media: {}", e);
            Ok(CommandResult::err(format!("Failed to fetch media: {}", e)))
        }
        Err(_) => {
            error!("Timeout fetching media files");
            Ok(CommandResult::err("Timeout fetching media files".to_string()))
        }
    }
}

/// Search media files by filename
#[tauri::command]
pub async fn search_files(
    query: String,
    limit: i32,
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<Vec<MediaFile>>, String> {
    debug!("Searching media files: {}", query);
    
    let client = state.get_client().await
        .ok_or_else(|| "TDLib not initialized".to_string())?;

    let chat_id = state.saved_messages_chat_id.read().await
        .ok_or_else(|| "Saved Messages not loaded".to_string())?;

    match search_media_files(&client, chat_id, &query, limit).await {
        Ok(files) => {
            // Register file sizes
            if let Some(streaming) = state.streaming_state.read().await.as_ref() {
                for file in &files {
                    streaming.register_file(file.file_id, file.file_size);
                }
            }
            Ok(CommandResult::ok(files))
        }
        Err(e) => Ok(CommandResult::err(format!("Search failed: {}", e))),
    }
}

/// Get stream URL for a file
#[tauri::command]
pub async fn get_stream_url(
    file_id: i32,
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<String>, String> {
    match state.get_stream_url(file_id).await {
        Some(url) => Ok(CommandResult::ok(url)),
        None => Ok(CommandResult::err("Streaming server not ready")),
    }
}

/// Open file in VLC player
#[tauri::command]
pub async fn open_in_vlc(
    file_id: i32,
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<()>, String> {
    let url = state.get_stream_url(file_id).await
        .ok_or_else(|| "Streaming server not ready".to_string())?;

    info!("Opening in VLC: {}", url);

    // Try to launch VLC
    #[cfg(target_os = "windows")]
    let result = StdCommand::new("cmd")
        .args(["/C", "start", "vlc", &url])
        .spawn();

    #[cfg(target_os = "macos")]
    let result = StdCommand::new("open")
        .args(["-a", "VLC", &url])
        .spawn();

    #[cfg(target_os = "linux")]
    let result = StdCommand::new("vlc")
        .arg(&url)
        .spawn();

    match result {
        Ok(_) => Ok(CommandResult::ok(())),
        Err(e) => Ok(CommandResult::err(format!("Failed to open VLC: {}. Make sure VLC is installed.", e))),
    }
}

/// Open file in mpv player  
#[tauri::command]
pub async fn open_in_mpv(
    file_id: i32,
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<()>, String> {
    let url = state.get_stream_url(file_id).await
        .ok_or_else(|| "Streaming server not ready".to_string())?;

    info!("Opening in mpv: {}", url);

    let result = StdCommand::new("mpv")
        .arg(&url)
        .spawn();

    match result {
        Ok(_) => Ok(CommandResult::ok(())),
        Err(e) => Ok(CommandResult::err(format!("Failed to open mpv: {}. Make sure mpv is installed.", e))),
    }
}

/// Get streaming server port
#[tauri::command]
pub async fn get_streaming_port(
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<u16>, String> {
    match *state.streaming_port.read().await {
        Some(port) => Ok(CommandResult::ok(port)),
        None => Ok(CommandResult::err("Streaming server not started")),
    }
}

/// Check if app is ready (authenticated and streaming server running)
#[tauri::command]
pub async fn is_ready(
    state: State<'_, Arc<AppState>>,
) -> Result<CommandResult<bool>, String> {
    let ready = state.is_ready().await;
    let auth = state.get_auth_state().await;
    Ok(CommandResult::ok(ready && auth.is_ready()))
}
