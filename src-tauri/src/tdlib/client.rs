//! TDLib client wrapper module
//! Uses tdlib-rs for Telegram API access
//! Handles TDLib initialization, authentication, and request/response management

use tdlib_rs::enums::{
    AuthorizationState, Update, SearchMessagesFilter,
    File as TdFileEnum, User as UserEnum, Chat as ChatEnum,
};
use tdlib_rs::types::Message;
use tdlib_rs::functions;

use std::sync::Arc;
use tokio::sync::RwLock;
use anyhow::{Result, anyhow};
use tracing::{info, error, debug, warn};

use super::auth::AuthState;

/// TDLib client configuration
#[derive(Clone, Debug)]
pub struct TdConfig {
    pub api_id: i32,
    pub api_hash: String,
    pub database_directory: String,
    pub files_directory: String,
}

impl Default for TdConfig {
    fn default() -> Self {
        Self {
            api_id: 0,
            api_hash: String::new(),
            database_directory: "./teledrive_data".to_string(),
            files_directory: "./teledrive_files".to_string(),
        }
    }
}

/// Shared state for TDLib operations
pub struct TdState {
    pub auth_state: RwLock<AuthState>,
    pub current_user_id: RwLock<Option<i64>>,
    pub saved_messages_chat_id: RwLock<Option<i64>>,
    pub is_ready: RwLock<bool>,
}

impl TdState {
    pub fn new() -> Self {
        Self {
            auth_state: RwLock::new(AuthState::Initial),
            current_user_id: RwLock::new(None),
            saved_messages_chat_id: RwLock::new(None),
            is_ready: RwLock::new(false),
        }
    }
}

impl Default for TdState {
    fn default() -> Self {
        Self::new()
    }
}

/// TDLib File type wrapper
#[derive(Debug, Clone)]
pub struct TdFileInfo {
    pub id: i32,
    pub expected_size: i64,
    pub local_path: Option<String>,
    pub is_downloading_completed: bool,
    pub remote_unique_id: String,
}

/// TDLib client wrapper
pub struct TdClient {
    client_id: i32,
    state: Arc<TdState>,
    config: TdConfig,
}

impl TdClient {
    /// Create and start a new TDLib client
    pub async fn new(config: TdConfig) -> Result<Self> {
        info!("Initializing TDLib with api_id: {}", config.api_id);

        // Create TDLib client
        let client_id = tdlib_rs::create_client();
        info!("Created TDLib client with id: {}", client_id);

        let state = Arc::new(TdState::new());

        let client = Self {
            client_id,
            state,
            config: config.clone(),
        };

        // Start the update receiver loop in background FIRST
        // This is needed to receive the response to set_tdlib_parameters
        client.start_update_loop();
        
        // Give the receive loop a moment to start
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        
        // Set TDLib parameters immediately - this triggers the auth flow
        info!("Setting initial TDLib parameters...");
        match functions::set_tdlib_parameters(
            false, // use_test_dc
            config.database_directory.clone(),
            config.files_directory.clone(),
            String::new(), // database_encryption_key
            false, // use_file_database
            false, // use_chat_info_database
            true,  // use_message_database
            false, // use_secret_chats
            config.api_id,
            config.api_hash.clone(),
            "en".to_string(),
            "TeleDrive".to_string(),
            "1.0".to_string(),
            env!("CARGO_PKG_VERSION").to_string(),
            client_id,
        ).await {
            Ok(_) => info!("TDLib parameters set successfully"),
            Err(e) => {
                error!("Failed to set TDLib parameters: {:?}", e);
                return Err(anyhow!("Failed to set TDLib parameters: {:?}", e));
            }
        }

        Ok(client)
    }

