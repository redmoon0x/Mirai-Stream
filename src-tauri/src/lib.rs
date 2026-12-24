//! TeleDrive - Tauri Desktop App
//!
//! Rust Backend Integration
//! - Handles Telegram Auth & Listing via Tauri Commands
//! - Handles Streaming via Axum HTTP Server (localhost:8765)

use rand::RngCore;
use tauri::{Manager, State};

mod error;
mod imdb;
mod progress;
mod server;
mod telegram;

use error::AppError;
use telegram::{
    AuthState, MediaFile, MediaSource, OfflineFile, QrAuthState, SourcesConfig,
    TelegramClient,
};

#[derive(Clone)]
struct BackendAuth {
    token: String,
}

fn generate_backend_token() -> String {
    let mut bytes = [0_u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

// ============================================================================
// Tauri Commands - Bridge Frontend to Rust Client
// ============================================================================

#[tauri::command]
async fn check_auth_state(client: State<'_, TelegramClient>) -> Result<AuthState, AppError> {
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
async fn wait_for_client_ready(client: State<'_, TelegramClient>) -> Result<bool, AppError> {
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
async fn send_phone(client: State<'_, TelegramClient>, phone: String) -> Result<AuthState, AppError> {
    client.send_code(phone).await
}

#[tauri::command]
async fn download_offline(
    app: tauri::AppHandle,
    client: State<'_, TelegramClient>,
    message_id: i32,
    source_id: Option<String>,
    file_name: String,
) -> Result<OfflineFile, AppError> {
    use tauri::Emitter;

    // Relay byte counts to the UI while the download runs.
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(i64, i64)>();
    let app_for_progress = app.clone();
    let forwarder = tauri::async_runtime::spawn(async move {
        while let Some((downloaded, total)) = rx.recv().await {
            let _ = app_for_progress.emit(
                "download-progress",
                serde_json::json!({
                    "messageId": message_id,
                    "downloaded": downloaded,
                    "total": total,
                }),
            );
        }
    });

    let result = client
        .download_offline(message_id, source_id, file_name, Some(tx))
        .await;

    // Dropping the last sender ends the forwarder; wait so no progress event
    // can arrive after the command has reported completion.
    let _ = forwarder.await;
    result
}

#[tauri::command]
async fn list_offline_files(client: State<'_, TelegramClient>) -> Result<Vec<OfflineFile>, AppError> {
    client.list_offline_files().await
}

#[tauri::command]
async fn start_qr_login(client: State<'_, TelegramClient>) -> Result<QrAuthState, AppError> {
    client.start_qr_login().await
}

#[tauri::command]
async fn send_code(client: State<'_, TelegramClient>, code: String) -> Result<AuthState, AppError> {
    client.sign_in(code).await
}

#[tauri::command]
async fn send_password(
    client: State<'_, TelegramClient>,
    password: String,
) -> Result<AuthState, AppError> {
    client.check_password(password).await
}

#[tauri::command]
async fn get_user_me(client: State<'_, TelegramClient>) -> Result<serde_json::Value, AppError> {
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
) -> Result<Vec<MediaFile>, AppError> {
    // Cast limit carefully
    let limit = if limit < 0 { 50 } else { limit as usize };
    client.list_media(limit, offset_id).await
}

#[tauri::command]
async fn search_media(
    client: State<'_, TelegramClient>,
    query: String,
    source_id: Option<String>,
    limit: i32,
) -> Result<Vec<MediaFile>, AppError> {
    let limit = if limit < 0 { 50 } else { limit as usize };
    client.search_media(query, source_id, limit).await
}

#[tauri::command]
async fn get_backend_token(auth: State<'_, BackendAuth>) -> Result<String, AppError> {
    Ok(auth.token.clone())
}

#[tauri::command]
async fn logout(client: State<'_, TelegramClient>) -> Result<(), AppError> {
    client.logout().await
}

/// Open URL in external player, optionally starting at a saved position.
#[tauri::command]
async fn open_in_player(
    player: String,
    url: String,
    start_seconds: Option<i64>,
) -> Result<(), AppError> {
    validate_stream_url(&url)?;

    let result = match player.as_str() {
        "vlc" => launch_player(
            &[
                #[cfg(target_os = "macos")]
                "open",
                #[cfg(target_os = "windows")]
                "vlc",
                #[cfg(target_os = "windows")]
                r"C:\Program Files\VideoLAN\VLC\vlc.exe",
                #[cfg(target_os = "windows")]
                r"C:\Program Files (x86)\VideoLAN\VLC\vlc.exe",
                #[cfg(target_os = "linux")]
                "vlc",
            ],
            "vlc",
            &url,
            start_seconds,
        ),
        "mpv" => launch_player(
            &[
                #[cfg(target_os = "windows")]
                "mpv",
                #[cfg(target_os = "linux")]
                "mpv",
                #[cfg(target_os = "macos")]
                "mpv",
            ],
            "mpv",
            &url,
            start_seconds,
        ),
        _ => return Err(AppError::InvalidInput("Unknown player".to_string())),
    };

    match result {
        Ok(_) => Ok(()),
        Err(e) => Err(AppError::Io(format!("Failed to open player: {}", e))),
    }
}

fn validate_stream_url(url: &str) -> Result<(), AppError> {
    const PREFIX: &str = "http://127.0.0.1:8765/stream/";

    if !url.starts_with(PREFIX) || url.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0')) {
        return Err(AppError::InvalidInput(
            "Only local Mirai Stream URLs can be opened".to_string(),
        ));
    }

    let id = url[PREFIX.len()..]
        .split(['?', '#'])
        .next()
        .ok_or(AppError::InvalidInput("Invalid stream URL".to_string()))?;

    id.parse::<i32>()
        .map(|_| ())
        .map_err(|_| AppError::InvalidInput("Invalid stream URL".to_string()))
}

fn launch_player(
    candidates: &[&str],
    player: &str,
    url: &str,
    start_seconds: Option<i64>,
) -> std::io::Result<std::process::Child> {
    use std::process::Command;

    #[cfg(target_os = "macos")]
    let _ = start_seconds;

    let mut last_error = None;

    for candidate in candidates {
        let mut command = Command::new(candidate);

        #[cfg(target_os = "macos")]
        if player == "vlc" && *candidate == "open" {
            command.args(["-a", "VLC", url]);
        } else {
            command.arg(url);
        }

        #[cfg(not(target_os = "macos"))]
        {
            if player == "vlc" {
                command.args([
                    "--network-caching=5000",
                    "--http-reconnect",
                    "--no-video-title-show",
                ]);
                if let Some(secs) = start_seconds {
                    command.arg(format!("--start-time={}", secs));
                }
            } else if player == "mpv" {
                if let Some(secs) = start_seconds {
                    command.arg(format!("--start={}", secs));
                }
            }
            command.arg(url);
        }

        // VLC writes decoder diagnostics to its parent's console. They are
        // useful in VLC's own log viewer but make `tauri dev` look frozen and
        // can eventually block on a full inherited pipe.
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());

        match command.spawn() {
            Ok(child) => return Ok(child),
            Err(e) => last_error = Some(e),
        }
    }

    Err(last_error.unwrap_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "No player candidates configured",
        )
    }))
}

