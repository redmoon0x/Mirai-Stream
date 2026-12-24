use super::TelegramClient;
use crate::error::AppError;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use grammers_client::types::{LoginToken, PasswordToken};
use grammers_client::{Client, Config, InitParams, SignInError};
use grammers_session::Session;
use grammers_tl_types as tl;
use qrcode::{render::svg, QrCode};
use tracing::warn;

/// Episode of the interactive login flow. One enum keeps impossible
/// combinations out of the client: a code token without its phone, a password
/// token while still waiting for a code, or a QR data-centre id mid-password.
pub(super) enum LoginPhase {
    Idle,
    AwaitingCode {
        #[allow(dead_code)]
        phone: String,
        token: LoginToken,
    },
    AwaitingPassword(Box<PasswordToken>),
    AwaitingQr { dc_id: i32 },
}

/// Telegram's default data-centre when a QR login has not migrated yet.
const DEFAULT_QR_DC_ID: i32 = 2;

impl LoginPhase {
    fn qr_dc_id(&self) -> i32 {
        match self {
            LoginPhase::AwaitingQr { dc_id } => *dc_id,
            _ => DEFAULT_QR_DC_ID,
        }
    }

    fn code_token(&self) -> Result<&LoginToken, AppError> {
        match self {
            LoginPhase::AwaitingCode { token, .. } => Ok(token),
            _ => Err(AppError::AuthRequired(
                "No login token (restart auth)".into(),
            )),
        }
    }

    fn password_token(&self) -> Result<&PasswordToken, AppError> {
        match self {
            LoginPhase::AwaitingPassword(token) => Ok(token.as_ref()),
            _ => Err(AppError::AuthRequired("No password token".into())),
        }
    }
}

#[derive(serde::Serialize, Debug)]
pub struct AuthState {
    pub success: bool,
    pub step: String, // "phone", "code", "password", "ready"
    pub error: Option<String>,
}

#[derive(serde::Serialize, Debug)]
pub struct QrAuthState {
    pub success: bool,
    pub step: String, // "scan", "waiting", "ready"
    pub qr_svg: Option<String>,
    // Base64url token. Telegram returns the same token until it expires, so the
    // client compares this to avoid re-rendering an identical QR every poll.
    pub token: Option<String>,
    pub expires: Option<i32>,
    pub error: Option<String>,
}

