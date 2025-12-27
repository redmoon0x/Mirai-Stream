//! Saved Messages data access
//! Handles fetching and filtering media files from Saved Messages

use tdlib_rs::enums::{MessageContent, SearchMessagesFilter};
use tdlib_rs::types::Message;
use serde::{Deserialize, Serialize};
use anyhow::{Result, anyhow};
use tracing::{info, debug, warn};

use crate::tdlib::TdClient;

/// Media file type
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum MediaType {
    Video,
    Document,
}

/// Media file metadata extracted from Telegram messages
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaFile {
    /// TDLib file ID for downloading
    pub file_id: i32,
    
    /// Unique file identifier (stable across sessions)
    pub unique_id: String,
    
    /// File name
    pub file_name: String,
    
    /// File size in bytes
    pub file_size: i64,
    
    /// MIME type
    pub mime_type: String,
    
    /// Message date (Unix timestamp)
    pub date: i64,
    
    /// Message ID containing this file
    pub message_id: i64,
    
    /// Chat ID (Saved Messages)
    pub chat_id: i64,
    
    /// Type of media
    pub media_type: MediaType,
    
    /// Duration in seconds (for videos)
    pub duration: Option<i32>,
    
    /// Video width (for videos)
    pub width: Option<i32>,
    
    /// Video height (for videos)
    pub height: Option<i32>,
}

/// Fetch media files from Saved Messages
pub async fn fetch_media_files(
    client: &TdClient,
    chat_id: i64,
    from_message_id: i64,
    limit: i32,
) -> Result<Vec<MediaFile>> {
    let mut all_files = Vec::new();

    // Fetch videos
    let videos = fetch_by_filter(client, chat_id, from_message_id, limit, MediaType::Video).await?;
    all_files.extend(videos);

    // Fetch documents
    let documents = fetch_by_filter(client, chat_id, from_message_id, limit, MediaType::Document).await?;
    all_files.extend(documents);

    // Sort by date descending
    all_files.sort_by(|a, b| b.date.cmp(&a.date));

    Ok(all_files)
}

/// Fetch media by specific filter type
async fn fetch_by_filter(
    client: &TdClient,
    chat_id: i64,
    from_message_id: i64,
    limit: i32,
    media_type: MediaType,
) -> Result<Vec<MediaFile>> {
    let filter = match media_type {
        MediaType::Video => Some(SearchMessagesFilter::Video),
        MediaType::Document => Some(SearchMessagesFilter::Document),
    };

    let messages = client
        .search_chat_messages(chat_id, "", from_message_id, limit, filter)
        .await?;

    let mut files = Vec::new();
    
    for message in messages {
        if let Some(file) = extract_media_file(&message, chat_id) {
            files.push(file);
        }
    }

    Ok(files)
}

/// Extract media file metadata from a message
fn extract_media_file(message: &Message, chat_id: i64) -> Option<MediaFile> {
    match &message.content {
        MessageContent::MessageVideo(video_content) => {
            let video = &video_content.video;
            let file = &video.video;
            
            Some(MediaFile {
                file_id: file.id,
                unique_id: file.remote.unique_id.clone(),
                file_name: video.file_name.clone(),
                file_size: file.expected_size,
                mime_type: video.mime_type.clone(),
                date: message.date as i64,
                message_id: message.id,
                chat_id,
                media_type: MediaType::Video,
                duration: Some(video.duration),
                width: Some(video.width),
                height: Some(video.height),
            })
        }
        MessageContent::MessageDocument(doc_content) => {
            let document = &doc_content.document;
            let file = &document.document;
            
            // Only include streamable documents
            let mime = &document.mime_type;
            if !is_streamable_mime(mime) {
                return None;
            }
            
            Some(MediaFile {
                file_id: file.id,
                unique_id: file.remote.unique_id.clone(),
                file_name: document.file_name.clone(),
                file_size: file.expected_size,
                mime_type: mime.clone(),
                date: message.date as i64,
                message_id: message.id,
                chat_id,
                media_type: MediaType::Document,
                duration: None,
                width: None,
                height: None,
            })
        }
        MessageContent::MessageAudio(audio_content) => {
            let audio = &audio_content.audio;
            let file = &audio.audio;
            
            Some(MediaFile {
                file_id: file.id,
                unique_id: file.remote.unique_id.clone(),
                file_name: audio.file_name.clone(),
                file_size: file.expected_size,
                mime_type: audio.mime_type.clone(),
                date: message.date as i64,
                message_id: message.id,
                chat_id,
                media_type: MediaType::Document,
                duration: Some(audio.duration),
                width: None,
                height: None,
            })
        }
        _ => None,
    }
}

/// Check if MIME type is streamable
fn is_streamable_mime(mime: &str) -> bool {
    mime.starts_with("video/")
        || mime.starts_with("audio/")
        || mime == "application/octet-stream"
        || mime == "application/x-matroska"
        || mime == "application/mp4"
}

/// Search media files by filename
pub async fn search_media_files(
    client: &TdClient,
    chat_id: i64,
    query: &str,
    limit: i32,
) -> Result<Vec<MediaFile>> {
    let mut all_files = Vec::new();

    // Search in videos
    let video_filter = Some(SearchMessagesFilter::Video);
    let video_messages = client
        .search_chat_messages(chat_id, query, 0, limit, video_filter)
        .await?;

    for message in video_messages {
        if let Some(file) = extract_media_file(&message, chat_id) {
            all_files.push(file);
        }
    }

    // Search in documents
    let doc_filter = Some(SearchMessagesFilter::Document);
    let doc_messages = client
        .search_chat_messages(chat_id, query, 0, limit, doc_filter)
        .await?;

    for message in doc_messages {
        if let Some(file) = extract_media_file(&message, chat_id) {
            all_files.push(file);
        }
    }

    // Sort by date descending
    all_files.sort_by(|a, b| b.date.cmp(&a.date));

    Ok(all_files)
}
