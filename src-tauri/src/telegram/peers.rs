use super::TelegramClient;
use crate::error::AppError;
use grammers_session::types::{PeerId, PeerRef};
use grammers_session::Session as _;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};
use tracing::warn;

/// Resolves source IDs to Telegram peers.
///
/// grammers 0.12 persists peer access hashes in the session, so once dialogs
/// have been walked (which `ClientConfiguration::auto_cache_peers` caches)
/// resolving a source is a local session lookup rather than a full dialog scan.
/// Legacy source IDs were bare MTProto ids, which are ambiguous without the
/// peer kind; `legacy_ids` maps those to their canonical `PeerId`.
#[derive(Clone)]
pub struct PeerDirectory {
    state: Arc<PeerDirectoryState>,
}

struct PeerDirectoryState {
    legacy_ids: RwLock<HashMap<String, PeerId>>,
    warmed: AtomicBool,
    warm_lock: Mutex<()>,
}

impl Default for PeerDirectory {
    fn default() -> Self {
        Self::new()
    }
}

impl PeerDirectory {
    pub fn new() -> Self {
        Self {
            state: Arc::new(PeerDirectoryState {
                legacy_ids: RwLock::new(HashMap::new()),
                warmed: AtomicBool::new(false),
                warm_lock: Mutex::new(()),
            }),
        }
    }

    pub fn is_warmed(&self) -> bool {
        self.state.warmed.load(Ordering::SeqCst)
    }

    pub fn mark_warmed(&self) {
        self.state.warmed.store(true, Ordering::SeqCst);
    }

    pub async fn lock_warm(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.state.warm_lock.lock().await
    }

    pub async fn lookup(&self, bare_id: i64) -> Option<PeerId> {
        self.state
            .legacy_ids
            .read()
            .await
            .get(&bare_id.to_string())
            .copied()
    }

    pub async fn record_peers<I: IntoIterator<Item = PeerId>>(&self, peers: I) {
        let mut map = self.state.legacy_ids.write().await;
        for peer_id in peers {
            if let Some(dialog_id) = peer_id.bot_api_dialog_id() {
                map.insert(dialog_id.to_string(), peer_id);
            }
            if let Some(bare_id) = peer_id.bare_id() {
                map.insert(bare_id.to_string(), peer_id);
            }
        }
    }

    pub async fn clear(&self) {
        self.state.legacy_ids.write().await.clear();
        self.state.warmed.store(false, Ordering::SeqCst);
    }
}

impl TelegramClient {
    pub(crate) async fn resolve_source_peer_id(&self, source_id: &str) -> Result<PeerId, AppError> {
        if source_id == "me" {
            return Ok(PeerId::self_user());
        }

        let value: i64 = source_id
            .parse()
            .map_err(|_| AppError::InvalidInput("Invalid source ID".into()))?;

        // Canonical source IDs are Bot API dialog IDs (negative for groups and
        // channels), so negative ids are never ambiguous.
        if value < 0 {
            return PeerId::from_bot_api_dialog_id(value)
                .ok_or_else(|| AppError::NotFound(format!("Chat not found for ID: {}", source_id)));
        }

        if let Some(peer_id) = self.peer_directory.lookup(value).await {
            return Ok(peer_id);
        }

        // Legacy bare channel/group ids need the dialog list to recover the kind
        // and access hash. Positive user and channel ids share a numeric space,
        // so consult the dialog-derived map before assuming a user id.
        if let Err(e) = self.ensure_peer_directory().await {
            warn!("Could not scan dialogs to resolve source {}: {}", source_id, e);
        }
        if let Some(peer_id) = self.peer_directory.lookup(value).await {
            return Ok(peer_id);
        }

        // A positive id could still be a canonical user id from a newer source
        // (e.g. a contact added via search that has no dialog).
        let session = self.conn.session()?;
        if let Some(user_id) = PeerId::user(value) {
            if session.peer_ref(user_id).await.ok().flatten().is_some() {
                return Ok(user_id);
            }
        }

        Err(AppError::NotFound(format!(
            "Chat not found for ID: {}",
            source_id
        )))
    }

    pub async fn resolve_source_peer(&self, source_id: &str) -> Result<PeerRef, AppError> {
        if let Some(peer_ref) = self.chat_cache.read().await.get(source_id).copied() {
            return Ok(peer_ref);
        }

        let peer_id = self.resolve_source_peer_id(source_id).await?;
        let peer_ref = if peer_id == PeerId::self_user() {
            peer_id.to_ambient_ref()
        } else {
            let session = self.conn.session()?;
            if let Some(peer_ref) = session.peer_ref(peer_id).await.ok().flatten() {
                peer_ref
            } else {
                if let Err(e) = self.ensure_peer_directory().await {
                    warn!("Could not scan dialogs to resolve source {}: {}", source_id, e);
                }
                session
                    .peer_ref(peer_id)
                    .await
                    .ok()
                    .flatten()
                    .ok_or_else(|| {
                        AppError::NotFound(format!("Chat not found for ID: {}", source_id))
                    })?
            }
        };

        self.chat_cache
            .write()
            .await
            .insert(source_id.to_string(), peer_ref);
        Ok(peer_ref)
    }

    /// One-time dialog walk filling the session peer cache and the legacy-id map.
    pub async fn ensure_peer_directory(&self) -> Result<(), AppError> {
        if self.peer_directory.is_warmed() {
            return Ok(());
        }
        let _guard = self.peer_directory.lock_warm().await;
        if self.peer_directory.is_warmed() {
            return Ok(());
        }

        let client = self.conn.client()?;
        let mut dialogs = client.iter_dialogs();
        let mut peers = Vec::new();
        while let Some(dialog) = dialogs.next().await.map_err(AppError::from)? {
            peers.push(dialog.peer_id());
        }
        self.peer_directory.record_peers(peers).await;
        self.peer_directory.mark_warmed();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn directory_maps_bare_ids_to_canonical_peer_ids() {
        let directory = PeerDirectory::new();
        let channel = PeerId::channel(12345).unwrap();
        directory.record_peers([channel]).await;

        assert_eq!(directory.lookup(12345).await, Some(channel));
        assert_eq!(
            directory
                .lookup(channel.bot_api_dialog_id().unwrap())
                .await,
            Some(channel)
        );
        assert_eq!(directory.lookup(999).await, None);
    }
}