    /// Start background loop to receive and process updates
    fn start_update_loop(&self) {
        let client_id = self.client_id;
        let state = self.state.clone();
        let config = self.config.clone();

        // Spawn a dedicated thread for the receive loop
        // This is required because tdlib_rs::receive() blocks
        // The receive() function internally notifies OBSERVER for function responses
        std::thread::spawn(move || {
            info!("TDLib receive loop started for client {}", client_id);
            let mut update_count = 0u64;
            
            loop {
                // Call receive - this has a 2 second timeout internally
                // For responses with @extra, it notifies the OBSERVER (async functions await this)
                // For updates without @extra, it returns them here
                let result = tdlib_rs::receive();
                
                if let Some((update, recv_client_id)) = result {
                    update_count += 1;
                    if update_count % 10 == 1 {
                        debug!("Received update #{} for client {} (our: {})", 
                            update_count, recv_client_id, client_id);
                    }
                    
                    if recv_client_id == client_id {
                        // Handle update synchronously
                        Self::handle_update_sync(&state, &config, update, client_id);
                    }
                }
            }
        });
    }
    
    /// Handle update synchronously (for the receive thread)
    fn handle_update_sync(
        state: &Arc<TdState>,
        config: &TdConfig,
        update: Update,
        client_id: i32,
    ) {
        match update {
            Update::AuthorizationState(auth_update) => {
                // Use a blocking lock for sync context
                Self::handle_auth_state_sync(state, config, auth_update.authorization_state, client_id);
            }
            Update::User(user_update) => {
                debug!("User update received for user: {}", user_update.user.id);
            }
            Update::File(file_update) => {
                debug!("File update: {} bytes downloaded", 
                    file_update.file.local.downloaded_size);
            }
            _ => {}
        }
    }
    
