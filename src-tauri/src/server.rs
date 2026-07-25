use crate::imdb;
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
use tower_http::cors::{AllowOrigin, CorsLayer};
use tracing::info;

// Shared state
#[derive(Clone)]
pub struct AppState {
    pub telegram_client: TelegramClient,
    pub auth_token: String,
}

pub async fn start_server(client: TelegramClient, auth_token: String) {
    let state = AppState {
        telegram_client: client,
        auth_token,
    };

    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _| {
            origin
                .to_str()
                .map(|origin| {
                    matches!(
                        origin,
                        "tauri://localhost"
                            | "http://tauri.localhost"
                            | "https://tauri.localhost"
                            | "http://localhost"
                            | "http://127.0.0.1"
                    )
                })
                .unwrap_or(false)
        }))
        .allow_methods(tower_http::cors::Any)
        .allow_headers(tower_http::cors::Any);

    // Routes that benefit from gzip compression (non-streaming)
    let compressed_routes = Router::new()
        .route("/health", get(health_check))
        .route("/thumb/:id", get(get_thumbnail))
        .route("/movie/:query", get(get_movie_details))
        .layer(tower_http::compression::CompressionLayer::new());

    let app = Router::new()
        .route("/stream/:id", get(stream_video))
        .route("/download/:id", get(download_video))
        .merge(compressed_routes)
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
fn parse_range(range_header: Option<&str>, file_size: i64) -> Result<(i64, i64), StatusCode> {
    if file_size <= 0 {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }

    let Some(range_str) = range_header else {
        return Ok((0, file_size - 1));
    };

    let Some(stripped) = range_str.strip_prefix("bytes=") else {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    };

    if stripped.contains(',') {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }

    let Some((start_raw, end_raw)) = stripped.split_once('-') else {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    };

    let (start, end) = if start_raw.is_empty() {
        let suffix_len = end_raw
            .parse::<i64>()
            .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;

        if suffix_len <= 0 {
            return Err(StatusCode::RANGE_NOT_SATISFIABLE);
        }

        ((file_size - suffix_len).max(0), file_size - 1)
    } else {
        let start = start_raw
            .parse::<i64>()
            .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;
        let end = if end_raw.is_empty() {
            file_size - 1
        } else {
            end_raw
                .parse::<i64>()
                .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?
        };

        (start, end.min(file_size - 1))
    };

    if start < 0 || start >= file_size || end < start {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }

    Ok((start, end))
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

    /// Per-launch backend token
    #[serde(default)]
    token: Option<String>,

    /// Filename hint for download (Content-Disposition header)
    #[serde(default)]
    filename: Option<String>,
}

#[derive(serde::Deserialize, Default)]
pub struct TokenQuery {
    #[serde(default)]
    token: Option<String>,
}

/// Sanitize a filename for use in Content-Disposition header
fn safe_filename(value: &str) -> String {
    value
        .replace('"', "")
        .replace('\n', "")
        .replace('\r', "")
        .replace('\\', "")
}

fn require_token(provided: Option<&str>, expected: &str) -> Result<(), StatusCode> {
    match provided {
        Some(token) if token == expected => Ok(()),
        _ => Err(StatusCode::UNAUTHORIZED),
    }
}

