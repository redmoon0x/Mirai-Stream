//! Cache module
//! Minimal caching - only metadata, no content storage

pub mod metadata_cache;

pub use metadata_cache::{FileMetadataCache, FileMeta};
