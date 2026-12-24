use super::{handle_flood_wait, media_file, push_source, TelegramClient};
use crate::error::AppError;
use grammers_client::types::{Chat, Media, User};
use grammers_client::Update;
use grammers_tl_types as tl;
use tracing::{info, warn};

#[derive(serde::Serialize, Debug)]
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
    pub id: String,          // Chat ID ("me" for saved messages, or numeric ID)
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

impl TelegramClient {
    /// Collect playable media from a chat, letting Telegram filter server-side.
    /// One search per entry in `MEDIA_FILTERS`, merged newest-first, because a
    /// movie may be posted either as a video or as a plain file attachment.
    async fn collect_media(
        &self,
        chat: &Chat,
        query: Option<&str>,
        offset_id: i32,
        limit: usize,
    ) -> Result<Vec<MediaFile>, AppError> {
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        let mut seen = std::collections::HashSet::new();
        let mut files: Vec<MediaFile> = Vec::new();

        for filter in MEDIA_FILTERS {
            let mut search = client.search_messages(chat).filter(filter).limit(limit);
            if let Some(query) = query {
                search = search.query(query);
            }
            if offset_id > 0 {
                search = search.offset_id(offset_id);
            }

            loop {
                match search.next().await {
                    Ok(Some(msg)) => {
                        if let Some(Media::Document(doc)) = msg.media() {
                            if let Some(file) = media_file(msg.id(), &doc) {
                                if seen.insert(file.message_id) {
                                    files.push(file);
                                }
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
        }

        files.sort_unstable_by(|a, b| b.message_id.cmp(&a.message_id));
        files.truncate(limit);
        Ok(files)
    }

    /// Await the next incoming message carrying playable media, and return the
    /// chat it landed in plus the file. This is Telegram's own push channel â€”
    /// the UI used to re-list every source every 20 seconds to spot new files.
    pub async fn next_new_media(&self) -> Result<(String, MediaFile), AppError> {
        loop {
            // Clone the client out of the guard: `next_update` parks until
            // something arrives, and holding a read lock that long would block
            // logout (and, with a write-preferring RwLock, every other reader).
            let client = {
                let guard = self.client.read().await;
                guard.as_ref().cloned().ok_or(AppError::NotInitialized)?
            };

            match client.next_update().await {
                Ok(Update::NewMessage(msg)) => {
                    if let Some(Media::Document(doc)) = msg.media() {
                        if let Some(file) = media_file(msg.id(), &doc) {
                            // Saved Messages is our own user chat; report it under
                            // the "me" id the rest of the app addresses it by.
                            let chat_id = msg.chat().id();
                            let source = match self.get_cached_user().await {
                                Ok(me) if me.id() == chat_id => "me".to_string(),
                                _ => chat_id.to_string(),
                            };
                            return Ok((source, file));
                        }
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    if !handle_flood_wait(&e).await {
                        return Err(e.into());
                    }
                }
            }
        }
    }

    // List "Saved Messages" media (OPTIMIZED: uses cached user)
    pub async fn list_media(&self, limit: usize, offset_id: i32) -> Result<Vec<MediaFile>, AppError> {
        let me = Chat::User(self.get_cached_user().await?);
        self.collect_media(&me, None, offset_id, limit).await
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
        let chat = self.get_chat_by_source_id(&source).await?;
        self.collect_media(&chat, Some(&query), 0, limit).await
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
        let client = {
            let guard = self.client.read().await;
            guard.as_ref().cloned().ok_or(AppError::NotInitialized)?
        };
        let me = self.get_cached_user().await?;

        let mut files = Vec::new();
        let mut seen = std::collections::HashSet::new();

        for filter in MEDIA_FILTERS {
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

                        let chat_id = msg.chat().id();
                        let source = if me.id() == chat_id {
                            "me".to_string()
                        } else {
                            chat_id.to_string()
                        };

                        // The video and document filters overlap for some files.
                        if !seen.insert(format!("{}:{}", source, file.message_id)) {
                            continue;
                        }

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
        }

        Ok(files)
    }

    /// Get sources configuration from Telegram Saved Messages
    pub async fn get_sources(&self) -> Result<SourcesConfig, AppError> {
        // Resolve the user before taking the client lock (see list_media_from_source).
        let me = self.get_cached_user().await?;
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        // Search for the sources config message
        let mut messages = client.search_messages(me).query(SOURCES_MARKER).limit(1);

        while let Some(msg) = messages.next().await.map_err(AppError::from)? {
            if let Some(text) = msg.text().strip_prefix(SOURCES_MARKER) {
                match serde_json::from_str::<SourcesConfig>(text) {
                    Ok(config) => {
                        info!("Loaded sources config: {} sources", config.sources.len());
                        return Ok(config);
                    }
                    Err(e) => {
                        warn!("Failed to parse sources config: {}", e);
                    }
                }
            }
        }

        // Return default config with just Saved Messages
        Ok(SourcesConfig {
            version: 1,
            sources: vec![MediaSource {
                id: "me".to_string(),
                source_type: "saved".to_string(),
                name: "Saved Messages".to_string(),
                is_default: true,
            }],
            active_source_id: "me".to_string(),
        })
    }

    /// Save sources configuration to Telegram Saved Messages
    pub async fn save_sources(&self, data: String) -> Result<bool, AppError> {
        // Resolve the user before taking the client lock (see list_media_from_source).
        let me = self.get_cached_user().await?;
        let client_guard = self.client.read().await;
        let client = client_guard.as_ref().ok_or(AppError::NotInitialized)?;

        // Find existing sources message
        let mut existing_msg_id: Option<i32> = None;
        let mut messages = client.search_messages(&me).query(SOURCES_MARKER).limit(1);

        while let Some(msg) = messages.next().await.map_err(AppError::from)? {
            if msg.text().starts_with(SOURCES_MARKER) {
                existing_msg_id = Some(msg.id());
                break;
            }
        }

        let full_message = format!("{}{}", SOURCES_MARKER, data);

        if let Some(msg_id) = existing_msg_id {
            info!("Editing existing sources config (id: {})", msg_id);
            let msgs = client
                .get_messages_by_id(&me, &[msg_id])
                .await
                .map_err(AppError::from)?;
            if let Some(Some(msg)) = msgs.first() {
                msg.edit(full_message).await.map_err(AppError::from)?;
                info!("Sources config updated");
                return Ok(true);
            }
        }

        // Send new message
        info!("Creating new sources config message");
        client
            .send_message(&me, full_message)
            .await
            .map_err(AppError::from)?;
        info!("Sources config saved");
        Ok(true)
    }

    /// List media from a specific source (chat/channel/group)
    pub async fn list_media_from_source(
        &self,
        source_id: String,
        limit: usize,
        offset_id: i32,
    ) -> Result<Vec<MediaFile>, AppError> {
        // Resolve the chat before taking the client lock: `get_chat_by_source_id`
        // acquires the same lock, and tokio's RwLock is write-preferring, so a
        // nested read deadlocks if a writer (logout/init) is queued in between.
        let chat = self.get_chat_by_source_id(&source_id).await?;
        let files = self.collect_media(&chat, None, offset_id, limit).await?;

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
    /// `resolve_username` on whatever the user typed â€” the docs warn it is
    /// "expensive to call, and can quickly cause long flood waits" â€” and then
    /// walked the whole dialog list on top.
    pub async fn search_chats(&self, query: String) -> Result<Vec<MediaSource>, AppError> {
        let client = {
            let guard = self.client.read().await;
            guard.as_ref().cloned().ok_or(AppError::NotInitialized)?
        };

        let query = query.trim().trim_start_matches('@').to_string();
        if query.is_empty() {
            return Ok(Vec::new());
        }

        let found = client
            .invoke(&tl::functions::contacts::Search {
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

        // Raw TL chats convert back through grammers so the ids match the ones
        // `get_chat_by_source_id` compares against elsewhere.
        for raw in found.chats {
            let chat = Chat::from_raw(raw);
            let source_type = match &chat {
                Chat::User(_) => "user",
                Chat::Group(_) => "group",
                Chat::Channel(_) => "channel",
            };
            push_source(&mut results, chat.id().to_string(), source_type, chat.name());
        }

        for raw in found.users {
            let user = User::from_raw(raw);
            push_source(&mut results, user.id().to_string(), "user", user.first_name());
        }

        info!("Found {} chats matching '{}'", results.len(), query);
        Ok(results)
    }

    /// Get all dialogs that have video media (for discover functionality)
    pub async fn get_dialogs_with_media(&self) -> Result<Vec<MediaSource>, AppError> {
        // Clone the client so the scan and the probes do not hold the lock open.
        let client = {
            let guard = self.client.read().await;
            guard.as_ref().cloned().ok_or(AppError::NotInitialized)?
        };

        // Gather the candidate chats first; nothing here touches the network
        // beyond the dialog iterator itself.
        let mut candidates = Vec::new();
        let mut dialogs = client.iter_dialogs();
        let max_dialogs = 50; // Limit for performance

        while let Some(dialog) = dialogs.next().await.map_err(AppError::from)? {
            if candidates.len() >= max_dialogs {
                break;
            }

            // `Dialog::chat` borrows from the dialog, which is dropped at the
            // end of this iteration; the probe task needs an owned copy.
            let chat = dialog.chat().clone();
            let (id, source_type, name) = match &chat {
                grammers_client::types::Chat::User(u) => {
                    // Skip bots and self
                    if u.is_bot() {
                        continue;
                    }
                    (
                        u.id().to_string(),
                        "user".to_string(),
                        u.first_name().to_string(),
                    )
                }
                grammers_client::types::Chat::Group(g) => (
                    g.id().to_string(),
                    "group".to_string(),
                    g.title().to_string(),
                ),
                grammers_client::types::Chat::Channel(c) => (
                    c.id().to_string(),
                    "channel".to_string(),
                    c.title().to_string(),
                ),
            };

            candidates.push((id, source_type, name, chat));
        }

        // Ask Telegram whether each chat holds any video at all, rather than
        // scanning recent messages â€” a movie channel with recent chatter used to
        // read as empty. Probing serially made this take tens of seconds and
        // invited flood waits, so run a bounded number at once.
        const CONCURRENT_PROBES: usize = 6;
        let mut pending = candidates.into_iter();
        let mut probes = tokio::task::JoinSet::new();
        let mut results = Vec::new();

        loop {
            while probes.len() < CONCURRENT_PROBES {
                let Some((id, source_type, name, chat)) = pending.next() else {
                    break;
                };
                let client = client.clone();
                probes.spawn(async move {
                    let has_video = client
                        .search_messages(chat)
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
