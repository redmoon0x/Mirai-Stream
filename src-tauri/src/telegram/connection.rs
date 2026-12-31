use super::{media_file, MediaFile};
use crate::error::AppError;
use arc_swap::ArcSwapOption;
use grammers_client::client::ClientConfiguration;
use grammers_client::media::Media;
use grammers_client::sender::{
    ConnectionParams, RetryContext, RetryPolicy, SenderPool, UpdatesConfiguration,
};
use grammers_client::update::Update;
use grammers_client::{Client, InvocationError};
use grammers_session::storages::SqliteSession;
use grammers_session::types::{DcOption, PeerInfo};
use grammers_session::updates::UpdatesLike;
use grammers_session::{Session as _, SessionData};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddrV4, SocketAddrV6};
use std::num::NonZeroUsize;
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio::task::AbortHandle;
use tracing::{info, warn};

const SESSION_DB_FILE: &str = "teledrive.db";
const LEGACY_SESSION_FILE: &str = "teledrive.session";
const FLOOD_SLEEP_THRESHOLD_SECS: u32 = 60;
const MAX_TRANSIENT_RETRIES: u32 = 6;

pub type NewMediaEvent = (String, MediaFile);

/// Retry policy that keeps the app alive across sleep/Wi-Fi switches.
///
/// grammers 0.12 reconnects on demand and delegates per-request retries to a
/// [`RetryPolicy`]. Flood waits under the threshold are slept out; transient
/// transport/IO failures back off exponentially and then surface to the caller
/// (which has its own retry layer).
struct AppRetryPolicy {
    max_backoff: Duration,
}

impl Default for AppRetryPolicy {
    fn default() -> Self {
        Self {
            max_backoff: Duration::from_secs(30),
        }
    }
}

impl RetryPolicy for AppRetryPolicy {
    fn should_retry(&self, ctx: &RetryContext) -> ControlFlow<(), Duration> {
        if let Some(secs) = crate::telegram::flood_wait_secs(&ctx.error) {
            if secs <= FLOOD_SLEEP_THRESHOLD_SECS {
                return ControlFlow::Continue(Duration::from_secs(u64::from(secs) + 1));
            }
            return ControlFlow::Break(());
        }
        if let InvocationError::Rpc(rpc) = &ctx.error {
            if rpc.code == 420 {
                if let Some(secs) = rpc.value {
                    if secs <= FLOOD_SLEEP_THRESHOLD_SECS {
                        return ControlFlow::Continue(Duration::from_secs(u64::from(secs) + 1));
                    }
                }
            }
            return ControlFlow::Break(());
        }
        match &ctx.error {
            InvocationError::Io(_) | InvocationError::Transport(_) => {
                let failures = ctx.fail_count.get();
                if failures <= MAX_TRANSIENT_RETRIES {
                    let delay_ms = (500u64 << (failures - 1).min(5))
                        .min(self.max_backoff.as_millis() as u64);
                    ControlFlow::Continue(Duration::from_millis(delay_ms))
                } else {
                    ControlFlow::Break(())
                }
            }
            _ => ControlFlow::Break(()),
        }
    }
}

struct LegacyImport {
    dc_options: Vec<DcOption>,
    home_dc: Option<i32>,
    user: Option<(i64, bool)>,
}

fn parse_legacy_session(path: &Path) -> Result<LegacyImport, String> {
    let legacy = legacy_session::Session::load_file(path).map_err(|e| e.to_string())?;
    let defaults = SessionData::default().dc_options;

    let mut dc_options = Vec::new();
    for dc in legacy.get_dcs() {
        let default = defaults.get(&dc.id);
        let port = u16::try_from(dc.port)
            .ok()
            .or_else(|| default.map(|d| d.ipv4.port()))
            .unwrap_or(443);
        let ipv4 = dc
            .ipv4
            .map(|v| SocketAddrV4::new(Ipv4Addr::from(v as u32), port))
            .or_else(|| default.map(|d| SocketAddrV4::new(*d.ipv4.ip(), port)));
        let ipv6 = dc
            .ipv6
            .map(|bytes| SocketAddrV6::new(Ipv6Addr::from(bytes), port, 0, 0))
            .or_else(|| default.map(|d| SocketAddrV6::new(*d.ipv6.ip(), port, 0, 0)));
        let (Some(ipv4), Some(ipv6)) = (ipv4, ipv6) else {
            continue;
        };
        let auth_key = dc.auth.and_then(|bytes| <[u8; 256]>::try_from(bytes).ok());
        dc_options.push(DcOption {
            id: dc.id,
            ipv4,
            ipv6,
            auth_key,
        });
    }

    let user = legacy.get_user();
    let home_dc = user
        .as_ref()
        .map(|u| u.dc)
        .filter(|&dc| dc > 0);
    let user = user.map(|u| (u.id, u.bot));

    Ok(LegacyImport {
        dc_options,
        home_dc,
        user,
    })
}