impl TelegramClient {
    pub async fn send_code(&self, phone: String) -> Result<AuthState, AppError> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        match client.request_login_code(&phone).await {
            Ok(token) => {
                *self.login.write().await = LoginPhase::AwaitingCode {
                    phone,
                    token,
                };
                Ok(AuthState {
                    success: true,
                    step: "code".to_string(),
                    error: None,
                })
            }
            Err(e) => Ok(AuthState {
                success: false,
                step: "phone".to_string(),
                error: Some(e.to_string()),
            }),
        }
    }

    fn qr_scan_state(token: tl::types::auth::LoginToken) -> Result<QrAuthState, AppError> {
        let encoded = URL_SAFE_NO_PAD.encode(&token.token);
        let url = format!("tg://login?token={}", encoded);
        let code = QrCode::new(url.as_bytes()).map_err(|e| AppError::InvalidInput(e.to_string()))?;
        let svg = code
            .render::<svg::Color>()
            .min_dimensions(240, 240)
            .dark_color(svg::Color("#111318"))
            .light_color(svg::Color("#ffffff"))
            .build();
        Ok(QrAuthState {
            success: true,
            step: "scan".to_string(),
            qr_svg: Some(svg),
            token: Some(encoded),
            expires: Some(token.expires),
            error: None,
        })
    }

    async fn finish_qr_login(
        &self,
        client: Client,
        authorization: tl::enums::auth::Authorization,
        dc_id: i32,
    ) -> Result<QrAuthState, AppError> {
        let auth = match authorization {
            tl::enums::auth::Authorization::Authorization(auth) => auth,
            tl::enums::auth::Authorization::SignUpRequired(_) => {
                return Err(AppError::AuthRequired(
                    "This account must be created in the official Telegram app first".into(),
                ))
            }
        };
        let is_bot = matches!(&auth.user, tl::enums::User::User(user) if user.bot);
        client.session().set_user(auth.user.id(), dc_id, is_bot);
        *self.client.write().await = Some(client);
        *self.login.write().await = LoginPhase::Idle;
        self.save_session().await?;
        Ok(QrAuthState {
            success: true,
            step: "ready".to_string(),
            qr_svg: None,
            token: None,
            expires: None,
            error: None,
        })
    }

    pub async fn start_qr_login(&self) -> Result<QrAuthState, AppError> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;
        let (api_id, api_hash) = Self::api_credentials()?;
        let result = client
            .invoke(&tl::functions::auth::ExportLoginToken {
                api_id,
                api_hash,
                except_ids: Vec::new(),
            })
            .await
            .map_err(AppError::from)?;
        drop(client_guard);
        match result {
            tl::enums::auth::LoginToken::Token(token) => {
                let dc_id = self.login.read().await.qr_dc_id();
                *self.login.write().await = LoginPhase::AwaitingQr { dc_id };
                Self::qr_scan_state(token)
            }
            tl::enums::auth::LoginToken::Success(success) => {
                let client = self.client.read().await.as_ref().cloned().ok_or(AppError::NotInitialized)?;
                let dc_id = self.login.read().await.qr_dc_id();
                self.finish_qr_login(client, success.authorization, dc_id).await
            }
            tl::enums::auth::LoginToken::MigrateTo(migrate) => {
                self.import_qr_token(migrate.dc_id, migrate.token).await
            }
        }
    }

    async fn import_qr_token(&self, dc_id: i32, token: Vec<u8>) -> Result<QrAuthState, AppError> {
        *self.login.write().await = LoginPhase::AwaitingQr { dc_id };
        let path = self.session_path.read().await.clone().ok_or(AppError::InvalidInput("Session path unavailable".into()))?;
        let session = Session::load_file_or_create(path)?;
        // Grammers 0.7 selects the connection DC from the stored user.
        // A temporary user entry lets us connect to Telegram's requested DC.
        session.set_user(0, dc_id, false);
        let (api_id, api_hash) = Self::api_credentials()?;
        let client = Client::connect(Config {
            session,
            api_id,
            api_hash,
            params: InitParams::default(),
        })
        .await
        .map_err(|e| AppError::Network(e.to_string()))?;
        let result = client
            .invoke(&tl::functions::auth::ImportLoginToken { token })
            .await
            .map_err(AppError::from)?;
        match result {
            tl::enums::auth::LoginToken::Token(token) => {
                *self.client.write().await = Some(client);
                Self::qr_scan_state(token)
            }
            tl::enums::auth::LoginToken::Success(success) => {
                self.finish_qr_login(client, success.authorization, dc_id).await
            }
            tl::enums::auth::LoginToken::MigrateTo(_) => {
                Err(AppError::Telegram("Telegram requested an unexpected second data-center migration".into()))
            }
        }
    }

    pub async fn sign_in(&self, code: String) -> Result<AuthState, AppError> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        // Hold the phase lock during the async call so a concurrent login step
        // cannot move the flow out from under us.
        let mut phase = self.login.write().await;
        let token = phase.code_token()?;

        match client.sign_in(token, &code).await {
            Ok(_) => {
                *phase = LoginPhase::Idle;
                // Drop locks before saving session
                drop(phase);
                drop(client_guard);
                // Save session after successful sign-in
                if let Err(e) = self.save_session().await {
                    warn!("Failed to save session: {}", e);
                }
                Ok(AuthState {
                    success: true,
                    step: "ready".to_string(),
                    error: None,
                })
            }
            Err(SignInError::PasswordRequired(token)) => {
                let hint = token.hint().map(|s| s.to_string());
                *phase = LoginPhase::AwaitingPassword(Box::new(token));
                Ok(AuthState {
                    success: true,
                    step: "password".to_string(),
                    error: hint,
                })
            }
            Err(e) => Ok(AuthState {
                success: false,
                step: "code".to_string(),
                error: Some(e.to_string()),
            }),
        }
    }

    pub async fn check_password(&self, password: String) -> Result<AuthState, AppError> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        let mut phase = self.login.write().await;
        let token = phase.password_token()?;

        // Clone the token as required
        match client.check_password(token.clone(), &password).await {
            Ok(_) => {
                *phase = LoginPhase::Idle;
                // Drop locks before saving session
                drop(phase);
                drop(client_guard);
                // Save session after successful 2FA
                if let Err(e) = self.save_session().await {
                    warn!("Failed to save session: {}", e);
                }
                Ok(AuthState {
                    success: true,
                    step: "ready".to_string(),
                    error: None,
                })
            }
            Err(e) => Ok(AuthState {
                success: false,
                step: "password".to_string(),
                error: Some(e.to_string()),
            }),
        }
    }

    pub async fn logout(&self) -> Result<(), AppError> {
        let client = {
            let guard = self.client.read().await;
            guard.as_ref().cloned()
        };

        if let Some(client) = client {
            if client.is_authorized().await? {
                client.sign_out().await?;
            }
        }

        if let Some(path) = self.session_path.read().await.clone() {
            if path.exists() {
                std::fs::remove_file(&path)
                    .map_err(|e| AppError::Io(format!("Failed to remove session file: {}", e)))?;
            }
        }

        *self.client.write().await = None;
        *self.login.write().await = LoginPhase::Idle;
        *self.cached_me.write().await = None;
        self.chat_cache.write().await.clear();
        self.thumb_cache.write().await.clear();
        let (order, map) = &mut *self.message_cache.write().await;
        order.clear();
        map.clear();

        self.init().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_phase_rejects_wrong_step() {
        for phase in [LoginPhase::Idle, LoginPhase::AwaitingQr { dc_id: 5 }] {
            assert!(matches!(
                phase.code_token(),
                Err(AppError::AuthRequired(message)) if message.contains("No login token")
            ));
            assert!(matches!(
                phase.password_token(),
                Err(AppError::AuthRequired(message)) if message.contains("No password token")
            ));
        }
        assert_eq!(LoginPhase::Idle.qr_dc_id(), DEFAULT_QR_DC_ID);
        assert_eq!(LoginPhase::AwaitingQr { dc_id: 4 }.qr_dc_id(), 4);
    }
}
