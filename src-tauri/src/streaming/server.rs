//! HTTP streaming server
//! Axum-based HTTP server with Range request support for video streaming
//! Lightweight, zero-copy streaming - no RAM buffering

use axum::{
    Router,
    routing::get,
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    body::Body,
};
use tower_http::cors::{CorsLayer, Any};
use tokio::net::TcpListener;
use std::sync::Arc;
use std::net::SocketAddr;
use serde::Deserialize;
use bytes::Bytes;
use futures::stream::{self, StreamExt};
use async_stream::stream;
use anyhow::{Result, anyhow};
use tracing::{info, debug, warn, error};

use super::downloader::{ChunkDownloader, CHUNK_SIZE};
use crate::tdlib::TdClient;
use crate::data::MediaFile;

/// Stream request parameters
#[derive(Debug, Deserialize)]
pub struct StreamParams {
    pub file_id: i32,
}

/// Shared state for the streaming server
pub struct StreamingState {
    pub downloader: Arc<ChunkDownloader>,
    pub file_sizes: Arc<parking_lot::RwLock<std::collections::HashMap<i32, i64>>>,
}

impl StreamingState {
    pub fn new(client: Arc<TdClient>) -> Self {
        Self {
            downloader: Arc::new(ChunkDownloader::new(client)),
            file_sizes: Arc::new(parking_lot::RwLock::new(std::collections::HashMap::new())),
        }
    }

    /// Register a file's size for streaming
    pub fn register_file(&self, file_id: i32, size: i64) {
        self.file_sizes.write().insert(file_id, size);
    }

    /// Get a file's size
    pub fn get_file_size(&self, file_id: i32) -> Option<i64> {
        self.file_sizes.read().get(&file_id).copied()
    }
}

/// Parse Range header
/// Format: "bytes=start-end" or "bytes=start-"
fn parse_range_header(header: &str, file_size: i64) -> Option<(i64, i64)> {
    let range_str = header.strip_prefix("bytes=")?;
    let parts: Vec<&str> = range_str.split('-').collect();
    
    if parts.len() != 2 {
        return None;
    }

    let start: i64 = parts[0].parse().ok()?;
    
    let end: i64 = if parts[1].is_empty() {
        // Open-ended range: bytes=start-
        file_size - 1
    } else {
        parts[1].parse().ok()?
    };

    // Validate range
    if start > end || start >= file_size {
        return None;
    }

    let end = end.min(file_size - 1);

    Some((start, end))
}

/// Stream handler endpoint
/// GET /stream?file_id=<ID>
/// Supports Range requests for seeking
async fn stream_handler(
    Query(params): Query<StreamParams>,
    headers: HeaderMap,
    State(state): State<Arc<StreamingState>>,
) -> Response {
    let file_id = params.file_id;
    
    // Get file size
    let file_size = match state.get_file_size(file_id) {
        Some(size) => size,
        None => {
            // Try to get file info
            match state.downloader.get_file_info(file_id).await {
                Ok(info) => {
                    state.register_file(file_id, info.size);
                    info.size
                }
                Err(e) => {
                    error!("Failed to get file info for {}: {}", file_id, e);
                    return (StatusCode::NOT_FOUND, "File not found").into_response();
                }
            }
        }
    };

    // Parse Range header
    let range = headers
        .get(header::RANGE)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| parse_range_header(h, file_size));

    let (start, end) = range.unwrap_or((0, file_size - 1));
    let content_length = end - start + 1;

    debug!("Streaming file {} bytes {}-{}/{}", file_id, start, end, file_size);

    // Build streaming response
    let downloader = state.downloader.clone();
    
    // Create async stream that yields chunks
    let body_stream = stream! {
        let mut current_offset = start;
        
        while current_offset <= end {
            let chunk_size = CHUNK_SIZE.min(end - current_offset + 1);
            
            match downloader.download_chunk(file_id, current_offset, chunk_size).await {
                Ok(result) => {
                    yield Ok::<_, std::io::Error>(result.data);
                    current_offset += chunk_size;
                }
                Err(e) => {
                    warn!("Chunk download error at offset {}: {}", current_offset, e);
                    break;
                }
            }
        }
    };

    // Determine status code
    let status = if range.is_some() {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };

    // Build response with proper headers
    let mut response = Response::builder()
        .status(status)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, content_length.to_string())
        .header(header::CONTENT_TYPE, "video/mp4"); // Default, should be dynamic

    if range.is_some() {
        response = response.header(
            header::CONTENT_RANGE,
            format!("bytes {}-{}/{}", start, end, file_size),
        );
    }

    response
        .body(Body::from_stream(body_stream))
        .unwrap()
        .into_response()
}

/// Cancel ongoing downloads for a file
async fn cancel_handler(
    Query(params): Query<StreamParams>,
    State(state): State<Arc<StreamingState>>,
) -> impl IntoResponse {
    match state.downloader.cancel_downloads(params.file_id).await {
        Ok(_) => (StatusCode::OK, "Cancelled"),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, "Failed to cancel"),
    }
}

/// Health check endpoint
async fn health_handler() -> impl IntoResponse {
    (StatusCode::OK, "TeleDrive streaming server")
}

/// Create the streaming server router
pub fn create_router(state: Arc<StreamingState>) -> Router {
    Router::new()
        .route("/stream", get(stream_handler))
        .route("/cancel", get(cancel_handler))
        .route("/health", get(health_handler))
        .layer(
            CorsLayer::new()
                .allow_origin(Any)
                .allow_methods(Any)
                .allow_headers(Any),
        )
        .with_state(state)
}

/// Start the streaming server on a random available port
pub async fn start_server(client: Arc<TdClient>) -> Result<(u16, Arc<StreamingState>)> {
    let state = Arc::new(StreamingState::new(client));
    let router = create_router(state.clone());

    // Find an available port
    let port = portpicker::pick_unused_port().ok_or_else(|| anyhow!("No available port"))?;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));

    info!("Starting streaming server on http://{}", addr);

    let listener = TcpListener::bind(addr).await?;
    
    // Spawn server in background
    let state_clone = state.clone();
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, router).await {
            error!("Streaming server error: {}", e);
        }
    });

    Ok((port, state_clone))
}
