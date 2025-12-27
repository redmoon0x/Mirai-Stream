use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router, Json,
};
use std::net::SocketAddr;
use std::sync::Arc;
use crate::telegram::TelegramClient; // Assuming mapped in lib.rs

// Shared state
#[derive(Clone)]
pub struct AppState {
    pub telegram_client: TelegramClient,
}

pub async fn start_server(client: TelegramClient) {
    let state = AppState { telegram_client: client };
    
    // Allow CORS for localhost
    let cors = tower_http::cors::CorsLayer::new()
        .allow_origin(tower_http::cors::Any)
        .allow_methods(tower_http::cors::Any)
        .allow_headers(tower_http::cors::Any);

    let app = Router::new()
        .route("/health", get(health_check))
        .route("/stream/:id", get(stream_video))
        .route("/thumb/:id", get(get_thumbnail))
        .layer(cors)
        .with_state(state);

    let addr = SocketAddr::from(([127, 0, 0, 1], 8765));
    println!("Rust Backend listening on {}", addr);
    
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    axum::serve(listener, app).await.unwrap();
}

async fn health_check() -> impl IntoResponse {
    Json(serde_json::json!({ "status": "ok", "agent": "rust-axum" }))
}

// Helper to parse Range header
fn parse_range(range_header: Option<&str>, file_size: i64) -> (i64, i64) {
    if let Some(range_str) = range_header {
        if let Some(stripped) = range_str.strip_prefix("bytes=") {
            let parts: Vec<&str> = stripped.split('-').collect();
            let start = parts.get(0).and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
            let end = parts.get(1).and_then(|s| s.parse::<i64>().ok()).unwrap_or(file_size - 1);
            // Clamp
            let start = start.max(0);
            let end = end.min(file_size - 1);
            return (start, end);
        }
    }
    (0, file_size - 1)
}

async fn stream_video(
    Path(id): Path<i32>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    // 1. Get file size first
    let file_size = state.telegram_client.get_file_size(id).await
        .map_err(|_| StatusCode::NOT_FOUND)?;

    // 2. Parse Range
    let range_header = headers.get(header::RANGE).and_then(|h| h.to_str().ok());
    let (start, end) = parse_range(range_header, file_size);
    let chunk_size = (end - start + 1) as i32;

    // 3. Fetch specific chunk from Telegram
    // Telegram API limit is usually around 1MB for atomic requests if not CDN.
    // Use 1MB chunks (1024*1024).
    // If the requested range is huge (entire file), providing it all at once might timeout or OOM.
    // However, players usually request decently sized chunks.
    // For now, we respect the request, but we might want to cap it.
    
    // SAFETY: If chunk_size is too big, grammers might fail.
    // Standard practice: If request is too big, just return the first 1MB and 206?
    // Players handle that.
    
    let safe_limit = 1024 * 1024; // 1MB limit per request to Telegram
    let actual_limit = chunk_size.min(safe_limit);
    let actual_end = start + (actual_limit as i64) - 1;

    let data = state.telegram_client.stream_file_chunk(id, start, actual_limit).await
        .map_err(|e| {
            eprintln!("Stream error: {}", e);
            StatusCode::INTERNAL_SERVER_ERROR
        })?;

    // 4. Return Partial Content
    let content_range = format!("bytes {}-{}/{}", start, actual_end, file_size);
    let body = axum::body::Body::from(data);

    Ok(Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_TYPE, "video/mp4") // TODO: Detect mime??
        .header(header::CONTENT_RANGE, content_range)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, actual_limit)
        .body(body)
        .unwrap())
}

/// Get thumbnail for a video
async fn get_thumbnail(
    Path(id): Path<i32>,
    State(state): State<AppState>,
) -> Result<Response, StatusCode> {
    let thumb_data = state.telegram_client.get_thumbnail(id).await
        .map_err(|e| {
            eprintln!("Thumbnail error for {}: {}", id, e);
            StatusCode::NOT_FOUND
        })?;

    let body = axum::body::Body::from(thumb_data);

    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "image/jpeg")
        .header(header::CACHE_CONTROL, "public, max-age=86400") // Cache for 24 hours
        .body(body)
        .unwrap())
}
