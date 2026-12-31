use super::TelegramClient;
use crate::error::AppError;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use grammers_client::client::{LoginToken, PasswordToken};
use grammers_client::peer::User;
use grammers_client::{Client, InvocationError, SignInError};
use grammers_session::types::{PeerInfo, UpdateState, UpdatesState};
use grammers_session::Session as _;
use grammers_tl_types as tl;
use qrcode::{render::svg, QrCode};
use tracing::{info, warn};

/// Interactive login phase. QR polling in `Idle` needs no local token or DC.
pub(super) enum LoginPhase {
    Idle,
    AwaitingCode {
        #[allow(dead_code)]
        phone: String,
        token: LoginToken,
    },
    AwaitingPassword(Option<Box<PasswordToken>>),
    Ready,
}

impl LoginPhase {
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
    pub step: String, // "phone", "code", "password", "ready", "restart"
    pub error: Option<String>,
}

#[derive(serde::Serialize, Debug)]
pub struct QrAuthState {
    pub success: bool,
    pub step: String, // "scan", "password", "ready"
    pub qr_svg: Option<String>,
    // Base64url token. Telegram returns the same token until it expires, so the
    // client compares this to avoid re-rendering an identical QR every poll.
    pub token: Option<String>,
    pub expires: Option<i32>,
    pub error: Option<String>,
}

impl QrAuthState {
    fn without_qr(step: &str, hint: Option<String>) -> Self {
        Self {
            success: true,
            step: step.to_string(),
            qr_svg: None,
            token: None,
            expires: None,
            error: hint,
        }
    }
}

async fn get_password_token(client: &Client) -> Result<PasswordToken, AppError> {
    let password: tl::types::account::Password = client
        .invoke(&tl::functions::account::GetPassword {})
        .await
        .map_err(|error| {
            if needs_session_reset(&error) {
                AppError::AuthRequired("Telegram sign-in expired".into())
            } else {
                AppError::from(error)
            }
        })?
        .into();
    if password.current_algo.is_none() || password.srp_b.is_none() || password.srp_id.is_none() {
        return Err(AppError::AuthRequired(
            "Telegram did not return a password challenge".into(),
        ));
    }
    Ok(PasswordToken::new(password))
}

fn io_err(err: impl std::fmt::Display) -> AppError {
    AppError::Io(err.to_string())
}

/// Whether a login RPC failed because the session's stored authorization key is
/// stale (signed out, revoked elsewhere, or from another account). Recycling
/// the connection without discarding the dead key just retries with the same
/// key forever, which is why QR and phone login could get stuck after logout.
fn needs_session_reset(err: &InvocationError) -> bool {
    err.is("AUTH_KEY_UNREGISTERED")
        || err.is("AUTH_KEY_INVALID")
        || err.is("AUTH_KEY_DUPLICATED")
        || err.is("AUTH_KEY_PERM_EMPTY")
        || err.is("SESSION_REVOKED")
        || err.is("SESSION_EXPIRED")
        || err.is("USER_DEACTIVATED*")
        || matches!(err, InvocationError::Deserialize(_))
        || format!("{:?}", err).contains("BadStatus")
}

impl TelegramClient {
    /// Drop every stored datacenter auth key and rebuild the connection pool.
    ///
    /// Grammers reuses the auth key stored in the session when connecting; a key
    /// that Telegram invalidated (sign-out, revoked session, migrated account)
    /// makes every request fail at the transport layer. Clearing the keys forces
    /// a fresh key exchange so the login methods can work again.
    async fn reset_session_for_login(&self, phase: &mut LoginPhase) -> Result<(), AppError> {
        if let Ok(session) = self.session_arc() {
            for dc_id in 1..=5 {
                if let Ok(Some(mut option)) = session.dc_option(dc_id) {
                    if option.auth_key.is_some() {
                        option.auth_key = None;
                        if let Err(e) = session.set_dc_option(&option).await {
                            warn!("Failed to clear auth key for DC {}: {}", dc_id, e);
                        }
                    }
                }
            }
            let _ = session
                .set_update_state(UpdateState::All(UpdatesState::default()))
                .await;
        }
        self.clear_connections();
        *phase = LoginPhase::Idle;
        *self.cached_me.write().await = None;
        self.chat_cache.write().await.clear();
        self.peer_directory.clear().await;
        self.init().await
    }

    pub async fn send_code(&self, phone: String) -> Result<AuthState, AppError> {
        let (_, api_hash) = Self::api_credentials()?;
        let mut reset_attempted = false;

        loop {
            let mut phase = self.login.write().await;
            let client = self.client_snapshot()?;
            if matches!(*phase, LoginPhase::Ready) {
                if client.is_authorized().await? {
                    return Ok(AuthState {
                        success: true,
                        step: "ready".to_string(),
                        error: None,
                    });
                }
                *phase = LoginPhase::Idle;
            }
            match client.request_login_code(&phone, &api_hash).await {
                Ok(token) => {
                    *phase = LoginPhase::AwaitingCode { phone, token };
                    return Ok(AuthState {
                        success: true,
                        step: "code".to_string(),
                        error: None,
                    });
                }
                Err(e) if !reset_attempted && needs_session_reset(&e) => {
                    reset_attempted = true;
                    warn!("Resetting Telegram session before requesting code");
                    self.reset_session_for_login(&mut phase).await?;
                }
                Err(e) => {
                    return Ok(AuthState {
                        success: false,
                        step: "phone".to_string(),
                        error: Some(e.to_string()),
                    })
                }
            }
        }
    }