    /// Handle authorization state changes synchronously
    fn handle_auth_state_sync(
        state: &Arc<TdState>,
        config: &TdConfig,
        auth_state: AuthorizationState,
        client_id: i32,
    ) {
        use parking_lot::RwLock as SyncRwLock;
        use std::sync::Arc as StdArc;
        
        let new_state = match auth_state {
            AuthorizationState::WaitTdlibParameters => {
                // Parameters should already be set in TdClient::new()
                // If we get here, something went wrong or this is a re-initialization
                info!("Received WaitTdlibParameters (should already be set)");
                AuthState::Initial
            }
            AuthorizationState::WaitPhoneNumber => {
                info!("Waiting for phone number");
                AuthState::WaitPhoneNumber
            }
            AuthorizationState::WaitCode(_) => {
                info!("Waiting for authentication code");
                AuthState::WaitCode
            }
            AuthorizationState::WaitPassword(wait) => {
                info!("Waiting for 2FA password");
                AuthState::WaitPassword {
                    hint: wait.password_hint,
                }
            }
            AuthorizationState::Ready => {
                info!("Authorization complete!");
                AuthState::Ready
            }
            AuthorizationState::Closed => {
                info!("TDLib client closed");
                AuthState::LoggedOut
            }
            AuthorizationState::LoggingOut => {
                info!("Logging out...");
                AuthState::LoggedOut
            }
            _ => return,
        };

        // Update auth state - need to do this from the receive thread
        // Use tokio's Handle to run async code from sync context
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let state = state.clone();
            handle.spawn(async move {
                *state.auth_state.write().await = new_state.clone();
                if matches!(new_state, AuthState::Ready) {
                    *state.is_ready.write().await = true;
                } else if matches!(new_state, AuthState::LoggedOut) {
                    *state.is_ready.write().await = false;
                }
            });
        } else {
            // Fallback: spawn a thread with its own runtime
            let state = state.clone();
            std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("Failed to create runtime");
                rt.block_on(async {
                    *state.auth_state.write().await = new_state.clone();
                    if matches!(new_state, AuthState::Ready) {
                        *state.is_ready.write().await = true;
                    } else if matches!(new_state, AuthState::LoggedOut) {
                        *state.is_ready.write().await = false;
                    }
                });
            });
        }
    }

    /// Handle an update (static version for use in spawned task)
    async fn handle_update_static(
        state: &Arc<TdState>,
        config: &TdConfig,
        update: Update,
        client_id: i32,
    ) {
        match update {
            Update::AuthorizationState(auth_update) => {
                Self::handle_auth_state_static(state, config, auth_update.authorization_state, client_id).await;
            }
            Update::User(user_update) => {
                // User enum wraps the User type
                if let UserEnum::User(user) = UserEnum::User(user_update.user.clone()) {
                    debug!("User update received for user: {}", user.id);
                }
            }
            Update::File(file_update) => {
                debug!("File update: {} bytes downloaded", 
                    file_update.file.local.downloaded_size);
            }
            _ => {}
        }
    }

    /// Handle authorization state changes (static version)
    async fn handle_auth_state_static(
        state: &Arc<TdState>,
        config: &TdConfig,
        auth_state: AuthorizationState,
        client_id: i32,
    ) {
        let new_state = match auth_state {
            AuthorizationState::WaitTdlibParameters => {
                // Set TDLib parameters
                info!("Setting TDLib parameters...");
                let _ = functions::set_tdlib_parameters(
                    false, // use_test_dc
                    config.database_directory.clone(),
                    config.files_directory.clone(),
                    String::new(), // database_encryption_key (empty string for no encryption)
                    false, // use_file_database
                    false, // use_chat_info_database
                    true,  // use_message_database
                    false, // use_secret_chats
                    config.api_id,
                    config.api_hash.clone(),
                    "en".to_string(), // system_language_code
                    "TeleDrive".to_string(), // device_model
                    "1.0".to_string(), // system_version
                    env!("CARGO_PKG_VERSION").to_string(), // application_version
                    client_id,
                ).await;
                AuthState::Initial
            }
            AuthorizationState::WaitPhoneNumber => {
                info!("Waiting for phone number");
                AuthState::WaitPhoneNumber
            }
            AuthorizationState::WaitCode(_) => {
                info!("Waiting for authentication code");
                AuthState::WaitCode
            }
            AuthorizationState::WaitPassword(wait) => {
                info!("Waiting for 2FA password");
                AuthState::WaitPassword {
                    hint: wait.password_hint,
                }
            }
            AuthorizationState::Ready => {
                info!("Authorization complete!");
                *state.is_ready.write().await = true;
                AuthState::Ready
            }
            AuthorizationState::Closed => {
                info!("TDLib client closed");
                *state.is_ready.write().await = false;
                AuthState::LoggedOut
            }
            AuthorizationState::LoggingOut => {
                info!("Logging out...");
                AuthState::LoggedOut
            }
            _ => return,
        };

        *state.auth_state.write().await = new_state;
    }

    /// Get shared state
    pub fn state(&self) -> Arc<TdState> {
        self.state.clone()
    }

    /// Process pending updates (for manual polling if needed)
    pub async fn process_updates(&self) {
        // Updates are handled in background loop
    }

    /// Send phone number for authentication
    pub async fn send_phone_number(&self, phone: &str) -> Result<()> {
        info!("Sending phone number: {}", phone);
        
        functions::set_authentication_phone_number(
            phone.to_string(),
            None, // phone_number_authentication_settings
            self.client_id,
        )
        .await
        .map_err(|e| anyhow!("Failed to send phone number: {:?}", e))?;
        
        Ok(())
    }

    /// Send authentication code
    pub async fn send_auth_code(&self, code: &str) -> Result<()> {
        info!("Sending auth code");
        
        functions::check_authentication_code(
            code.to_string(),
            self.client_id,
        )
        .await
        .map_err(|e| anyhow!("Failed to check auth code: {:?}", e))?;
        
        Ok(())
    }

    /// Send 2FA password
    pub async fn send_password(&self, password: &str) -> Result<()> {
        info!("Sending 2FA password");
        
        functions::check_authentication_password(
            password.to_string(),
            self.client_id,
        )
        .await
        .map_err(|e| anyhow!("Failed to check password: {:?}", e))?;
        
        Ok(())
    }

    /// Logout
    pub async fn logout(&self) -> Result<()> {
        info!("Logging out");
        
        functions::log_out(self.client_id)
            .await
            .map_err(|e| anyhow!("Failed to logout: {:?}", e))?;
        
        *self.state.auth_state.write().await = AuthState::LoggedOut;
        *self.state.is_ready.write().await = false;
        
        Ok(())
    }

    /// Get current user ID
    pub async fn get_me(&self) -> Result<i64> {
        let user_enum = functions::get_me(self.client_id)
            .await
            .map_err(|e| anyhow!("Failed to get me: {:?}", e))?;
        
        // Extract user from enum
        let user_id = match user_enum {
            UserEnum::User(user) => user.id,
        };
        
        *self.state.current_user_id.write().await = Some(user_id);
        
        Ok(user_id)
    }

    /// Get Saved Messages chat ID
    pub async fn get_saved_messages_chat_id(&self) -> Result<i64> {
        if let Some(chat_id) = *self.state.saved_messages_chat_id.read().await {
            return Ok(chat_id);
        }
        
        // First get the current user ID
        let user_id = self.get_me().await?;
        
        // Create/get the private chat with ourselves (Saved Messages)
        // This returns the chat object with the proper chat ID
        let chat_result = functions::create_private_chat(user_id, false, self.client_id)
            .await
            .map_err(|e| anyhow!("Failed to create Saved Messages chat: {:?}", e))?;
        
        // Extract chat ID from the enum
        let chat_id = match chat_result {
            ChatEnum::Chat(chat) => chat.id,
        };
        info!("Saved Messages chat ID: {}", chat_id);
        
        *self.state.saved_messages_chat_id.write().await = Some(chat_id);
        
        Ok(chat_id)
    }

    /// Search messages in a chat with filter
    pub async fn search_chat_messages(
        &self,
        chat_id: i64,
        query: &str,
        from_message_id: i64,
        limit: i32,
        filter: Option<SearchMessagesFilter>,
    ) -> Result<Vec<Message>> {
        let result = functions::search_chat_messages(
            chat_id,
            query.to_string(),
            None, // sender_id
            from_message_id,
            0, // offset
            limit,
            filter,
            0, // message_thread_id
            0, // saved_messages_topic_id
            self.client_id,
        )
        .await
        .map_err(|e| anyhow!("Failed to search messages: {:?}", e))?;
        
        // Extract messages from FoundChatMessages
        match result {
            tdlib_rs::enums::FoundChatMessages::FoundChatMessages(found) => {
                Ok(found.messages)
            }
        }
    }

    /// Download a file with offset and limit
    pub async fn download_file(
        &self,
        file_id: i32,
        offset: i64,
        limit: i64,
        synchronous: bool,
    ) -> Result<TdFileInfo> {
        let result = functions::download_file(
            file_id,
            32, // priority (highest)
            offset,
            limit,
            synchronous,
            self.client_id,
        )
        .await
        .map_err(|e| anyhow!("Failed to download file: {:?}", e))?;
        
        // Extract File from enum
        match result {
            TdFileEnum::File(file) => Ok(TdFileInfo {
                id: file.id,
                expected_size: file.expected_size,
                local_path: if file.local.path.is_empty() { 
                    None 
                } else { 
                    Some(file.local.path) 
                },
                is_downloading_completed: file.local.is_downloading_completed,
                remote_unique_id: file.remote.unique_id,
            }),
        }
    }

    /// Cancel file download
    pub async fn cancel_download(&self, file_id: i32) -> Result<()> {
        functions::cancel_download_file(
            file_id,
            false, // only_if_pending
            self.client_id,
        )
        .await
        .map_err(|e| anyhow!("Failed to cancel download: {:?}", e))?;
        
        Ok(())
    }

    /// Get TDLib client ID
    pub fn client_id(&self) -> i32 {
        self.client_id
    }
}
