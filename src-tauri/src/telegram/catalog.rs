use super::{handle_flood_wait, media_file, push_source, TelegramClient};
use crate::error::AppError;
use grammers_client::media::Media;
use grammers_client::peer::{Peer, User};
use grammers_client::Client;
use grammers_session::types::{PeerId, PeerInfo, PeerRef};
use grammers_session::Session as _;
use grammers_tl_types as tl;
use moka::future::Cache as AsyncCache;
use std::time::Duration;
use tracing::{info, warn};

#[derive(Clone, Hash, PartialEq, Eq)]
struct CatalogKey {
    source: String,
    query: Option<String>,
    offset_id: i32,
    limit: usize,
}

/// Short-lived cache of media listing/search pages. The UI calls the same page
/// repeatedly while switching views and adding sources; this keeps it local.
#[derive(Clone)]
pub(crate) struct CatalogCache {
    pages: AsyncCache<CatalogKey, Vec<MediaFile>>,
}

impl CatalogCache {
    pub fn new() -> Self {
        Self {
            pages: AsyncCache::builder()
                .max_capacity(256)
                .time_to_live(Duration::from_secs(30))
                .build(),
        }
    }

    pub fn invalidate_all(&self) {
        self.pages.invalidate_all();
    }
}

/// Cached sources config plus the id of its Saved Messages message, so saving
/// does not need to search Telegram for the marker every time.
#[derive(Default)]
pub(crate) struct SourcesState {
    pub config: Option<SourcesConfig>,
    pub message_id: Option<i32>,
}

#[derive(serde::Serialize, Debug, Clone)]
pub struct MediaFile {
    pub message_id: i32,
    pub file_name: String,
    pub file_size: i64,
    pub mime_type: String,
    pub duration: Option<i32>,
    pub height: Option<i32>, // Video height in px, for the quality badge
    pub has_thumb: bool,     // Indicates if Telegram thumbnail is available
    // Only set for account-wide search, where a result can come from any chat.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
}

// Sources marker for identifying the sources config message in Saved Messages
const SOURCES_MARKER: &str = "MIRAI_SOURCES::";

/// Media source (chat/channel/group to fetch movies from)
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
pub struct MediaSource {
    pub id: String,          // Peer ID ("me" for saved messages, or Bot API dialog ID)
    pub source_type: String, // "saved", "channel", "group", "user"
    pub name: String,        // Display name
    pub is_default: bool,    // Whether this is the default source
}

/// Sources configuration stored in Telegram
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
pub struct SourcesConfig {
    pub version: i32,
    pub sources: Vec<MediaSource>,
    pub active_source_id: String,
}

/// Server-side filters that between them cover every way a playable file can be
/// posted: as a streamable video, or as a plain attachment (an .mkv or .mp3 sent
/// with "send as file" carries no video attribute and only matches Document).
/// Searching with these lets Telegram do the filtering instead of us walking
/// every text message in the chat.
const MEDIA_FILTERS: [tl::enums::MessagesFilter; 2] = [
    tl::enums::MessagesFilter::InputMessagesFilterVideo,
    tl::enums::MessagesFilter::InputMessagesFilterDocument,
];

/// Reference to our own Saved Messages chat.
fn saved_messages_ref() -> PeerRef {
    PeerId::self_user().to_ambient_ref()
}

async fn collect_media_for_filter(
    client: Client,
    peer: PeerRef,
    query: Option<String>,
    offset_id: i32,
    limit: usize,
    filter: tl::enums::MessagesFilter,
) -> Result<Vec<MediaFile>, AppError> {
    let mut search = client.search_messages(peer).filter(filter).limit(limit);
    if let Some(query) = query {
        search = search.query(&query);
    }
    if offset_id > 0 {
        search = search.offset_id(offset_id);
    }

    let mut files = Vec::new();
    loop {
        match search.next().await {
            Ok(Some(msg)) => {
                if let Some(Media::Document(doc)) = msg.media() {
                    if let Some(file) = media_file(msg.id(), &doc) {
                        files.push(file);
                    }
                }
            }
            Ok(None) => break,
            Err(e) => {
                if handle_flood_wait(&e).await {
                    continue;
                }
                return Err(e.into());
            }
        }
    }
    Ok(files)
}