    fn qr_scan_state(token: tl::types::auth::LoginToken) -> Result<QrAuthState, AppError> {
        let encoded = URL_SAFE_NO_PAD.encode(&token.token);
        let url = format!("tg://login?token={}", encoded);
        let code =
            QrCode::new(url.as_bytes()).map_err(|e| AppError::InvalidInput(e.to_string()))?;
        let svg = code
            .render::<svg::Color>()
            .min_dimensions(300, 300)
            .dark_color(svg::Color("#000000"))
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
        phase: &mut LoginPhase,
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

        self.mark_login_ready(phase).await;
        Ok(QrAuthState::without_qr("ready", None))
    }

    async fn mark_login_ready(&self, phase: &mut LoginPhase) {
        *phase = LoginPhase::Ready;
        *self.cached_me.write().await = None;
        self.start_updates();
    }

    pub async fn start_qr_login(&self, switch_from_phone: bool) -> Result<QrAuthState, AppError> {
        use tl::enums::auth::LoginToken as QrToken;

        let mut reset_attempted = false;
        loop {
            let mut phase = self.login.write().await;
            match &*phase {
                LoginPhase::AwaitingCode { .. } if !switch_from_phone => {
                    return Err(AppError::AuthRequired("Phone login is in progress".into()));
                }
                LoginPhase::AwaitingCode { .. } => *phase = LoginPhase::Idle,
                LoginPhase::AwaitingPassword(token) => {
                    let hint = token
                        .as_deref()
                        .and_then(PasswordToken::hint)
                        .map(str::to_owned);
                    return Ok(QrAuthState::without_qr("password", hint));
                }
                _ => {}
            }

            let client = self.client_snapshot()?;
            if matches!(*phase, LoginPhase::Ready) {
                if client.is_authorized().await? {
                    return Ok(QrAuthState::without_qr("ready", None));
                }
                *phase = LoginPhase::Idle;
            }
            let (api_id, api_hash) = Self::api_credentials()?;
            let exported = client
                .invoke(&tl::functions::auth::ExportLoginToken {
                    api_id,
                    api_hash,
                    except_ids: Vec::new(),
                })
                .await;
            let (result, imported) = match exported {
                Ok(QrToken::MigrateTo(migrate)) => {
                    // Import and any password challenge must use the migrated home DC.
                    self.session_arc()?
                        .set_home_dc_id(migrate.dc_id)
                        .await
                        .map_err(io_err)?;
                    let result = client
                        .invoke(&tl::functions::auth::ImportLoginToken {
                            token: migrate.token,
                        })
                        .await;
                    (result, true)
                }
                result => (result, false),
            };

            return match result {
                Ok(QrToken::Token(token)) => Self::qr_scan_state(token),
                Ok(QrToken::Success(success)) => {
                    self.finish_qr_login(client, success.authorization, &mut phase)
                        .await
                }
                Ok(QrToken::MigrateTo(_)) => Err(AppError::Telegram(
                    "Telegram requested an unexpected second data-center migration".into(),
                )),
                Err(e) if e.is("SESSION_PASSWORD_NEEDED") => {
                    *phase = LoginPhase::AwaitingPassword(None);
                    match get_password_token(&client).await {
                        Ok(token) => {
                            let hint = token.hint().map(str::to_owned);
                            *phase = LoginPhase::AwaitingPassword(Some(Box::new(token)));
                            Ok(QrAuthState::without_qr("password", hint))
                        }
                        Err(error @ AppError::AuthRequired(_)) => {
                            self.reset_session_for_login(&mut phase).await?;
                            if reset_attempted {
                                return Err(error);
                            }
                            reset_attempted = true;
                            continue;
                        }
                        Err(_) => Ok(QrAuthState::without_qr("password", None)),
                    }
                }
                Err(e) if (imported || !reset_attempted) && needs_session_reset(&e) => {
                    warn!("Resetting Telegram session before QR login");
                    self.reset_session_for_login(&mut phase).await?;
                    if imported {
                        return Err(AppError::from_invocation_with_prefix(
                            e,
                            "QR login failed, please scan again: ",
                        ));
                    }
                    reset_attempted = true;
                    continue;
                }
                Err(e) => Err(AppError::from(e)),
            };
        }
    }