/// Get sources configuration
#[tauri::command]
async fn get_sources(client: State<'_, TelegramClient>) -> Result<SourcesConfig, AppError> {
    client.get_sources().await
}

/// Save sources configuration
#[tauri::command]
async fn save_sources(client: State<'_, TelegramClient>, data: String) -> Result<bool, AppError> {
    client.save_sources(data).await
}

/// List media from a specific source
#[tauri::command]
async fn list_media_from_source(
    client: State<'_, TelegramClient>,
    source_id: String,
    offset_id: i32,
    limit: i32,
) -> Result<Vec<MediaFile>, AppError> {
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
) -> Result<Vec<MediaSource>, AppError> {
    client.search_chats(query).await
}

/// Get all dialogs that potentially have media
#[tauri::command]
async fn get_dialogs_with_media(
    client: State<'_, TelegramClient>,
) -> Result<Vec<MediaSource>, AppError> {
    client.get_dialogs_with_media().await
}

/// Search the whole Telegram account in one request.
#[tauri::command]
async fn search_all_media(
    client: State<'_, TelegramClient>,
    query: String,
    limit: i32,
) -> Result<Vec<MediaFile>, AppError> {
    let limit = if limit <= 0 { 100 } else { limit as usize };
    client.search_all_media(query, limit).await
}

/// Resume entry with the position pre-computed in seconds, so the UI does not
/// have to redo the byte-to-time maths.
#[derive(serde::Serialize)]
struct ResumeView {
    #[serde(flatten)]
    entry: progress::ResumeEntry,
    position_secs: Option<i64>,
}

impl From<progress::ResumeEntry> for ResumeView {
    fn from(entry: progress::ResumeEntry) -> Self {
        let position_secs = entry.position_secs();
        Self {
            entry,
            position_secs,
        }
    }
}

/// Saved playback position for one file, if there is one worth resuming.
#[tauri::command]
async fn get_resume_position(
    resume: State<'_, progress::ResumeStore>,
    message_id: i32,
    source_id: Option<String>,
) -> Result<Option<ResumeView>, AppError> {
    let source = source_id.unwrap_or_else(|| "me".to_string());
    Ok(resume.get(&source, message_id).await.map(ResumeView::from))
}

/// Every saved position, most recently watched first.
#[tauri::command]
async fn list_resume(
    resume: State<'_, progress::ResumeStore>,
) -> Result<Vec<ResumeView>, AppError> {
    Ok(resume.list().await.into_iter().map(ResumeView::from).collect())
}

