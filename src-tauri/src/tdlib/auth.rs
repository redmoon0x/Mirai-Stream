//! Authentication state management
//! Handles the TDLib authorization state machine

use serde::{Deserialize, Serialize};

/// Authentication states for the TDLib auth flow
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type")]
pub enum AuthState {
    /// Initial state before any auth action
    Initial,
    
    /// Waiting for phone number input
    WaitPhoneNumber,
    
    /// Waiting for SMS/Telegram code
    WaitCode,
    
    /// Waiting for 2FA password (if enabled)
    WaitPassword {
        hint: String,
    },
    
    /// Successfully authenticated and ready
    Ready,
    
    /// Logged out or session expired
    LoggedOut,
    
    /// Error during authentication
    Error {
        message: String,
    },
}

impl AuthState {
    /// Check if user is fully authenticated
    pub fn is_ready(&self) -> bool {
        matches!(self, AuthState::Ready)
    }

    /// Check if auth flow is in progress
    pub fn is_in_progress(&self) -> bool {
        matches!(
            self,
            AuthState::WaitPhoneNumber | AuthState::WaitCode | AuthState::WaitPassword { .. }
        )
    }

    /// Get human-readable status message
    pub fn status_message(&self) -> &str {
        match self {
            AuthState::Initial => "Initializing...",
            AuthState::WaitPhoneNumber => "Enter your phone number",
            AuthState::WaitCode => "Enter the verification code",
            AuthState::WaitPassword { .. } => "Enter your 2FA password",
            AuthState::Ready => "Connected",
            AuthState::LoggedOut => "Logged out",
            AuthState::Error { message } => message,
        }
    }
}

impl Default for AuthState {
    fn default() -> Self {
        AuthState::Initial
    }
}
