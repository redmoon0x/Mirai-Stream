//! TeleDrive - Tauri Desktop App
//!
//! Rust Backend Integration
//! - Handles Telegram Auth & Listing via Tauri Commands
//! - Handles Streaming via Axum HTTP Server (localhost, OS-assigned port)

use rand::RngCore;
use tauri::{Manager, State};
use tracing::{error, info, warn};

mod error;
mod imdb;
mod logging;
mod player;
mod progress;
mod server;
mod telegram;

use error::AppError;
use telegram::{
    AuthState, MediaFile, MediaSource, OfflineFile, QrAuthState, SourcesConfig,
    TelegramClient,
};

#[derive(Clone)]
struct BackendInfo {
    token: String,
    port_rx: tokio::sync::watch::Receiver<Option<u16>>,
}

#[derive(serde::Serialize)]
struct BackendInfoResponse {
    port: u16,
    token: String,
}

impl BackendInfo {
    fn current_port(&self) -> Option<u16> {
        *self.port_rx.borrow()
    }

    async fn wait_for_port(&self, timeout: std::time::Duration) -> Result<u16, String> {
        let mut rx = self.port_rx.clone();
        if let Some(port) = *rx.borrow() {
            return Ok(port);
        }
        tokio::time::timeout(timeout, async move {
            loop {
                if let Some(port) = *rx.borrow() {
                    return Ok(port);
                }
                rx.changed()
                    .await
                    .map_err(|_| "Local streaming server stopped before binding".to_string())?;
            }
        })
        .await
        .map_err(|_| "Timed out waiting for local streaming server port".to_string())?
    }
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
async fn start_qr_login(
    client: State<'_, TelegramClient>,
    switch_from_phone: Option<bool>,
) -> Result<QrAuthState, AppError> {
    client
        .start_qr_login(switch_from_phone.unwrap_or(false))
        .await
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
    let user = client.get_cached_user().await?;
    Ok(serde_json::json!({
        "first_name": user.first_name(),
        "last_name": user.last_name(),
        "username": user.username(),
    }))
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
async fn get_backend_info(info: State<'_, BackendInfo>) -> Result<BackendInfoResponse, AppError> {
    let port = info
        .wait_for_port(std::time::Duration::from_secs(15))
        .await
        .map_err(AppError::Network)?;
    Ok(BackendInfoResponse {
        port,
        token: info.token.clone(),
    })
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
    message_id: i32,
    source_id: Option<String>,
    backend: State<'_, BackendInfo>,
    resume: State<'_, progress::ResumeStore>,
) -> Result<(), AppError> {
    if !matches!(player.as_str(), "vlc" | "mpv") {
        return Err(AppError::InvalidInput("Unknown player".to_string()));
    }
    let port = backend
        .current_port()
        .ok_or(AppError::NotInitialized)?;
    validate_stream_url(&url, port)?;

    let source = source_id.unwrap_or_else(|| "me".to_string());
    player::launch_and_track(
        &player,
        &url,
        start_seconds,
        source,
        message_id,
        resume.inner().clone(),
    )
    .map_err(AppError::Io)
}

fn validate_stream_url(url: &str, port: u16) -> Result<(), AppError> {
    let prefix = format!("http://127.0.0.1:{port}/stream/");

    if !url.starts_with(&prefix) || url.bytes().any(|b| matches!(b, b'\r' | b'\n' | b'\0')) {
        return Err(AppError::InvalidInput(
            "Only local Mirai Stream URLs can be opened".to_string(),
        ));
    }

    let id = url[prefix.len()..]
        .split(['?', '#'])
        .next()
        .ok_or(AppError::InvalidInput("Invalid stream URL".to_string()))?;

    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(AppError::InvalidInput("Invalid stream URL".to_string()));
    }

    id.parse::<i32>()
        .map(|_| ())
        .map_err(|_| AppError::InvalidInput("Invalid stream URL".to_string()))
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

/// Resume entry with the effective position in seconds, so the UI does not
/// have to redo the byte-to-time maths.
#[derive(serde::Serialize)]
struct ResumeView {
    message_id: i32,
    source_id: String,
    position_bytes: i64,
    file_size: i64,
    duration: Option<i32>,
    source: progress::ResumeSource,
    updated_at: i64,
    position_secs: Option<i64>,
}

impl From<progress::ResumeEntry> for ResumeView {
    fn from(entry: progress::ResumeEntry) -> Self {
        let position_secs = entry.position_secs();
        Self {
            message_id: entry.message_id,
            source_id: entry.source_id,
            position_bytes: entry.position_bytes,
            file_size: entry.file_size,
            duration: entry.duration,
            source: entry.source,
            updated_at: entry.updated_at,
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

const REPO_URL: &str = "https://github.com/redmoon0x/Mirai-Stream";
const DEMO_URL: &str = "https://redmoon0x.github.io/Mirai-Stream/demo/";

fn repo_link_url(kind: &str) -> Result<String, AppError> {
    match kind {
        "star" | "repo" => Ok(REPO_URL.to_string()),
        "releases" => Ok(format!("{REPO_URL}/releases/latest")),
        "issues" => Ok(format!("{REPO_URL}/issues/new/choose")),
        "demo" => Ok(DEMO_URL.to_string()),
        _ => Err(AppError::InvalidInput("Unknown link".to_string())),
    }
}

#[tauri::command]
fn open_repo_link(app: tauri::AppHandle, kind: String) -> Result<(), AppError> {
    use tauri_plugin_opener::OpenerExt;
    let url = repo_link_url(&kind)?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| AppError::Io(e.to_string()))
}

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Relay new media posted to any chat straight to the UI as a `new-media` event.
///
/// The connection actor keeps one update stream per Telegram connection and
/// publishes to a stable broadcast channel, so long-lived listeners survive
/// logout/login and connection swaps.
async fn watch_for_new_media(client: TelegramClient, app: tauri::AppHandle) {
    use tauri::Emitter;

    let mut events = client.subscribe_new_media();

    loop {
        match events.recv().await {
            Ok((source_id, file)) => {
                let _ = app.emit(
                    "new-media",
                    serde_json::json!({ "sourceId": source_id, "file": file }),
                );
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                warn!("Dropped {} Telegram update events", skipped);
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
        }
    }
}

// ============================================================================
// Main Entry Point
// ============================================================================

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let (port_tx, port_rx) = tokio::sync::watch::channel(None);
    let backend_info = BackendInfo {
        token: generate_backend_token(),
        port_rx,
    };
    let server_token = backend_info.token.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(backend_info)
        .setup(move |app| {
            // The session file holds the account's auth key, and offline
            // downloads live beside it. `current_dir()` is not stable for an
            // installed app (it can be the install directory or System32), so
            // anchor both to Tauri's per-user data directory instead.
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("mirai-stream"));

            let log_dir = app
                .path()
                .app_log_dir()
                .unwrap_or_else(|_| data_dir.join("logs"));
            logging::init(&log_dir);
            info!("Starting Mirai Stream (Rust Backend)...");

            let resume = progress::ResumeStore::load(&data_dir);
            let telegram_client = TelegramClient::new(data_dir);
            app.manage(telegram_client.clone());
            app.manage(resume.clone());

            // Clone for async tasks
            let client_init = telegram_client.clone();
            let client_server = telegram_client.clone();
            let client_updates = telegram_client.clone();
            let resume_for_server = resume.clone();
            let app_handle = app.handle().clone();

            // Bind the streaming server immediately, independent of Telegram
            // init: the UI needs its port and token to start at all, and init
            // can retry for a long time while offline. Handlers that reach an
            // uninitialized client just fail the request.
            tauri::async_runtime::spawn(async move {
                if let Err(e) = server::start_server(
                    client_server,
                    server_token,
                    resume_for_server,
                    port_tx,
                )
                .await
                {
                    error!("Local streaming server failed to start: {}", e);
                }
            });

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
                            warn!(
                                "Failed to init Telegram client (attempt {}): {}",
                                attempt, e
                            );
                            let delay =
                                std::time::Duration::from_secs((5 * attempt).min(30));
                            tokio::time::sleep(delay).await;
                        }
                    }
                }
                info!("Telegram client initialized successfully");

                // 2. Forward Telegram's own push updates to the UI, so the
                // library refreshes when a file is posted instead of the UI
                // re-listing every source on a timer.
                tauri::async_runtime::spawn(watch_for_new_media(
                    client_updates,
                    app_handle,
                ));

                // The SQLite session persists auth keys, peers and update state
                // continuously, so there is no periodic save loop any more.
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
            get_backend_info,
            logout,
            open_in_player,
            get_sources,
            save_sources,
            list_media_from_source,
            search_chats,
            get_dialogs_with_media,
            open_repo_link,
            get_app_version,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mirai Stream");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_stream_url_accepts_matching_port_and_numeric_id() {
        assert!(validate_stream_url("http://127.0.0.1:41234/stream/12345", 41234).is_ok());
        assert!(
            validate_stream_url("http://127.0.0.1:41234/stream/123?token=abc&source=me", 41234)
                .is_ok()
        );
    }

    #[test]
    fn repo_links_are_allowlisted() {
        assert_eq!(repo_link_url("star").unwrap(), REPO_URL);
        assert_eq!(
            repo_link_url("releases").unwrap(),
            format!("{REPO_URL}/releases/latest")
        );
        assert_eq!(
            repo_link_url("issues").unwrap(),
            format!("{REPO_URL}/issues/new/choose")
        );
        assert_eq!(repo_link_url("demo").unwrap(), DEMO_URL);
        assert!(repo_link_url("https://evil.example").is_err());
    }

    #[test]
    fn validate_stream_url_rejects_wrong_port_non_numeric_and_controls() {
        assert!(validate_stream_url("http://127.0.0.1:8765/stream/123", 41234).is_err());
        assert!(validate_stream_url("http://127.0.0.1:41234/stream/-123", 41234).is_err());
        assert!(validate_stream_url("http://127.0.0.1:41234/stream/+123", 41234).is_err());
        assert!(validate_stream_url("http://127.0.0.1:41234/stream/abc", 41234).is_err());
        assert!(validate_stream_url("http://127.0.0.1:41234/stream/123\r\n", 41234).is_err());
        assert!(validate_stream_url("http://127.0.0.1:41234/stream/123\0", 41234).is_err());
    }
}
