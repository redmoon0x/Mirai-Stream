//! Structured errors returned by Tauri commands.
//!
//! Every command now returns `Result<T, AppError>`, which Tauri serialises into
//! `{ "code": "...", "message": "...", ... }` so the frontend can branch on the
//! failure kind instead of parsing strings.

use grammers_client::InvocationError;

/// All failures that can cross the Tauri boundary.
#[derive(Debug, PartialEq, Clone, thiserror::Error)]
pub enum AppError {
    #[error("Client not initialized")]
    NotInitialized,

    #[error("{0}")]
    AuthRequired(String),

    #[error("Flood wait: {seconds} seconds")]
    FloodWait { seconds: u32 },

    #[error("Stale file reference: {0}")]
    StaleFileReference(String),

    #[error("{0}")]
    NotFound(String),

    #[error("{0}")]
    Network(String),

    #[error("{0}")]
    Telegram(String),

    #[error("{0}")]
    Io(String),

    #[error("{0}")]
    InvalidInput(String),

    #[error("Download cancelled")]
    Cancelled,
}

impl AppError {
    /// Stable machine-readable code sent to the frontend.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotInitialized => "NOT_INITIALIZED",
            Self::AuthRequired(_) => "AUTH_REQUIRED",
            Self::FloodWait { .. } => "FLOOD_WAIT",
            Self::StaleFileReference(_) => "STALE_FILE_REFERENCE",
            Self::NotFound(_) => "NOT_FOUND",
            Self::Network(_) => "NETWORK",
            Self::Telegram(_) => "TELEGRAM",
            Self::Io(_) => "IO",
            Self::InvalidInput(_) => "INVALID_INPUT",
            Self::Cancelled => "CANCELLED",
        }
    }

    /// Map a grammers invocation failure, surfacing flood waits and stale file
    /// references as their own variants.
    pub fn from_invocation(err: InvocationError) -> Self {
        Self::from_invocation_with_prefix(err, "")
    }

    /// Same as [`AppError::from_invocation`], but keeps a context prefix on the
    /// plain Telegram/network variants.
    pub fn from_invocation_with_prefix(err: InvocationError, prefix: &str) -> Self {
        if let Some(seconds) = crate::telegram::flood_wait_secs(&err) {
            return Self::FloodWait { seconds };
        }
        if crate::telegram::is_stale_file_reference(&err) {
            return Self::StaleFileReference(err.to_string());
        }
        let message = format!("{}{}", prefix, err);
        // The session was revoked from another device, expired, or the account
        // is gone: nothing but a fresh login recovers, so the UI must go there.
        if err.is("AUTH_KEY_UNREGISTERED")
            || err.is("AUTH_KEY_INVALID")
            || err.is("SESSION_REVOKED")
            || err.is("SESSION_EXPIRED")
            || err.is("USER_DEACTIVATED*")
        {
            return Self::AuthRequired(message);
        }
        match &err {
            InvocationError::Rpc(_) => Self::Telegram(message),
            InvocationError::Io(_)
            | InvocationError::Transport(_)
            | InvocationError::Session(_)
            | InvocationError::Deserialize(_)
            | InvocationError::Dropped(_)
            | InvocationError::InvalidDc
            | InvocationError::Authentication(_) => Self::Network(message),
        }
    }
}

impl From<InvocationError> for AppError {
    fn from(err: InvocationError) -> Self {
        Self::from_invocation(err)
    }
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err.to_string())
    }
}

impl serde::Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeMap;

        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("code", self.code())?;
        map.serialize_entry("message", &self.to_string())?;
        if let Self::FloodWait { seconds } = self {
            map.serialize_entry("seconds", seconds)?;
        }
        map.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grammers_mtsender::RpcError;
    use grammers_tl_types as tl;

    fn server_error(message: &str) -> InvocationError {
        InvocationError::Rpc(RpcError::from(tl::types::RpcError {
            error_code: 400,
            error_message: message.to_string(),
        }))
    }

    #[test]
    fn serializes_code_and_message() {
        let value = serde_json::to_value(AppError::NotFound("Message not found".into())).unwrap();
        assert_eq!(value["code"], "NOT_FOUND");
        assert_eq!(value["message"], "Message not found");
    }

    #[test]
    fn flood_wait_carries_seconds() {
        let value =
            serde_json::to_value(AppError::FloodWait { seconds: 31 }).unwrap();
        assert_eq!(value["code"], "FLOOD_WAIT");
        assert_eq!(value["seconds"], 31);
        assert!(value["message"].as_str().unwrap().contains("31"));
    }

    #[test]
    fn invocation_errors_map_to_typed_variants() {
        assert_eq!(
            AppError::from(server_error("FLOOD_WAIT_31")),
            AppError::FloodWait { seconds: 31 }
        );
        assert!(matches!(
            AppError::from(server_error("FILE_REFERENCE_EXPIRED")),
            AppError::StaleFileReference(_)
        ));
        assert!(matches!(
            AppError::from(server_error("CHAT_PRIVATE")),
            AppError::Telegram(_)
        ));
        assert!(matches!(
            AppError::from(server_error("AUTH_KEY_UNREGISTERED")),
            AppError::AuthRequired(_)
        ));
        assert!(matches!(
            AppError::from(server_error("SESSION_REVOKED")),
            AppError::AuthRequired(_)
        ));

        let read = InvocationError::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "reset",
        ));
        assert!(matches!(AppError::from(read), AppError::Network(_)));
    }
}
