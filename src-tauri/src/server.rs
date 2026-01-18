use crate::telegram::TelegramClient;
use async_stream::stream;
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};

use std::net::SocketAddr;
use tracing::info;

// Shared state
#[derive(Clone)]
pub struct AppState {
    pub telegram_client: TelegramClient,
}

pub async fn start_server(client: TelegramClient) {
    let state = AppState {
        telegram_client: client,
    };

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
        // Enable gzip compression for non-streaming responses
        .layer(tower_http::compression::CompressionLayer::new())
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
            let start = parts
                .get(0)
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0);
            let end = parts
                .get(1)
                .and_then(|s| {
                    if s.is_empty() {
                        None
                    } else {
                        s.parse::<i64>().ok()
                    }
                })
                .unwrap_or(file_size - 1);
            // Clamp
            let start = start.max(0);
            let end = end.min(file_size - 1);
            return (start, end);
        }
    }
    (0, file_size - 1)
}

/// Query parameters for streaming
#[derive(serde::Deserialize, Default)]
pub struct StreamQuery {
    /// Quality hint (unused in true streaming, kept for API compatibility)
    #[serde(default)]
    #[allow(dead_code)]
    quality: Option<String>,

    /// Source ID (chat ID or "me")
    #[serde(default)]
    source: Option<String>,
}

/// TRUE STREAMING: Continuously stream video from Telegram to client
///
/// This implementation:
/// 1. Keeps the HTTP connection open for the full requested range
/// 2. Fetches chunks from Telegram and immediately yields them to the client
/// 3. Uses zero local storage - data flows through memory and is discarded
/// 4. Supports HTTP Range requests for seeking
async fn stream_video(
    Path(id): Path<i32>,
    Query(query): Query<StreamQuery>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    // 1. Get file size first
    let file_size = state
        .telegram_client
        .get_file_size(id, query.source.clone())
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;

    // 2. Parse Range header
    let range_header = headers.get(header::RANGE).and_then(|h| h.to_str().ok());
    let (start, end) = parse_range(range_header, file_size);
    let content_length = end - start + 1;

    info!(
        "Stream request: id={}, range={}-{}/{}, size={}",
        id, start, end, file_size, content_length
    );

    // 3. Clone what we need for the async stream
    let telegram_client = state.telegram_client.clone();

    // Telegram chunk size (must be divisible by 4096)
    const CHUNK_SIZE: i64 = 524288; // 512KB chunks

    // 4. Create async stream that continuously yields chunks
    let byte_stream = stream! {
        let mut current_offset = start;
        let target_end = end + 1; // exclusive end

        while current_offset < target_end {
            let remaining = target_end - current_offset;
            let chunk_limit = remaining.min(CHUNK_SIZE) as i32;

            // Fetch chunk from Telegram
            match telegram_client
                .stream_file_chunk(id, query.source.clone(), current_offset, chunk_limit)
                .await
            {
                Ok(data) => {
                    let bytes_received = data.len() as i64;
                    if bytes_received == 0 {
                        // End of file reached
                        break;
                    }

                    current_offset += bytes_received;
                    yield Ok::<_, std::io::Error>(data);
                }
                Err(e) => {
                    eprintln!("Stream chunk error at offset {}: {}", current_offset, e);
                    // Yield error to terminate stream gracefully
                    yield Err(std::io::Error::new(std::io::ErrorKind::Other, e));
                    break;
                }
            }
        }

        info!("Stream complete for id={}, final offset={}", id, current_offset);
    };

    // 5. Convert stream to axum Body
    let body = Body::from_stream(byte_stream);

    // 6. Determine if this is a partial content response
    let is_range_request = range_header.is_some();
    let status = if is_range_request {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };

    // 7. Build response with proper headers
    let content_range = format!("bytes {}-{}/{}", start, end, file_size);

    let mut response = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "video/mp4")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, content_length);

    // Only add Content-Range for partial content
    if is_range_request {
        response = response.header(header::CONTENT_RANGE, content_range);
    }

    Ok(response.body(body).unwrap())
}

/// Get thumbnail for a video
async fn get_thumbnail(
    Path(id): Path<i32>,
    Query(query): Query<StreamQuery>,
    State(state): State<AppState>,
) -> Result<Response, StatusCode> {
    let thumb_data = state
        .telegram_client
        .get_thumbnail(id, query.source)
        .await
        .map_err(|e| {
            eprintln!("Thumbnail error for {}: {}", id, e);
            StatusCode::NOT_FOUND
        })?;

    let body = Body::from(thumb_data);

    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "image/jpeg")
        .header(header::CACHE_CONTROL, "public, max-age=86400") // Cache for 24 hours
        .body(body)
        .unwrap())
}