fn content_type_for_media<'a>(mime_type: &'a str, filename: Option<&str>) -> &'a str {
    match mime_type {
        "video/mp4" => "video/mp4",
        "video/webm" => "video/webm",
        "video/x-matroska" | "video/x-mkv" => "video/x-matroska",
        "audio/mpeg" => "audio/mpeg",
        "audio/mp4" => "audio/mp4",
        "audio/ogg" => "audio/ogg",
        "audio/webm" => "audio/webm",
        _ if mime_type.starts_with("video/") || mime_type.starts_with("audio/") => mime_type,
        _ => match filename
            .and_then(|name| name.rsplit('.').next())
            .map(|ext| ext.to_ascii_lowercase())
            .as_deref()
        {
            Some("mp4") | Some("m4v") => "video/mp4",
            Some("webm") => "video/webm",
            Some("mkv") => "video/x-matroska",
            Some("mov") => "video/quicktime",
            Some("m3u8") => "application/vnd.apple.mpegurl",
            Some("mp3") => "audio/mpeg",
            Some("m4a") | Some("aac") => "audio/mp4",
            Some("ogg") | Some("oga") => "audio/ogg",
            _ => "application/octet-stream",
        },
    }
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
    require_token(query.token.as_deref(), &state.auth_token)?;

    // 1. Get file info first
    let (file_size, mime_type) = state
        .telegram_client
        .get_file_info(id, query.source.clone())
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;

    // 2. Parse Range header
    let range_header = headers.get(header::RANGE).and_then(|h| h.to_str().ok());
    let (start, end) = parse_range(range_header, file_size)?;
    let content_length = end - start + 1;

    info!(
        "Stream request: id={}, range={}-{}/{}, size={}",
        id, start, end, file_size, content_length
    );

    // 3. Clone what we need for the async stream
    let telegram_client = state.telegram_client.clone();

    // Telegram chunk size - 512KB max allowed by grammers library
    const CHUNK_SIZE: i64 = 524288; // 512KB chunks
    const PREFETCH_BUFFER: usize = 8; // Prefetch 8 chunks ahead (4MB buffer)

    // 4. Create a channel for prefetched chunks
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Result<Vec<u8>, String>>(PREFETCH_BUFFER);

    // 5. Spawn a background task to prefetch chunks
    let prefetch_client = telegram_client.clone();
    let prefetch_source = query.source.clone();
    let prefetch_start = start;
    let prefetch_end = end + 1;

    tokio::spawn(async move {
        let mut current_offset = prefetch_start;
        let mut consecutive_failures: u32 = 0;
        const MAX_FAILURES: u32 = 5;

        while current_offset < prefetch_end {
            let remaining = prefetch_end - current_offset;
            // Finish an unaligned Telegram block first. All subsequent reads
            // then start on a 512 KiB boundary and need exactly one MTProto
            // request instead of downloading and discarding overlapping data.
            let offset_in_chunk = current_offset % CHUNK_SIZE;
            let bytes_to_boundary = if offset_in_chunk == 0 {
                CHUNK_SIZE
            } else {
                CHUNK_SIZE - offset_in_chunk
            };
            let chunk_limit = remaining.min(bytes_to_boundary).min(CHUNK_SIZE) as i32;

            match prefetch_client
                .stream_file_chunk(id, prefetch_source.clone(), current_offset, chunk_limit)
                .await
            {
                Ok(data) => {
                    let bytes_len = data.len() as i64;
                    if bytes_len == 0 {
                        break;
                    }
                    consecutive_failures = 0;
                    current_offset += bytes_len;

                    // Send to buffer - if receiver is dropped, stop prefetching
                    if tx.send(Ok(data)).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    consecutive_failures += 1;
                    if consecutive_failures >= MAX_FAILURES {
                        let _ = tx.send(Err(e)).await;
                        break;
                    }
                    // Brief retry delay
                    tokio::time::sleep(tokio::time::Duration::from_millis(
                        50 * consecutive_failures as u64,
                    ))
                    .await;
                }
            }
        }
    });

    // 6. Create stream that reads from the prefetch buffer
    let byte_stream = stream! {
        while let Some(result) = rx.recv().await {
            match result {
                Ok(data) => {
                    yield Ok::<_, std::io::Error>(data);
                }
                Err(e) => {
                    yield Err(std::io::Error::new(std::io::ErrorKind::Other, e));
                    break;
                }
            }
        }
        info!("Stream complete for id={}", id);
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
        .header(
            header::CONTENT_TYPE,
            content_type_for_media(&mime_type, query.filename.as_deref()),
        )
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, content_length);

    // Only add Content-Range for partial content
    if is_range_request {
        response = response.header(header::CONTENT_RANGE, content_range);
    }

    Ok(response.body(body).unwrap())
}

