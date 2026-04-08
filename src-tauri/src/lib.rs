//! TeleDrive - Tauri Desktop App
//!
//! Rust Backend Integration
//! - Handles Telegram Auth & Listing via Tauri Commands
//! - Handles Streaming via Axum HTTP Server (localhost:8765)

#[cfg(target_os = "macos")]
#[macro_use]
extern crate objc;

use tauri::State;

mod imdb;
mod server;
mod telegram;

use telegram::{
    AuthState, MediaFile, MediaSource, SourcesConfig, TelegramClient, WatchProgressData,
};

// ============================================================================
// Tauri Commands - Bridge Frontend to Rust Client
// ============================================================================

#[tauri::command]
async fn check_auth_state(client: State<'_, TelegramClient>) -> Result<AuthState, String> {
    if client.is_authorized().await {
        Ok(AuthState {
            success: true,
            step: "ready".to_string(),
            error: None,
        })
    } else {
        Ok(AuthState {
            success: false,
            step: "initial".to_string(),
            error: None,
        })
    }
}

/// Wait until the Telegram client is initialized (with timeout)
#[tauri::command]
async fn wait_for_client_ready(client: State<'_, TelegramClient>) -> Result<bool, String> {
    // Wait up to 10 seconds for client to be ready
    for _ in 0..100 {
        if client.is_initialized().await {
            return Ok(true);
        }
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
    }
    Ok(false) // Timeout
}

#[tauri::command]
async fn send_phone(client: State<'_, TelegramClient>, phone: String) -> Result<AuthState, String> {
    client.send_code(phone).await
}

#[tauri::command]
async fn send_code(client: State<'_, TelegramClient>, code: String) -> Result<AuthState, String> {
    client.sign_in(code).await
}

#[tauri::command]
async fn send_password(
    client: State<'_, TelegramClient>,
    password: String,
) -> Result<AuthState, String> {
    client.check_password(password).await
}

#[tauri::command]
async fn get_user_me(client: State<'_, TelegramClient>) -> Result<serde_json::Value, String> {
    match client.get_me().await {
        Ok(username) => Ok(serde_json::json!({ "username": username })),
        Err(e) => Err(e),
    }
}

#[tauri::command]
async fn list_media(
    client: State<'_, TelegramClient>,
    offset_id: i32,
    limit: i32,
) -> Result<Vec<MediaFile>, String> {
    // Cast limit carefully
    let limit = if limit < 0 { 50 } else { limit as usize };
    client.list_media(limit, offset_id).await
}

#[tauri::command]
async fn search_media(
    client: State<'_, TelegramClient>,
    query: String,
    limit: i32,
) -> Result<Vec<MediaFile>, String> {
    let limit = if limit < 0 { 50 } else { limit as usize };
    client.search_media(query, limit).await
}

#[tauri::command]
async fn check_backend_health() -> Result<bool, String> {
    // Simple check if Axum is running
    let client = reqwest::Client::new();
    match client.get("http://127.0.0.1:8765/health").send().await {
        Ok(resp) => Ok(resp.status().is_success()),
        Err(_) => Ok(false),
    }
}

/// Get watch progress from Telegram Saved Messages
#[tauri::command]
async fn get_watch_progress(
    client: State<'_, TelegramClient>,
) -> Result<WatchProgressData, String> {
    client.get_watch_progress().await
}

/// Save watch progress to Telegram Saved Messages
#[tauri::command]
async fn save_watch_progress(
    client: State<'_, TelegramClient>,
    data: String,
) -> Result<bool, String> {
    client.save_watch_progress(data).await
}

/// Open URL in external player
#[tauri::command]
async fn open_in_player(player: String, url: String) -> Result<(), String> {
    use std::process::Command;
    let result = match player.as_str() {
        "vlc" => {
            #[cfg(target_os = "windows")]
            {
                Command::new("cmd")
                    .args(["/C", "start", "vlc", &url])
                    .spawn()
            }
            #[cfg(target_os = "macos")]
            {
                Command::new("open").args(["-a", "VLC", &url]).spawn()
            }
            #[cfg(target_os = "linux")]
            {
                Command::new("vlc").arg(&url).spawn()
            }
        }
        "mpv" => Command::new("mpv").arg(&url).spawn(),
        _ => return Err("Unknown player".to_string()),
    };

    match result {
        Ok(_) => Ok(()),
        Err(e) => Err(format!("Failed to open player: {}", e)),
    }
}

/// Get sources configuration
#[tauri::command]
async fn get_sources(client: State<'_, TelegramClient>) -> Result<SourcesConfig, String> {
    client.get_sources().await
}

/// Save sources configuration
#[tauri::command]
async fn save_sources(client: State<'_, TelegramClient>, data: String) -> Result<bool, String> {
    client.save_sources(data).await
}

/// List media from a specific source
#[tauri::command]
async fn list_media_from_source(
    client: State<'_, TelegramClient>,
    source_id: String,
    offset_id: i32,
    limit: i32,
) -> Result<Vec<MediaFile>, String> {
    let limit = if limit < 0 { 50 } else { limit as usize };
    client
        .list_media_from_source(source_id, limit, offset_id)
        .await
}

/// Search chats to add as source
#[tauri::command]
async fn search_chats(
    client: State<'_, TelegramClient>,
    query: String,
) -> Result<Vec<MediaSource>, String> {
    client.search_chats(query).await
}

/// Fetch movie/series details from IMDb by title query
#[tauri::command]
async fn get_movie_details(query: String) -> Result<Option<imdb::MovieDetails>, String> {
    imdb::get_movie_poster(&query)
        .await
        .map_err(|e| e.to_string())
}

/// Get all dialogs that potentially have media
#[tauri::command]
async fn get_dialogs_with_media(
    client: State<'_, TelegramClient>,
) -> Result<Vec<MediaSource>, String> {
    client.get_dialogs_with_media().await
}

// ============================================================================
// Main Entry Point
// ============================================================================

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Create the shared client
    let telegram_client = TelegramClient::new();
    let client_for_server = telegram_client.clone();
    let client_for_init = telegram_client.clone();

    println!("Starting Mirai Stream (Rust Backend)...");

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .manage(telegram_client) // Register state
        .setup(move |_app| {
            // Clone for async tasks
            let client_init = client_for_init.clone();
            let client_server = client_for_server.clone();

            // Initialize Telegram Client and start server in a single spawn
            // This ensures client is ready before server starts accepting requests
            tauri::async_runtime::spawn(async move {
                // 1. Initialize Telegram Client first
                if let Err(e) = client_init.init().await {
                    eprintln!("Failed to init Telegram client: {}", e);
                } else {
                    println!("Telegram client initialized successfully");
                }

                // 2. Start Axum Server after client is ready
                server::start_server(client_server).await;
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            check_auth_state,
            wait_for_client_ready,
            send_phone,
            send_code,
            send_password,
            get_user_me,
            list_media,
            search_media,
            check_backend_health,
            open_in_player,
            get_watch_progress,
            save_watch_progress,
            get_sources,
            save_sources,
            list_media_from_source,
            search_chats,
            get_dialogs_with_media,
            get_movie_details
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mirai Stream");
}