    pub async fn sign_in(&self, code: String) -> Result<AuthState, AppError> {
        let mut phase = self.login.write().await;
        let client = self.client_snapshot()?;
        let token = phase.code_token()?;

        let result = client.sign_in(token, &code).await;
        match result {
            Ok(_) => {
                self.mark_login_ready(&mut phase).await;
                Ok(AuthState {
                    success: true,
                    step: "ready".to_string(),
                    error: None,
                })
            }
            Err(SignInError::PasswordRequired(token)) => {
                let hint = token.hint().map(str::to_owned);
                *phase = LoginPhase::AwaitingPassword(Some(Box::new(token)));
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
                    "This account must be created in the official Telegram app first".to_string(),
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
        let mut phase = self.login.write().await;
        let client = self.client_snapshot()?;
        let LoginPhase::AwaitingPassword(pending) = &mut *phase else {
            return Err(AppError::AuthRequired("No password token".into()));
        };

        let result = match pending.take() {
            Some(token) => client.check_password(*token, &password).await.map(|_| ()),
            // The last attempt may have reached Telegram even if its response failed.
            None => match client.is_authorized().await {
                Ok(true) => Ok(()),
                Ok(false) => match get_password_token(&client).await {
                    Ok(token) => client.check_password(token, &password).await.map(|_| ()),
                    Err(AppError::AuthRequired(_)) => {
                        return self.restart_expired_login(&mut phase).await;
                    }
                    Err(error) => return Err(error),
                },
                Err(error) => Err(SignInError::Other(error)),
            },
        };
        match result {
            Ok(()) => {
                self.mark_login_ready(&mut phase).await;
                Ok(AuthState {
                    success: true,
                    step: "ready".to_string(),
                    error: None,
                })
            }
            Err(SignInError::InvalidPassword(token)) => {
                *pending = Some(Box::new(token));
                Ok(AuthState {
                    success: false,
                    step: "password".to_string(),
                    error: Some("Invalid password".to_string()),
                })
            }
            Err(SignInError::Other(error)) if needs_session_reset(&error) => {
                self.restart_expired_login(&mut phase).await
            }
            Err(e) => Ok(AuthState {
                success: false,
                step: "password".to_string(),
                error: Some(format!("Could not verify password. Try again. {}", e)),
            }),
        }
    }

    async fn restart_expired_login(&self, phase: &mut LoginPhase) -> Result<AuthState, AppError> {
        self.reset_session_for_login(phase).await?;
        Ok(AuthState {
            success: false,
            step: "restart".to_string(),
            error: Some("Your Telegram sign-in expired. Scan the new QR code to try again.".into()),
        })
    }

    pub async fn logout(&self) -> Result<(), AppError> {
        let mut phase = self.login.write().await;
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
        }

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

        // Drop the signed-out auth keys too; Telegram invalidates them during
        // logOut, and keeping them would make the next login fail.
        info!("Signed out; resetting Telegram session for login");
        self.reset_session_for_login(&mut phase).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_phase_rejects_wrong_step() {
        for phase in [LoginPhase::Idle, LoginPhase::AwaitingPassword(None)] {
            assert!(matches!(
                phase.code_token(),
                Err(AppError::AuthRequired(message)) if message.contains("No login token")
            ));
        }
    }

    #[tokio::test]
    async fn qr_poll_reports_the_pending_password_step_without_exporting_another_token() {
        let client = TelegramClient::new(std::env::temp_dir());
        for hint in [None, Some("test hint".to_owned())] {
            let token = PasswordToken::new(tl::types::account::Password {
                has_recovery: false,
                has_secure_values: false,
                has_password: false,
                current_algo: None,
                srp_b: None,
                srp_id: None,
                hint: hint.clone(),
                email_unconfirmed_pattern: None,
                new_algo: tl::enums::PasswordKdfAlgo::Unknown,
                new_secure_algo: tl::enums::SecurePasswordKdfAlgo::Unknown,
                secure_random: Vec::new(),
                pending_reset_date: None,
                login_email_pattern: None,
            });
            *client.login.write().await = LoginPhase::AwaitingPassword(Some(Box::new(token)));
            for _ in 0..2 {
                let response = client.start_qr_login(false).await.unwrap();
                assert_eq!(
                    serde_json::to_value(response).unwrap(),
                    serde_json::json!({
                        "success": true,
                        "step": "password",
                        "qr_svg": null,
                        "token": null,
                        "expires": null,
                        "error": hint,
                    })
                );
            }
        }
    }

    #[test]
    fn stale_auth_keys_trigger_a_session_reset() {
        use grammers_mtsender::RpcError;
        let rpc = |message: &str| {
            InvocationError::Rpc(RpcError::from(tl::types::RpcError {
                error_code: 401,
                error_message: message.to_string(),
            }))
        };
        assert!(needs_session_reset(&rpc("AUTH_KEY_UNREGISTERED")));
        assert!(needs_session_reset(&rpc("AUTH_KEY_INVALID")));
        assert!(needs_session_reset(&rpc("SESSION_REVOKED")));
        assert!(needs_session_reset(&rpc("SESSION_EXPIRED")));
        assert!(!needs_session_reset(&rpc("SESSION_PASSWORD_NEEDED")));
        assert!(!needs_session_reset(&rpc("PHONE_CODE_INVALID")));
        assert!(!needs_session_reset(&rpc("FLOOD_WAIT_10")));
    }
}