#[tauri::command]
async fn clear_resume(
    resume: State<'_, progress::ResumeStore>,
    message_id: i32,
    source_id: Option<String>,
) -> Result<(), AppError> {
    let source = source_id.unwrap_or_else(|| "me".to_string());
    resume.clear(&source, message_id).await;
    Ok(())
}

#[tauri::command]
async fn cancel_download(
    client: State<'_, TelegramClient>,
    message_id: i32,
    source_id: Option<String>,
) -> Result<bool, AppError> {
    Ok(client.cancel_download(message_id, source_id).await)
}

#[tauri::command]
async fn list_active_downloads(
    client: State<'_, TelegramClient>,
) -> Result<Vec<telegram::ActiveDownload>, AppError> {
    Ok(client.list_active_downloads().await)
}

/// Relay new media posted to any chat straight to the UI as a `new-media` event.
async fn watch_for_new_media(client: TelegramClient, app: tauri::AppHandle) {
    use tauri::Emitter;

    loop {
        match client.next_new_media().await {
            Ok((source_id, file)) => {
                let _ = app.emit(
                    "new-media",
                    serde_json::json!({ "sourceId": source_id, "file": file }),
                );
            }
            Err(e) => {
                // The update stream is gone (logout, or a dropped connection).
                // ponytail: fixed 5s retry; grammers already reconnects underneath,
                // so this only paces the loop after a hard failure.
                eprintln!("Update stream error: {}", e);
                tokio::time::sleep(tokio::time::Duration::from_secs(5)).await;
            }
        }
    }
}

// ============================================================================
// Main Entry Point
// ============================================================================

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let backend_auth = BackendAuth {
        token: generate_backend_token(),
    };
    let server_token = backend_auth.token.clone();

    println!("Starting Mirai Stream (Rust Backend)...");

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(backend_auth)
        .setup(move |app| {
            // The session file holds the account's auth key, and offline
            // downloads live beside it. `current_dir()` is not stable for an
            // installed app (it can be the install directory or System32), so
            // anchor both to Tauri's per-user data directory instead.
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("mirai-stream"));

            let resume = progress::ResumeStore::load(&data_dir);
            let telegram_client = TelegramClient::new(data_dir);
            app.manage(telegram_client.clone());
            app.manage(resume.clone());

            // Clone for async tasks
            let client_init = telegram_client.clone();
            let client_server = telegram_client.clone();
            let client_updates = telegram_client.clone();
            let client_session = telegram_client.clone();
            let resume_for_server = resume.clone();
            let app_handle = app.handle().clone();

            tauri::async_runtime::spawn(async move {
                // 1. Initialize the Telegram client, retrying with backoff. The
                // app can launch before the network is up (or before a VPN has
                // connected); a single failure used to leave it dead until the
                // user restarted it.
                let mut attempt: u64 = 0;
                loop {
                    match client_init.init().await {
                        Ok(()) => break,
                        Err(e) => {
                            attempt += 1;
                            eprintln!(
                                "Failed to init Telegram client (attempt {}): {}",
                                attempt, e
                            );
                            let delay =
                                std::time::Duration::from_secs((5 * attempt).min(30));
                            tokio::time::sleep(delay).await;
                        }
                    }
                }
                println!("Telegram client initialized successfully");

                // 2. Forward Telegram's own push updates to the UI, so the
                // library refreshes when a file is posted instead of the UI
                // re-listing every source on a timer.
                tauri::async_runtime::spawn(watch_for_new_media(
                    client_updates,
                    app_handle,
                ));

                // 3. Persist the session periodically. Grammers only syncs
                // state in memory; without saving, update state and any
                // data-centre migration are lost on exit.
                tauri::async_runtime::spawn(async move {
                    let mut ticker =
                        tokio::time::interval(tokio::time::Duration::from_secs(60));
                    ticker.tick().await; // the first tick fires immediately
                    loop {
                        ticker.tick().await;
                        if let Err(e) = client_session.save_session().await {
                            eprintln!("Failed to save Telegram session: {}", e);
                        }
                    }
                });

                // 4. Start Axum Server after client is ready
                if let Err(e) =
                    server::start_server(client_server, server_token, resume_for_server).await
                {
                    eprintln!("Local streaming server failed to start: {}", e);
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            check_auth_state,
            wait_for_client_ready,
            send_phone,
            download_offline,
            list_offline_files,
            start_qr_login,
            send_code,
            send_password,
            get_user_me,
            list_media,
            search_media,
            search_all_media,
            get_resume_position,
            list_resume,
            clear_resume,
            cancel_download,
            list_active_downloads,
            get_backend_token,
            logout,
            open_in_player,
            get_sources,
            save_sources,
            list_media_from_source,
            search_chats,
            get_dialogs_with_media,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mirai Stream");
}