/// Owns the Telegram session, its sender pool and the update stream.
///
/// Everything outside reads a lock-free [`Client`] snapshot; login/logout or a
/// QR data-center migration swaps the snapshot and bumps the generation so the
/// previous update task exits cleanly.
pub struct ConnectionActor {
    client: ArcSwapOption<Client>,
    session: ArcSwapOption<SqliteSession>,
    data_dir: PathBuf,
    new_media_tx: broadcast::Sender<NewMediaEvent>,
    generation: Arc<AtomicU64>,
    pending_updates: Mutex<Option<tokio::sync::mpsc::Receiver<UpdatesLike>>>,
    update_task: Mutex<Option<AbortHandle>>,
}

impl ConnectionActor {
    pub fn new(data_dir: PathBuf) -> Self {
        let (new_media_tx, _) = broadcast::channel(256);
        Self {
            client: ArcSwapOption::empty(),
            session: ArcSwapOption::empty(),
            data_dir,
            new_media_tx,
            generation: Arc::new(AtomicU64::new(0)),
            pending_updates: Mutex::new(None),
            update_task: Mutex::new(None),
        }
    }

    pub fn client(&self) -> Result<Client, AppError> {
        self.client
            .load_full()
            .map(|client| (*client).clone())
            .ok_or(AppError::NotInitialized)
    }

    pub fn session(&self) -> Result<Arc<SqliteSession>, AppError> {
        self.session.load_full().ok_or(AppError::NotInitialized)
    }

    pub fn is_initialized(&self) -> bool {
        self.client.load_full().is_some()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<NewMediaEvent> {
        self.new_media_tx.subscribe()
    }

    /// Drop the current connection snapshot; the running pool/update task exit
    /// on their own once the generation changes (or after `disconnect`).
    pub fn clear(&self) {
        self.abort_updates();
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(client) = self.client.load_full() {
            client.disconnect();
        }
        self.client.store(None);
        self.session.store(None);
    }

    fn abort_updates(&self) {
        if let Some(handle) = self
            .update_task
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            handle.abort();
        }
        self.pending_updates
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }

    /// Start the update stream after a successful login, if the session was
    /// initialized while unauthorized.
    pub fn start_updates_if_idle(&self) {
        let updates = self
            .pending_updates
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let Some(updates) = updates else {
            return;
        };
        match self.client() {
            Ok(client) => {
                let generation = self.generation.load(Ordering::SeqCst);
                self.spawn_update_task(client, updates, generation);
            }
            Err(_) => {
                *self
                    .pending_updates
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = Some(updates);
            }
        }
    }

    async fn open_session(&self) -> Result<Arc<SqliteSession>, AppError> {
        let db_path = self.data_dir.join(SESSION_DB_FILE);
        let legacy_path = self.data_dir.join(LEGACY_SESSION_FILE);

        let legacy = if !db_path.exists() && legacy_path.exists() {
            match parse_legacy_session(&legacy_path) {
                Ok(import) => Some(import),
                Err(e) => {
                    warn!(
                        "Could not read legacy session {}, starting fresh: {}",
                        legacy_path.display(),
                        e
                    );
                    None
                }
            }
        } else {
            None
        };

        let session = SqliteSession::open(&db_path)
            .await
            .map_err(|e| AppError::Io(format!("Failed to open session database: {}", e)))?;

        // The database holds the account's auth keys.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&db_path, std::fs::Permissions::from_mode(0o600));
        }

        if let Some(legacy) = legacy {
            let mut imported = true;
            for option in &legacy.dc_options {
                if let Err(e) = session.set_dc_option(option).await {
                    warn!("Failed to import datacenter {}: {}", option.id, e);
                    imported = false;
                }
            }
            if let Some(home) = legacy.home_dc {
                if let Err(e) = session.set_home_dc_id(home).await {
                    warn!("Failed to import home datacenter: {}", e);
                    imported = false;
                }
            }
            if let Some((id, bot)) = legacy.user {
                if let Err(e) = session
                    .cache_peer(PeerInfo::User {
                        id,
                        auth: None,
                        bot: Some(bot),
                        is_self: Some(true),
                    })
                    .await
                {
                    warn!("Failed to import self peer: {}", e);
                    imported = false;
                }
            }
            if imported {
                let migrated = legacy_path.with_extension("session.migrated");
                match std::fs::rename(&legacy_path, &migrated) {
                    Ok(()) => info!("Migrated legacy Telegram session to SQLite"),
                    Err(e) => warn!("Could not rename legacy session file: {}", e),
                }
            }
        }

