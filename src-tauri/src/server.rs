use crate::imdb;
use crate::progress::ResumeStore;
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
use tracing::{info, warn};

// Shared state
#[derive(Clone)]
pub struct AppState {
    pub telegram_client: TelegramClient,
    pub auth_token: String,
    pub resume: ResumeStore,
}

pub async fn start_server(
    client: TelegramClient,
    auth_token: String,
    resume: ResumeStore,
    port_tx: tokio::sync::watch::Sender<Option<u16>>,
) -> Result<(), String> {
    let state = AppState {
        telegram_client: client,
        auth_token,
        resume,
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
                            // Vite/dev server used by `npm run tauri dev`.
                            | "http://localhost:1420"
                            | "http://127.0.0.1:1420"
                    )
                })
                .unwrap_or(false)
        }))
        .allow_methods(tower_http::cors::Any)
        .allow_headers(tower_http::cors::Any);

    // Routes that benefit from gzip compression (text payloads only; JPEG
    // thumbnails are already compressed, so gzipping them wastes CPU).
    let compressed_routes = Router::new()
        .route("/health", get(health_check))
        .route("/movie/:query", get(get_movie_details))
        .layer(tower_http::compression::CompressionLayer::new());

    let app = Router::new()
        .route("/stream/:id", get(stream_video))
        .route("/thumb/:id", get(get_thumbnail))
        .merge(compressed_routes)
        .layer(cors)
        .with_state(state);

    let addr = SocketAddr::from(([127, 0, 0, 1], 0));

    // A busy port must not take the whole backend down: the app would still
    // report ready while every stream request failed.
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("could not bind {addr}: {e}"))?;
    let bound_addr = listener
        .local_addr()
        .map_err(|e| format!("could not read local address: {e}"))?;
    let _ = port_tx.send(Some(bound_addr.port()));

    info!("Rust Backend listening on {}", bound_addr);

    axum::serve(listener, app).await.map_err(|e| e.to_string())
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
pub struct MovieDetailsQuery {
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    year: Option<i32>,
    #[serde(default)]
    kind: Option<String>,
}

fn require_token(provided: Option<&str>, expected: &str) -> Result<(), StatusCode> {
    match provided {
        Some(token) if token == expected => Ok(()),
        _ => Err(StatusCode::UNAUTHORIZED),
    }
}

fn thumbnail_content_type(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/jpeg"
    }
}

fn content_disposition_for(filename: &str) -> String {
    let base = filename
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(filename);
    let ascii: String = base
        .chars()
        .filter(|c| !c.is_control() && *c != '"' && *c != '\r' && *c != '\n')
        .map(|c| if c.is_ascii_graphic() || c == ' ' { c } else { '_' })
        .collect();
    format!("inline; filename=\"{}\"", ascii)
}

/// Only accept well-formed, single-token `type/subtype` MIME values. Telegram
/// MIME strings come from the uploader, so never echo arbitrary text (control
/// characters, parameters, or quotes) straight into a response header.
fn is_safe_media_mime(mime_type: &str) -> bool {
    let mut parts = mime_type.split('/');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(kind), Some(subtype), None) => {
            matches!(kind, "video" | "audio")
                && !subtype.is_empty()
                && subtype
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-' | b'_'))
        }
        _ => false,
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
        _ if is_safe_media_mime(mime_type) => mime_type,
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

