//! Data access module
//! Handles Saved Messages interaction and media file extraction

pub mod saved_messages;

pub use saved_messages::{MediaFile, MediaType, fetch_media_files, search_media_files};