        Ok(Arc::new(session))
    }

    pub async fn init(&self, api_id: i32) -> Result<(), AppError> {
        info!("Initializing Telegram Client...");
        self.abort_updates();
        let session = self.open_session().await?;

        let params = ConnectionParams {
            device_model: "Desktop".to_string(),
            system_version: std::env::consts::OS.to_string(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            lang_code: "en".to_string(),
            system_lang_code: "en".to_string(),
            retry_policy: Box::new(AppRetryPolicy::default()),
            updates_channel_capacity: NonZeroUsize::new(512)
                .expect("update channel capacity is non-zero"),
            ..Default::default()
        };

        let pool = SenderPool::with_configuration(Arc::clone(&session), api_id, params);
        let SenderPool {
            runner,
            handle,
            updates,
        } = pool;
        tokio::spawn(async move {
            runner.run().await;
        });

        let client = Client::with_configuration(
            handle,
            ClientConfiguration {
                auto_cache_peers: true,
            },
        );

        let authorized = client.is_authorized().await.unwrap_or(false);
        info!("Client authorized: {}", authorized);

        self.session.store(Some(session));
        self.client.store(Some(Arc::new(client.clone())));

        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        if authorized {
            self.spawn_update_task(client, updates, generation);
        } else {
            // Don't start an update stream on an unauthenticated session: the
            // login screen needs the sender pool for QR/code login first, and
            // the stream is started once a login succeeds.
            *self
                .pending_updates
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some(updates);
        }
        Ok(())
    }

    fn spawn_update_task(
        &self,
        client: Client,
        updates: tokio::sync::mpsc::Receiver<grammers_session::updates::UpdatesLike>,
        generation: u64,
    ) {
        let tx = self.new_media_tx.clone();
        let generation_counter = Arc::clone(&self.generation);

        let handle = tokio::spawn(async move {
            let mut stream = match client
                .stream_updates(updates, UpdatesConfiguration { catch_up: true })
                .await
            {
                Ok(stream) => stream,
                Err(e) => {
                    warn!("Failed to start Telegram update stream: {}", e);
                    return;
                }
            };

            let mut me_id = None;
            let mut last_sync = Instant::now();
            let mut retry_delay = Duration::from_secs(2);

            loop {
                if generation_counter.load(Ordering::SeqCst) != generation {
                    break;
                }

                match stream.next().await {
                    Ok(update) => {
                        retry_delay = Duration::from_secs(2);
                        if me_id.is_none() {
                            if let Ok(me) = client.get_me().await {
                                me_id = Some(me.id());
                            }
                        }
                        if let Update::NewMessage(message) = update {
                            if let Some(Media::Document(doc)) = message.media() {
                                if let Some(file) = media_file(message.id(), &doc) {
                                    let peer_id = message.peer_id();
                                    let source = if me_id == Some(peer_id) {
                                        "me".to_string()
                                    } else {
                                        peer_id.to_string()
                                    };
                                    let _ = tx.send((source, file));
                                }
                            }
                        }
                        if last_sync.elapsed() >= Duration::from_secs(60) {
                            let _ = stream.sync_update_state().await;
                            last_sync = Instant::now();
                        }
                    }
                    Err(e) => {
                        if generation_counter.load(Ordering::SeqCst) != generation {
                            break;
                        }
                        warn!("Telegram update stream error, retrying: {}", e);
                        let _ = stream.sync_update_state().await;
                        tokio::time::sleep(retry_delay).await;
                        retry_delay = (retry_delay * 2).min(Duration::from_secs(15));
                    }
                }
            }

            let _ = stream.sync_update_state().await;
        });
        *self
            .update_task
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(handle.abort_handle());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grammers_mtsender::RpcError;
    use grammers_tl_types as tl;
    use std::num::NonZeroU32;

    fn rpc_error(message: &str) -> InvocationError {
        InvocationError::Rpc(RpcError::from(tl::types::RpcError {
            error_code: 420,
            error_message: message.to_string(),
        }))
    }

    #[test]
    fn retry_policy_sleeps_short_flood_waits_only() {
        let policy = AppRetryPolicy::default();
        let short = RetryContext {
            fail_count: NonZeroU32::new(1).unwrap(),
            slept_so_far: Duration::ZERO,
            error: rpc_error("FLOOD_WAIT_5"),
        };
        match policy.should_retry(&short) {
            ControlFlow::Continue(delay) => assert_eq!(delay, Duration::from_secs(6)),
            ControlFlow::Break(()) => panic!("short flood wait should retry"),
        }

        let long = RetryContext {
            fail_count: NonZeroU32::new(1).unwrap(),
            slept_so_far: Duration::ZERO,
            error: rpc_error("FLOOD_WAIT_900"),
        };
        assert!(matches!(policy.should_retry(&long), ControlFlow::Break(())));
    }

    #[test]
    fn retry_policy_backs_off_transient_io_and_gives_up() {
        let policy = AppRetryPolicy::default();
        let io = || InvocationError::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "reset",
        ));

        let first = RetryContext {
            fail_count: NonZeroU32::new(1).unwrap(),
            slept_so_far: Duration::ZERO,
            error: io(),
        };
        match policy.should_retry(&first) {
            ControlFlow::Continue(delay) => assert_eq!(delay, Duration::from_millis(500)),
            ControlFlow::Break(()) => panic!("first I/O error should retry"),
        }

        let last = RetryContext {
            fail_count: NonZeroU32::new(MAX_TRANSIENT_RETRIES + 1).unwrap(),
            slept_so_far: Duration::ZERO,
            error: io(),
        };
        assert!(matches!(policy.should_retry(&last), ControlFlow::Break(())));
    }
}