/// Download a video file by streaming the full Telegram file to the browser.
/// Uses the same prefetch-buffered approach as stream_video for max throughput.
/// Sets Content-Disposition so the browser saves it instead of playing inline.
async fn download_video(
    Path(id): Path<i32>,
    Query(query): Query<StreamQuery>,
    State(state): State<AppState>,
) -> Result<Response, StatusCode> {
    require_token(query.token.as_deref(), &state.auth_token)?;

    let (file_size, _mime_type) = state
        .telegram_client
        .get_file_info(id, query.source.clone())
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;

    let telegram_client = state.telegram_client.clone();
    const CHUNK_SIZE: i64 = 524288;
    const PREFETCH_BUFFER: usize = 8;

    let (tx, mut rx) = tokio::sync::mpsc::channel::<Result<Vec<u8>, String>>(PREFETCH_BUFFER);

    let prefetch_client = telegram_client.clone();
    let prefetch_source = query.source.clone();

    tokio::spawn(async move {
        let mut offset: i64 = 0;
        let mut failures: u32 = 0;
        const MAX_FAILURES: u32 = 5;

        while offset < file_size {
            let remaining = file_size - offset;
            let limit = remaining.min(CHUNK_SIZE) as i32;

            match prefetch_client
                .stream_file_chunk(id, prefetch_source.clone(), offset, limit)
                .await
            {
                Ok(data) => {
                    let len = data.len() as i64;
                    if len == 0 { break; }
                    failures = 0;
                    offset += len;
                    if tx.send(Ok(data)).await.is_err() { break; }
                }
                Err(e) => {
                    failures += 1;
                    if failures >= MAX_FAILURES {
                        let _ = tx.send(Err(e)).await;
                        break;
                    }
                    tokio::time::sleep(tokio::time::Duration::from_millis(
                        50 * failures as u64,
                    )).await;
                }
            }
        }
    });

    let byte_stream = stream! {
        while let Some(result) = rx.recv().await {
            match result {
                Ok(data) => { yield Ok::<_, std::io::Error>(data); }
                Err(e) => {
                    yield Err(std::io::Error::new(std::io::ErrorKind::Other, e));
                    break;
                }
            }
        }
        info!("Download complete for id={}", id);
    };

    let body = Body::from_stream(byte_stream);

    let fallback_name = format!("video_{}.mp4", id);
    let filename = query.filename.as_deref().unwrap_or(&fallback_name);
    let safe = safe_filename(filename);

    Ok(Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{}\"", safe),
        )
        .header(header::CONTENT_LENGTH, file_size)
        .body(body)
        .unwrap())
}

/// Get movie/series details from IMDb by title query
async fn get_movie_details(
    Path(query): Path<String>,
    Query(token_query): Query<TokenQuery>,
    State(state): State<AppState>,
) -> impl IntoResponse {
    if require_token(token_query.token.as_deref(), &state.auth_token).is_err() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "Unauthorized" })),
        );
    }

    match imdb::get_movie_poster(&query).await {
        Ok(Some(details)) => (StatusCode::OK, Json(serde_json::to_value(details).unwrap())),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "No results found" })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        ),
    }
}

/// Get thumbnail for a video
async fn get_thumbnail(
    Path(id): Path<i32>,
    Query(query): Query<StreamQuery>,
    State(state): State<AppState>,
) -> Result<Response, StatusCode> {
    require_token(query.token.as_deref(), &state.auth_token)?;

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_range_defaults_to_full_file() {
        assert_eq!(parse_range(None, 100).unwrap(), (0, 99));
    }

    #[test]
    fn parse_range_handles_open_ended_range() {
        assert_eq!(parse_range(Some("bytes=10-"), 100).unwrap(), (10, 99));
    }

    #[test]
    fn parse_range_handles_suffix_range() {
        assert_eq!(parse_range(Some("bytes=-25"), 100).unwrap(), (75, 99));
    }

    #[test]
    fn parse_range_clamps_end_to_file_size() {
        assert_eq!(parse_range(Some("bytes=80-200"), 100).unwrap(), (80, 99));
    }

    #[test]
    fn parse_range_rejects_invalid_ranges() {
        assert_eq!(
            parse_range(Some("bytes=100-120"), 100).unwrap_err(),
            StatusCode::RANGE_NOT_SATISFIABLE
        );
        assert_eq!(
            parse_range(Some("bytes=50-10"), 100).unwrap_err(),
            StatusCode::RANGE_NOT_SATISFIABLE
        );
        assert_eq!(
            parse_range(Some("bytes=1-2,3-4"), 100).unwrap_err(),
            StatusCode::RANGE_NOT_SATISFIABLE
        );
    }

    #[test]
    fn content_type_uses_filename_when_telegram_mime_is_generic() {
        assert_eq!(
            content_type_for_media("application/octet-stream", Some("movie.MP4")),
            "video/mp4"
        );
        assert_eq!(
            content_type_for_media("unknown", Some("movie.webm")),
            "video/webm"
        );
    }

    #[test]
    fn content_type_prefers_valid_telegram_mime() {
        assert_eq!(
            content_type_for_media("video/mp4", Some("misleading.mkv")),
            "video/mp4"
        );
    }
}