impl TelegramClient {
    /// Collect playable media from a chat, letting Telegram filter server-side.
    /// The video and document searches run concurrently and are merged
    /// newest-first, because a movie may be posted either as a video or as a
    /// plain file attachment.
    async fn collect_media(
        &self,
        peer: PeerRef,
        query: Option<&str>,
        offset_id: i32,
        limit: usize,
    ) -> Result<Vec<MediaFile>, AppError> {
        let client = self.client_snapshot()?;

        let mut tasks = tokio::task::JoinSet::new();
        for filter in MEDIA_FILTERS {
            let client = client.clone();
            let query = query.map(str::to_string);
            tasks.spawn(collect_media_for_filter(
                client, peer, query, offset_id, limit, filter,
            ));
        }

        let mut seen = std::collections::HashSet::new();
        let mut files: Vec<MediaFile> = Vec::new();

        while let Some(joined) = tasks.join_next().await {
            let part = joined.map_err(|e| AppError::Telegram(e.to_string()))??;
            for file in part {
                if seen.insert(file.message_id) {
                    files.push(file);
                }
            }
        }

        files.sort_unstable_by_key(|file| std::cmp::Reverse(file.message_id));
        files.truncate(limit);
        Ok(files)
    }

    async fn collect_media_cached(
        &self,
        cache_source: String,
        peer: PeerRef,
        query: Option<String>,
        offset_id: i32,
        limit: usize,
    ) -> Result<Vec<MediaFile>, AppError> {
        let key = CatalogKey {
            source: cache_source,
            query: query.clone(),
            offset_id,
            limit,
        };
        let this = self.clone();
        self.catalog_cache
            .pages
            .try_get_with(key, async move {
                this.collect_media(peer, query.as_deref(), offset_id, limit)
                    .await
            })
            .await
            .map_err(|e| (*e).clone())
    }

    // List "Saved Messages" media
    pub async fn list_media(&self, limit: usize, offset_id: i32) -> Result<Vec<MediaFile>, AppError> {
        self.collect_media_cached(
            "me".to_string(),
            saved_messages_ref(),
            None,
            offset_id,
            limit,
        )
        .await
    }

    /// Server-side search within a source. Unlike filtering the already-loaded
    /// page in the UI, this reaches the whole chat history.
    pub async fn search_media(
        &self,
        query: String,
        source_id: Option<String>,
        limit: usize,
    ) -> Result<Vec<MediaFile>, AppError> {
        let source = source_id.unwrap_or_else(|| "me".to_string());
        let peer = self.resolve_source_peer(&source).await?;
        self.collect_media_cached(source, peer, Some(query), 0, limit)
            .await
    }

    /// Search the whole account in one request, instead of one search per source.
    ///
    /// Each result carries the chat it came from, since it may be a chat the user
    /// has not added as a source.
    ///
    /// The media filters matter: an unfiltered global search returns ordinary
    /// text messages too, so a chat that merely mentions the title can fill the
    /// whole result window and crowd out the files. Asking Telegram for video
    /// and document messages only makes the search about media.
    pub async fn search_all_media(
        &self,
        query: String,
        limit: usize,
    ) -> Result<Vec<MediaFile>, AppError> {
        let client = self.client_snapshot()?;
        let me = self.get_cached_user().await?;
        let my_id = me.id();

        let mut tasks = tokio::task::JoinSet::new();
        for filter in MEDIA_FILTERS {
            let client = client.clone();
            let query = query.clone();
            tasks.spawn(async move {
                let mut files = Vec::new();
                let mut search = client
                    .search_all_messages()
                    .query(&query)
                    .filter(filter)
                    .limit(limit);

                loop {
                    match search.next().await {
                        Ok(Some(msg)) => {
                            let Some(Media::Document(doc)) = msg.media() else {
                                continue;
                            };
                            let Some(mut file) = media_file(msg.id(), &doc) else {
                                continue;
                            };

                            let peer_id = msg.peer_id();
                            let source = if my_id == peer_id {
                                "me".to_string()
                            } else {
                                peer_id.to_string()
                            };
                            file.source_id = Some(source);
                            files.push(file);
                        }
                        Ok(None) => break,
                        Err(e) => {
                            if handle_flood_wait(&e).await {
                                continue;
                            }
                            return Err(e.into());
                        }
                    }
                }
                Ok::<_, AppError>(files)
            });
        }

        let mut files = Vec::new();
        let mut seen = std::collections::HashSet::new();
        while let Some(joined) = tasks.join_next().await {
            let part = joined.map_err(|e| AppError::Telegram(e.to_string()))??;
            for file in part {
                let key = format!(
                    "{}:{}",
                    file.source_id.as_deref().unwrap_or(""),
                    file.message_id
                );
                if seen.insert(key) {
                    files.push(file);
                }
            }
        }

        Ok(files)
    }