/// Fetch one chunk, retrying recoverable Telegram failures.
///
/// Giving up after a handful of failures used to tear down the HTTP response
/// mid-body, which the player shows as a stop. A dropped MTProto connection, a
/// flood wait, or an expired file reference are all recoverable by asking for
/// the same offset again, so retry with capped backoff instead.
async fn fetch_chunk_resilient(
    client: TelegramClient,
    source: Option<String>,
    id: i32,
    offset: i64,
    limit: i32,
) -> (i64, i64, Result<Vec<u8>, String>) {
    const MAX_ATTEMPTS: u32 = 8;

    let mut attempt: u32 = 0;
    loop {
        match client
            .stream_file_chunk(id, source.clone(), offset, limit)
            .await
        {
            Ok(data) => return (offset, limit as i64, Ok(data)),
            Err(e) => {
                attempt += 1;
                if attempt >= MAX_ATTEMPTS {
                    return (offset, limit as i64, Err(e.to_string()));
                }
                let backoff =
                    std::time::Duration::from_millis((250u64 << attempt.min(4)).min(4_000));
                warn!(
                    "Chunk at offset {} for id {} failed (attempt {}/{}), retrying in {:?}: {}",
                    offset, id, attempt, MAX_ATTEMPTS, backoff, e
                );
                tokio::time::sleep(backoff).await;
            }
        }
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
    method: axum::http::Method,
) -> Result<Response, StatusCode> {
    require_token(query.token.as_deref(), &state.auth_token)?;

    // 1. Get file info first
    let (file_size, mime_type, duration) = state
        .telegram_client
        .get_file_info(id, query.source.clone())
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;

    // 2. Parse Range header
    let range_header = headers.get(header::RANGE).and_then(|h| h.to_str().ok());
    let (start, end) = parse_range(range_header, file_size)?;
    let content_length = end - start + 1;
    // `get()` also serves HEAD. Answer it from the headers alone instead of
    // starting a prefetch pipeline that nobody will read.
    let is_head = method == axum::http::Method::HEAD;

    info!(
        "Stream request: id={}, range={}-{}/{}, size={}",
        id, start, end, file_size, content_length
    );

    // 3. Clone what we need for the async stream
    let telegram_client = state.telegram_client.clone();

    // Telegram's hard limit for a single upload.getFile request.
    const CHUNK_SIZE: i64 = 524288; // 512KB chunks

    // ~8MB of read-ahead: enough to ride out a slow chunk without the player
    // stalling, while keeping per-stream memory bounded.
    const PREFETCH_BUFFER: usize = 16;

    // Telegram charges one round-trip per 512KB request and does not pipeline
    // them, so a single in-flight chunk caps throughput at CHUNK_SIZE per RTT —
    // below the bitrate of a 1080p file on a distant DC. Overlap the requests.
    const CONCURRENT_FETCHES: usize = 4;

    // 4. Create a channel for prefetched chunks
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Result<Vec<u8>, String>>(PREFETCH_BUFFER);

    // 5. Spawn a background task to prefetch chunks
    let prefetch_client = telegram_client.clone();
    let prefetch_source = query.source.clone();
    let prefetch_start = start;
    let prefetch_end = end + 1;

    tokio::spawn(async move {
        if is_head {
            return;
        }

        let mut next_schedule = prefetch_start;
        let mut next_send = prefetch_start;
        // Chunks that finished early, held until the player needs those bytes.
        let mut ready: std::collections::BTreeMap<i64, (i64, Vec<u8>)> =
            std::collections::BTreeMap::new();
        let mut inflight: tokio::task::JoinSet<(i64, i64, Result<Vec<u8>, String>)> =
            tokio::task::JoinSet::new();

        'stream: loop {
            // Keep the window full. Each request starts on a Telegram block
            // boundary, so no two requests ask for overlapping data.
            while inflight.len() < CONCURRENT_FETCHES && next_schedule < prefetch_end {
                let remaining = prefetch_end - next_schedule;
                // Finish an unaligned block first; every later request then
                // starts on a 512 KiB boundary and needs exactly one MTProto
                // request instead of downloading and discarding overlapping data.
                let offset_in_chunk = next_schedule % CHUNK_SIZE;
                let bytes_to_boundary = if offset_in_chunk == 0 {
                    CHUNK_SIZE
                } else {
                    CHUNK_SIZE - offset_in_chunk
                };
                let chunk_limit = remaining.min(bytes_to_boundary).min(CHUNK_SIZE);

                let client = prefetch_client.clone();
                let source = prefetch_source.clone();
                let offset = next_schedule;
                next_schedule += chunk_limit;

                inflight.spawn(async move {
                    fetch_chunk_resilient(client, source, id, offset, chunk_limit as i32).await
                });
            }

            if inflight.is_empty() {
                break;
            }

            // Requests complete out of order; buffer them and emit only the
            // bytes the player needs next, in sequence.
            match inflight.join_next().await {
                None => break,
                Some(Ok((offset, scheduled_len, Ok(data)))) => {
                    ready.insert(offset, (scheduled_len, data));
                }
                Some(Ok((offset, _, Err(e)))) => {
                    warn!(
                        "Chunk at offset {} for id {} failed permanently: {}",
                        offset, id, e
                    );
                    let _ = tx.send(Err(e)).await;
                    break;
                }
                Some(Err(join_error)) => {
                    // A panicked chunk task is most likely grammers' own
                    // `CdnRedirect` panic: it is built with cdn_supported off
                    // and panics rather than returning the redirect.
                    let reason = if join_error.is_panic() {
                        format!("chunk task panicked (CDN redirect?): {}", join_error)
                    } else {
                        format!("chunk task aborted: {}", join_error)
                    };
                    warn!("Stream {} aborted: {}", id, reason);
                    let _ = tx.send(Err(reason)).await;
                    break;
                }
            }

            while let Some((scheduled_len, data)) = ready.remove(&next_send) {
                let actual_len = data.len() as i64;
                next_send += actual_len;
                let short = actual_len < scheduled_len;

                // A closed receiver means the client went away; stop prefetching.
                if tx.send(Ok(data)).await.is_err() {
                    break 'stream;
                }

                // Telegram returned less than the block: end of file, or the
                // file shrank. Whatever was already emitted is correct, so end
                // the response cleanly rather than waiting for bytes that will
                // never arrive.
                if short {
                    info!("Stream ended early at offset {}", next_send);
                    break 'stream;
                }
            }
        }
    });

    // 6. Create stream that reads from the prefetch buffer. This is also the
    // only place that knows how far the player has actually read, so it feeds
    // the resume position.
    let resume = state.resume.clone();
    let resume_source = query.source.clone().unwrap_or_else(|| "me".to_string());

    let byte_stream = stream! {
        // Bytes handed to the player since the last recorded position. 4 MB is
        // roughly 8-30 s of video, so recording stays cheap.
        let mut served: i64 = 0;
        let mut since_record: i64 = 0;
        const RECORD_EVERY: i64 = 4 * 1024 * 1024;

        while let Some(result) = rx.recv().await {
            match result {
                Ok(data) => {
                    let len = data.len() as i64;
                    served += len;
                    yield Ok::<_, std::io::Error>(data);

                    since_record += len;
                    if since_record >= RECORD_EVERY {
                        since_record = 0;
                        resume
                            .record(&resume_source, id, start + served, file_size, duration)
                            .await;
                    }
                }
                Err(e) => {
                    yield Err(std::io::Error::other(e));
                    break;
                }
            }
        }

        // Final position, so closing the player resumes where it stopped.
        resume
            .record(&resume_source, id, start + served, file_size, duration)
            .await;
        info!("Stream complete for id={}", id);
    };

    // 5. Convert stream to axum Body. A HEAD response carries the headers only.
    let body = if is_head {
        Body::empty()
    } else {
        Body::from_stream(byte_stream)
    };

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

    if let Some(filename) = query.filename.as_deref().filter(|name| !name.is_empty()) {
        response = response.header(header::CONTENT_DISPOSITION, content_disposition_for(filename));
    }

    response
        .body(body)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// Get movie/series details from IMDb by title query
async fn get_movie_details(
    Path(query): Path<String>,
    Query(query_params): Query<MovieDetailsQuery>,
    State(state): State<AppState>,
) -> impl IntoResponse {
    if require_token(query_params.token.as_deref(), &state.auth_token).is_err() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "Unauthorized" })),
        );
    }

    match imdb::get_movie_poster(&query, query_params.year, query_params.kind.as_deref()).await {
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
            warn!("Thumbnail error for {}: {}", id, e);
            StatusCode::NOT_FOUND
        })?;

    let content_type = thumbnail_content_type(&thumb_data);
    let body = Body::from(thumb_data);

    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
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

    #[test]
    fn content_type_rejects_unsafe_mime_values() {
        assert_eq!(
            content_type_for_media("video/mp4\r\nX-Injected: 1", Some("movie.mkv")),
            "video/x-matroska"
        );
        assert_eq!(
            content_type_for_media("video/mp4; charset=utf-8", None),
            "application/octet-stream"
        );
        assert_eq!(
            content_type_for_media("text/html", Some("movie.mp4")),
            "video/mp4"
        );
    }

    #[test]
    fn thumbnail_mime_sniffs_known_formats() {
        assert_eq!(thumbnail_content_type(&[0x89, b'P', b'N', b'G', 0x0d]), "image/png");
        assert_eq!(
            thumbnail_content_type(b"RIFF\0\0\0\0WEBPVP8 "),
            "image/webp"
        );
        assert_eq!(thumbnail_content_type(&[0xff, 0xd8, 0xff, 0xe0]), "image/jpeg");
    }

    #[test]
    fn content_disposition_strips_paths_and_controls() {
        assert_eq!(
            content_disposition_for("..\\secret\\movie \"cut\".mkv\r\n"),
            "inline; filename=\"movie cut.mkv\""
        );
        assert_eq!(
            content_disposition_for("movie.mkv"),
            "inline; filename=\"movie.mkv\""
        );
    }
}
