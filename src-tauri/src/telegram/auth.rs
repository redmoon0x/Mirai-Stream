use super::TelegramClient;
use crate::error::AppError;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use grammers_client::client::{LoginToken, PasswordToken};
use grammers_client::peer::User;
use grammers_client::{Client, SignInError};
use grammers_session::types::{PeerInfo, UpdateState, UpdatesState};
use grammers_session::Session as _;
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

fn io_err(err: impl std::fmt::Display) -> AppError {
    AppError::Io(err.to_string())
}

impl TelegramClient {
    pub async fn send_code(&self, phone: String) -> Result<AuthState, AppError> {
        let client = self.client_snapshot()?;
        let (_, api_hash) = Self::api_credentials()?;

        match client.request_login_code(&phone, &api_hash).await {
            Ok(token) => {
                *self.login.write().await = LoginPhase::AwaitingCode { phone, token };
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
        let session = self.session_arc()?;
        session
            .set_home_dc_id(dc_id)
            .await
            .map_err(io_err)?;

        // Mirror what Client::complete_login does for phone/password sign in:
        // cache the self peer (with its auth hash) so subsequent requests can
        // address Saved Messages, and seed update state.
        let user = User::from_raw(&client, auth.user);
        let user_id = user
            .id()
            .bare_id()
            .ok_or_else(|| AppError::Telegram("Signed-in user has no id".into()))?;
        let auth_hash = match user.to_ref().await {
            Ok(Some(peer_ref)) => Some(peer_ref.auth),
            _ => None,
        };
        if let Err(e) = session
            .cache_peer(PeerInfo::User {
                id: user_id,
                auth: auth_hash,
                bot: Some(user.is_bot()),
                is_self: Some(true),
            })
            .await
        {
            warn!("Failed to cache signed-in user peer: {}", e);
        }

        if let Ok(tl::enums::updates::State::State(state)) =
            client.invoke(&tl::functions::updates::GetState {}).await
        {
            let _ = session
                .set_update_state(UpdateState::All(UpdatesState {
                    pts: state.pts,
                    qts: state.qts,
                    date: state.date,
                    seq: state.seq,
                    channels: Vec::new(),
                }))
                .await;
        }

        *self.login.write().await = LoginPhase::Idle;
        *self.cached_me.write().await = None;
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
        let client = self.client_snapshot()?;
        let (api_id, api_hash) = Self::api_credentials()?;
        let result = client
            .invoke(&tl::functions::auth::ExportLoginToken {
                api_id,
                api_hash,
                except_ids: Vec::new(),
            })
            .await
            .map_err(AppError::from)?;

        match result {
            tl::enums::auth::LoginToken::Token(token) => {
                let dc_id = self.login.read().await.qr_dc_id();
                *self.login.write().await = LoginPhase::AwaitingQr { dc_id };
                Self::qr_scan_state(token)
            }
            tl::enums::auth::LoginToken::Success(success) => {
                let dc_id = self.login.read().await.qr_dc_id();
                self.finish_qr_login(client, success.authorization, dc_id)
                    .await
            }
            tl::enums::auth::LoginToken::MigrateTo(migrate) => {
                self.import_qr_token(client, migrate.dc_id, migrate.token)
                    .await
            }
        }
    }

    async fn import_qr_token(
        &self,
        client: Client,
        dc_id: i32,
        token: Vec<u8>,
    ) -> Result<QrAuthState, AppError> {
        *self.login.write().await = LoginPhase::AwaitingQr { dc_id };
        let session = self.session_arc()?;
        // Subsequent invokes (including token polling) must target the migrated
        // datacenter; the pool creates its connection on demand.
        session
            .set_home_dc_id(dc_id)
            .await
            .map_err(io_err)?;

        let result = client
            .invoke(&tl::functions::auth::ImportLoginToken { token })
            .await
            .map_err(AppError::from)?;
        match result {
            tl::enums::auth::LoginToken::Token(token) => Self::qr_scan_state(token),
            tl::enums::auth::LoginToken::Success(success) => {
                self.finish_qr_login(client, success.authorization, dc_id)
                    .await
            }
            tl::enums::auth::LoginToken::MigrateTo(_) => Err(AppError::Telegram(
                "Telegram requested an unexpected second data-center migration".into(),
            )),
        }
    }

    pub async fn sign_in(&self, code: String) -> Result<AuthState, AppError> {
        let client = self.client_snapshot()?;

        // Hold the phase lock during the async call so a concurrent login step
        // cannot move the flow out from under us.
        let mut phase = self.login.write().await;
        let token = phase.code_token()?;

        let result = client.sign_in(token, &code).await;
        match result {
            Ok(_) => {
                *phase = LoginPhase::Idle;
                drop(phase);
                *self.cached_me.write().await = None;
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
            Err(SignInError::InvalidCode) => Ok(AuthState {
                success: false,
                step: "code".to_string(),
                error: Some("Invalid login code".to_string()),
            }),
            Err(SignInError::SignUpRequired) => Ok(AuthState {
                success: false,
                step: "code".to_string(),
                error: Some(
                    "This account must be created in the official Telegram app first"
                        .to_string(),
                ),
            }),
            Err(e) => Ok(AuthState {
                success: false,
                step: "code".to_string(),
                error: Some(e.to_string()),
            }),
        }
    }

    pub async fn check_password(&self, password: String) -> Result<AuthState, AppError> {
        let client = self.client_snapshot()?;

        let mut phase = self.login.write().await;
        let token = match std::mem::replace(&mut *phase, LoginPhase::Idle) {
            LoginPhase::AwaitingPassword(token) => *token,
            other => {
                *phase = other;
                return Err(AppError::AuthRequired("No password token".into()));
            }
        };

        match client.check_password(token, &password).await {
            Ok(_) => {
                *phase = LoginPhase::Idle;
                drop(phase);
                *self.cached_me.write().await = None;
                Ok(AuthState {
                    success: true,
                    step: "ready".to_string(),
                    error: None,
                })
            }
            Err(SignInError::InvalidPassword(token)) => {
                *phase = LoginPhase::AwaitingPassword(Box::new(token));
                Ok(AuthState {
                    success: false,
                    step: "password".to_string(),
                    error: Some("Invalid password".to_string()),
                })
            }
            Err(e) => {
                *phase = LoginPhase::Idle;
                Ok(AuthState {
                    success: false,
                    step: "password".to_string(),
                    error: Some(e.to_string()),
                })
            }
        }
    }

    pub async fn logout(&self) -> Result<(), AppError> {
        if let Ok(client) = self.client_snapshot() {
            if client.is_authorized().await.unwrap_or(false) {
                if let Err(e) = client.sign_out().await {
                    warn!("Telegram sign_out failed: {}", e);
                }
            }
            // Do not let a different account inherit this account's update state.
            if let Ok(session) = self.session_arc() {
                let _ = session
                    .set_update_state(UpdateState::All(UpdatesState::default()))
                    .await;
            }
            client.disconnect();
        }

        self.clear_connections();
        *self.login.write().await = LoginPhase::Idle;
        *self.cached_me.write().await = None;
        self.chat_cache.write().await.clear();
        self.peer_directory.clear().await;
        self.thumb_cache.invalidate_all();
        self.message_cache.invalidate_all();
        {
            let mut state = self.sources_state.write().await;
            state.config = None;
            state.message_id = None;
        }
        self.catalog_cache.invalidate_all();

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
        }
        assert_eq!(LoginPhase::Idle.qr_dc_id(), DEFAULT_QR_DC_ID);
        assert_eq!(LoginPhase::AwaitingQr { dc_id: 4 }.qr_dc_id(), 4);
    }
}