    /// Get sources configuration from Telegram Saved Messages
    pub async fn get_sources(&self) -> Result<SourcesConfig, AppError> {
        if let Some(config) = self.sources_state.read().await.config.clone() {
            return Ok(config);
        }

        let client = self.client_snapshot()?;
        let me = saved_messages_ref();

        // Search for the sources config message
        let mut messages = client.search_messages(me).query(SOURCES_MARKER).limit(1);

        while let Some(msg) = messages.next().await.map_err(AppError::from)? {
            if let Some(text) = msg.text().strip_prefix(SOURCES_MARKER) {
                match serde_json::from_str::<SourcesConfig>(text) {
                    Ok(config) => {
                        info!("Loaded sources config: {} sources", config.sources.len());
                        *self.sources_state.write().await = SourcesState {
                            config: Some(config.clone()),
                            message_id: Some(msg.id()),
                        };
                        return Ok(config);
                    }
                    Err(e) => {
                        warn!("Failed to parse sources config: {}", e);
                    }
                }
            }
        }

        // Return default config with just Saved Messages
        let default_config = SourcesConfig {
            version: 1,
            sources: vec![MediaSource {
                id: "me".to_string(),
                source_type: "saved".to_string(),
                name: "Saved Messages".to_string(),
                is_default: true,
            }],
            active_source_id: "me".to_string(),
        };
        *self.sources_state.write().await = SourcesState {
            config: Some(default_config.clone()),
            message_id: None,
        };
        Ok(default_config)
    }

    /// Save sources configuration to Telegram Saved Messages
    pub async fn save_sources(&self, data: String) -> Result<bool, AppError> {
        let client = self.client_snapshot()?;
        let me = saved_messages_ref();
        let parsed = serde_json::from_str::<SourcesConfig>(&data).ok();

        let (mut msg_id, cached_config) = {
            let state = self.sources_state.read().await;
            (state.message_id, state.config.clone())
        };

        // Find the existing sources message once; later saves reuse its id.
        if msg_id.is_none() {
            let mut messages = client.search_messages(me).query(SOURCES_MARKER).limit(1);
            while let Some(msg) = messages.next().await.map_err(AppError::from)? {
                if msg.text().starts_with(SOURCES_MARKER) {
                    msg_id = Some(msg.id());
                    break;
                }
            }
        }

        let full_message = format!("{}{}", SOURCES_MARKER, data);

        match msg_id {
            Some(id) => {
                info!("Editing existing sources config (id: {})", id);
                client
                    .edit_message(me, id, full_message)
                    .await
                    .map_err(AppError::from)?;
                info!("Sources config updated");
            }
            None => {
                info!("Creating new sources config message");
                let sent = client
                    .send_message(me, full_message)
                    .await
                    .map_err(AppError::from)?;
                msg_id = Some(sent.id());
                info!("Sources config saved");
            }
        }

        *self.sources_state.write().await = SourcesState {
            config: parsed.or(cached_config),
            message_id: msg_id,
        };
        self.catalog_cache.invalidate_all();
        Ok(true)
    }

    /// List media from a specific source (chat/channel/group)
    pub async fn list_media_from_source(
        &self,
        source_id: String,
        limit: usize,
        offset_id: i32,
    ) -> Result<Vec<MediaFile>, AppError> {
        let peer = self.resolve_source_peer(&source_id).await?;
        let files = self
            .collect_media_cached(source_id.clone(), peer, None, offset_id, limit)
            .await?;

        info!(
            "Listed {} media files from source {}",
            files.len(),
            source_id
        );
        Ok(files)
    }

