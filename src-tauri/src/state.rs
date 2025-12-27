//! Application state management
//! Centralized state for TDLib client, streaming server, and caches

use std::sync::Arc;
use tokio::sync::RwLock;
use parking_lot::Mutex;

use crate::tdlib::{TdClient, TdConfig, AuthState};
use crate::streaming::StreamingState;
use crate::cache::FileMetadataCache;

/// Global application state
pub struct AppState {
    /// TDLib client (initialized lazily)
    pub td_client: RwLock<Option<Arc<TdClient>>>,
    
    /// Streaming server state
    pub streaming_state: RwLock<Option<Arc<StreamingState>>>,
    
    /// Streaming server port
    pub streaming_port: RwLock<Option<u16>>,
    
    /// File metadata cache
    pub metadata_cache: FileMetadataCache,
    
    /// TDLib configuration
    pub td_config: RwLock<TdConfig>,
    
    /// Saved Messages chat ID (cached)
    pub saved_messages_chat_id: RwLock<Option<i64>>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            td_client: RwLock::new(None),
            streaming_state: RwLock::new(None),
            streaming_port: RwLock::new(None),
            metadata_cache: FileMetadataCache::new(),
            td_config: RwLock::new(TdConfig::default()),
            saved_messages_chat_id: RwLock::new(None),
        }
    }

    /// Check if TDLib client is initialized
    pub async fn is_client_initialized(&self) -> bool {
        self.td_client.read().await.is_some()
    }

    /// Get the TDLib client
    pub async fn get_client(&self) -> Option<Arc<TdClient>> {
        self.td_client.read().await.clone()
    }

    /// Get current auth state
    pub async fn get_auth_state(&self) -> AuthState {
        if let Some(client) = self.get_client().await {
            client.state().auth_state.read().await.clone()
        } else {
            AuthState::Initial
        }
    }

    /// Get streaming URL for a file
    pub async fn get_stream_url(&self, file_id: i32) -> Option<String> {
        let port = self.streaming_port.read().await;
        port.map(|p| format!("http://127.0.0.1:{}/stream?file_id={}", p, file_id))
    }

    /// Check if ready for streaming
    pub async fn is_ready(&self) -> bool {
        let client = self.td_client.read().await;
        let streaming = self.streaming_state.read().await;
        
        client.is_some() && streaming.is_some()
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}
