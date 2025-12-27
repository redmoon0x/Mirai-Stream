//! Minimal cache module
//! Only tracks file metadata, no actual data caching to minimize RAM

use std::collections::HashMap;
use parking_lot::RwLock;

/// Minimal file info cache - only metadata, no content
/// This tracks file sizes for Range header responses
pub struct FileMetadataCache {
    /// file_id -> (size, mime_type)
    metadata: RwLock<HashMap<i32, FileMeta>>,
}

#[derive(Clone, Debug)]
pub struct FileMeta {
    pub size: i64,
    pub mime_type: String,
}

impl FileMetadataCache {
    pub fn new() -> Self {
        Self {
            metadata: RwLock::new(HashMap::new()),
        }
    }

    pub fn get(&self, file_id: i32) -> Option<FileMeta> {
        self.metadata.read().get(&file_id).cloned()
    }

    pub fn insert(&self, file_id: i32, size: i64, mime_type: String) {
        self.metadata.write().insert(file_id, FileMeta { size, mime_type });
    }

    pub fn clear(&self) {
        self.metadata.write().clear();
    }

    pub fn len(&self) -> usize {
        self.metadata.read().len()
    }
}

impl Default for FileMetadataCache {
    fn default() -> Self {
        Self::new()
    }
}