    /// Search for a chat by username or title to add as source.
    ///
    /// `contacts.search` covers both the account's contacts and its dialogs,
    /// which is what "add a source" needs. The previous implementation called
    /// `resolve_username` on whatever the user typed — the docs warn it is
    /// "expensive to call, and can quickly cause long flood waits" — and then
    /// walked the whole dialog list on top.
    pub async fn search_chats(&self, query: String) -> Result<Vec<MediaSource>, AppError> {
        let client = self.client_snapshot()?;

        let query = query.trim().trim_start_matches('@').to_string();
        if query.is_empty() {
            return Ok(Vec::new());
        }

        let found = client
            .invoke(&tl::functions::contacts::Search {
                broadcasts: true,
                bots: false,
                q: query.clone(),
                limit: 20,
            })
            .await
            .map_err(AppError::from)?;

        let found = match found {
            tl::enums::contacts::Found::Found(found) => found,
            // Generated TL enums only ever have the one variant today, but the
            // wildcard keeps this compiling if that changes.
            #[allow(unreachable_patterns)]
            _ => return Ok(Vec::new()),
        };

        let mut results: Vec<MediaSource> = Vec::new();
        let mut peers_to_cache: Vec<PeerInfo> = Vec::new();

        for raw in found.chats {
            let chat = Peer::from_raw(&client, raw);
            let source_type = match &chat {
                Peer::User(_) => "user",
                Peer::Group(_) => "group",
                Peer::Channel(_) | Peer::Community(_) => "channel",
            };
            let name = chat.name().unwrap_or_default().to_string();
            push_source(&mut results, chat.id().to_string(), source_type, &name);
            peers_to_cache.push(PeerInfo::from(&chat));
        }

        for raw in found.users {
            let user = User::from_raw(&client, raw);
            let name = user.first_name().unwrap_or_default().to_string();
            push_source(&mut results, user.id().to_string(), "user", &name);
            peers_to_cache.push(PeerInfo::from(&user));
        }

        // Raw contacts.search bypasses the client's automatic peer caching, so
        // persist the access hashes explicitly; otherwise a newly added source
        // could not be resolved after restart.
        let peer_ids: Vec<PeerId> = peers_to_cache.iter().map(|peer| peer.id()).collect();
        self.peer_directory.record_peers(peer_ids).await;
        if let Ok(session) = self.session_arc() {
            if let Err(e) = session.cache_peers(peers_to_cache).await {
                warn!("Failed to cache searched peers: {}", e);
            }
        }

        info!("Found {} chats matching '{}'", results.len(), query);
        Ok(results)
    }

    /// Get all dialogs that have video media (for discover functionality)
    pub async fn get_dialogs_with_media(&self) -> Result<Vec<MediaSource>, AppError> {
        let client = self.client_snapshot()?;

        // Gather the candidate chats first; nothing here touches the network
        // beyond the dialog iterator itself.
        let mut candidates = Vec::new();
        let mut dialogs = client.iter_dialogs();
        let max_dialogs = 50; // Limit for performance
        let mut discovered_peers = Vec::new();

        while let Some(dialog) = dialogs.next().await.map_err(AppError::from)? {
            if candidates.len() >= max_dialogs {
                break;
            }

            let peer = dialog.peer().clone();
            let peer_id = peer.id();
            if let Peer::User(u) = &peer {
                // Skip bots and self
                if u.is_bot() || u.is_self() {
                    continue;
                }
            }

            let source_type = match &peer {
                Peer::User(_) => "user",
                Peer::Group(_) => "group",
                Peer::Channel(_) | Peer::Community(_) => "channel",
            }
            .to_string();
            let id = peer_id.to_string();
            let name = peer.name().unwrap_or_default().to_string();
            let peer_ref = dialog.peer_ref();

            discovered_peers.push(peer_id);
            candidates.push((id, source_type, name, peer_ref));
        }

        if !discovered_peers.is_empty() {
            self.peer_directory.record_peers(discovered_peers).await;
        }

        // Ask Telegram whether each chat holds any video at all, rather than
        // scanning recent messages — a movie channel with recent chatter used to
        // read as empty. Probing serially made this take tens of seconds and
        // invited flood waits, so run a bounded number at once.
        const CONCURRENT_PROBES: usize = 6;
        let mut pending = candidates.into_iter();
        let mut probes = tokio::task::JoinSet::new();
        let mut results = Vec::new();

        loop {
            while probes.len() < CONCURRENT_PROBES {
                let Some((id, source_type, name, peer_ref)) = pending.next() else {
                    break;
                };
                let client = client.clone();
                probes.spawn(async move {
                    let has_video = client
                        .search_messages(peer_ref)
                        .filter(tl::enums::MessagesFilter::InputMessagesFilterVideo)
                        .limit(1)
                        .next()
                        .await
                        .map(|message| message.is_some())
                        // A chat we cannot probe is not worth failing the whole
                        // discover list over.
                        .unwrap_or(false);
                    (id, source_type, name, has_video)
                });
            }

            match probes.join_next().await {
                None => break,
                Some(Ok((id, source_type, name, true))) => results.push(MediaSource {
                    id,
                    source_type,
                    name,
                    is_default: false,
                }),
                Some(Ok(_)) => {}
                Some(Err(e)) => warn!("Dialog probe failed: {}", e),
            }
        }

        info!("Discovered {} sources with video content", results.len());
        Ok(results)
    }
}
