/**
 * TeleDrive - Frontend JavaScript
 * Movie streaming UI with Pyrogram backend
 * Uses HTTP API instead of Tauri invoke for backend communication
 */

// ===========================================
// CONFIGURATION
// ===========================================

const BACKEND_URL = 'http://127.0.0.1:8765';

// ===========================================
// STATE
// ===========================================

let mediaFiles = [];
let movieCache = new Map();
let isLoading = false;
let lastMessageId = 0;
let hasMoreFiles = true;
let currentSort = 'date-desc';
let currentMessageId = null;
let currentStreamUrl = null;

// Watch Progress State
let watchProgress = { version: 1, items: {} };
let progressSaveTimer = null;
let currentFileName = null;  // Track current playing file name

// Source Management State
let sourcesConfig = { version: 1, sources: [], active_source_id: 'me' };
let activeSourceId = 'me';
let heroRotationInterval = null;
const HERO_ROTATION_DELAY = 8000;

// ===========================================
// DOM ELEMENTS
// ===========================================

const elements = {
    // Auth
    authScreen: document.getElementById('auth-screen'),
    mainScreen: document.getElementById('main-screen'),
    playerScreen: document.getElementById('player-screen'),
    statusIndicator: document.getElementById('status-indicator'),
    logoutBtn: document.getElementById('logout-btn'),

    // Auth steps
    phoneStep: document.getElementById('phone-step'),
    codeStep: document.getElementById('code-step'),
    passwordStep: document.getElementById('password-step'),

    // Auth inputs
    phoneInput: document.getElementById('phone-input'),
    codeInput: document.getElementById('code-input'),
    passwordInput: document.getElementById('password-input'),
    passwordHint: document.getElementById('password-hint'),

    // Auth UI
    authTitle: document.getElementById('auth-title'),
    authSubtitle: document.getElementById('auth-subtitle'),
    authError: document.getElementById('auth-error'),
    authLoading: document.getElementById('auth-loading'),

    // Buttons
    phoneBtn: document.getElementById('phone-btn'),
    codeBtn: document.getElementById('code-btn'),
    passwordBtn: document.getElementById('password-btn'),

    // Main
    searchInput: document.getElementById('search-input'),
    sortSelect: document.getElementById('sort-select'),
    movieGrid: document.getElementById('movie-grid'),
    loadingMore: document.getElementById('loading-more'),
    emptyState: document.getElementById('empty-state'),

    // Continue Watching
    continueWatchingSection: document.getElementById('continue-watching-section'),
    continueWatchingRow: document.getElementById('continue-watching-row'),

    // Home Sections
    latestReleasesRow: document.getElementById('latest-releases-row'),
    topRatedSection: document.getElementById('top-rated-section'),
    topRatedRow: document.getElementById('top-rated-row'),
    actionSection: document.getElementById('action-movies-section'),
    actionRow: document.getElementById('action-movies-row'),
    allMoviesSection: document.getElementById('all-movies-section'),

    // Player screen
    playerTitle: document.getElementById('player-title'),
    playerBack: document.getElementById('player-back'),
    videoPlayer: document.getElementById('video-player'),
    playVlc: document.getElementById('play-vlc'),
    playMpv: document.getElementById('play-mpv'),
    copyUrl: document.getElementById('copy-url'),

    // Theme
    themeToggle: document.getElementById('theme-toggle'),
    themeIconDark: document.getElementById('theme-icon-dark'),
    themeIconLight: document.getElementById('theme-icon-light'),

    // User Profile
    userProfile: document.getElementById('user-profile'),
    userPhoto: document.getElementById('user-photo'),
    userName: document.getElementById('user-name'),

    // Sidebar
    sidebarItems: document.querySelectorAll('.sidebar-item[data-view]'),
    addSourceBtn: document.getElementById('add-source-btn'),

    // Hero Banner
    heroBanner: document.getElementById('hero-banner'),
    heroBackdrop: document.getElementById('hero-backdrop'),
    heroTitle: document.getElementById('hero-title'),
    heroMeta: document.getElementById('hero-meta'),
    heroDescription: document.getElementById('hero-description'),
    heroGenres: document.getElementById('hero-genres'),
    heroPlayBtn: document.getElementById('hero-play-btn'),
    heroThumbnails: document.getElementById('hero-thumbnails'),

    // Views
    searchView: document.getElementById('search-view'),
    allMoviesSection: document.getElementById('all-movies-section'),

    // Add Source Modal
    addSourceModal: document.getElementById('add-source-modal'),
    closeSourceModal: document.getElementById('close-source-modal'),
    sourceSearchInput: document.getElementById('source-search-input'),
    sourceSearchResults: document.getElementById('source-search-results'),
    currentSourcesList: document.getElementById('current-sources-list'),
};

// ===========================================
// TAURI API CLIENT
// ===========================================

// Stream URL remains HTTP for video players
const STREAM_BASE_URL = 'http://127.0.0.1:8765';
const { invoke } = window.__TAURI__.core;

// ===========================================
// UTILITY FUNCTIONS
// ===========================================

function formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function formatDate(timestamp) {
    const date = new Date(timestamp * 1000);
    return date.toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
    });
}

function formatDuration(seconds) {
    if (!seconds) return '';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (h > 0) {
        return `${h}h ${m}m`;
    }
    return `${m}m`;
}

function showError(message) {
    elements.authError.textContent = message;
    elements.authError.style.display = 'block';
    setTimeout(() => {
        elements.authError.style.display = 'none';
    }, 5000);
}

function setLoading(loading) {
    elements.authLoading.style.display = loading ? 'flex' : 'none';
    elements.phoneBtn.disabled = loading;
    elements.codeBtn.disabled = loading;
    elements.passwordBtn.disabled = loading;
}

function updateStatus(status, text) {
    elements.statusIndicator.className = `status ${status}`;
    elements.statusIndicator.textContent = text;
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// ===========================================
// THEME MANAGEMENT
// ===========================================

function initTheme() {
    const savedTheme = localStorage.getItem('mirai-theme') || 'dark';
    setTheme(savedTheme);
}

function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('mirai-theme', theme);

    if (theme === 'light') {
        elements.themeIconDark.style.display = 'none';
        elements.themeIconLight.style.display = 'block';
    } else {
        elements.themeIconDark.style.display = 'block';
        elements.themeIconLight.style.display = 'none';
    }
}

function toggleTheme() {
    const currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    setTheme(newTheme);
}

// ===========================================
// WATCH PROGRESS MANAGEMENT
// ===========================================

/**
 * Load watch progress from Telegram Saved Messages
 */
async function loadWatchProgress() {
    try {
        const data = await invoke('get_watch_progress');
        if (data && data.items) {
            watchProgress = data;
            console.log(`Loaded watch progress: ${Object.keys(data.items).length} items`);
        }
    } catch (error) {
        console.error('Failed to load watch progress:', error);
    }
}

/**
 * Save watch progress to Telegram Saved Messages
 */
async function saveWatchProgress() {
    try {
        const dataJson = JSON.stringify(watchProgress);
        await invoke('save_watch_progress', { data: dataJson });
        console.log('Watch progress saved to Telegram');
    } catch (error) {
        console.error('Failed to save watch progress:', error);
    }
}

/**
 * Update progress for a specific video
 */
function updateVideoProgress(messageId, position, duration, fileName) {
    if (!messageId || !duration || duration <= 0) return;

    // Only save if watched more than 10 seconds and less than 95% complete
    const percentComplete = (position / duration) * 100;
    if (position < 10) return;

    // If 95%+ complete, remove from continue watching (finished)
    if (percentComplete >= 95) {
        delete watchProgress.items[String(messageId)];
    } else {
        watchProgress.items[String(messageId)] = {
            position: position,
            duration: duration,
            file_name: fileName || '',
            last_watched: Math.floor(Date.now() / 1000)
        };
    }
}

/**
 * Get saved position for a video (for resume)
 */
function getSavedPosition(messageId) {
    const item = watchProgress.items[String(messageId)];
    return item ? item.position : 0;
}

/**
 * Start tracking playback progress
 */
function startProgressTracking() {
    const video = elements.videoPlayer;

    // Track progress on timeupdate (in-memory only)
    video.addEventListener('timeupdate', onTimeUpdate);

    // Save on pause
    video.addEventListener('pause', onVideoPause);
}

/**
 * Stop tracking playback progress
 */
function stopProgressTracking() {
    const video = elements.videoPlayer;
    video.removeEventListener('timeupdate', onTimeUpdate);
    video.removeEventListener('pause', onVideoPause);
}

function onTimeUpdate() {
    // Update progress in memory (lightweight, no save yet)
    const video = elements.videoPlayer;
    if (currentMessageId && video.duration > 0) {
        updateVideoProgress(currentMessageId, video.currentTime, video.duration, currentFileName);
    }
}

function onVideoPause() {
    // Save progress when user pauses
    if (currentMessageId && elements.videoPlayer.currentTime > 0) {
        saveWatchProgress();
    }
}

/**
 * Render Continue Watching row
 */
async function renderContinueWatching() {
    const items = Object.entries(watchProgress.items)
        .map(([id, data]) => ({ messageId: parseInt(id), ...data }))
        .sort((a, b) => b.last_watched - a.last_watched)
        .slice(0, 10); // Max 10 items in row

    if (items.length === 0) {
        elements.continueWatchingSection.style.display = 'none';
        return;
    }

    elements.continueWatchingSection.style.display = 'block';

    // Render cards
    elements.continueWatchingRow.innerHTML = items.map(item => {
        const percent = Math.min(100, Math.round((item.position / item.duration) * 100));
        const remainingMinutes = Math.ceil((item.duration - item.position) / 60);
        const { title } = extractMovieTitle(item.file_name);

        return `
            <div class="continue-card" 
                 data-message-id="${item.messageId}" 
                 data-file-name="${escapeHtml(item.file_name)}"
                 data-resume-position="${item.position}">
                <div class="continue-card__placeholder">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="2" y="4" width="20" height="16" rx="2"/>
                        <path d="M2 8h20M2 12h20M7 4v16"/>
                    </svg>
                </div>
                <div class="continue-card__gradient"></div>
                <div class="continue-card__info">
                    <h4 class="continue-card__title">${escapeHtml(title)}</h4>
                    <span class="continue-card__time">${remainingMinutes} min remaining</span>
                    <div class="continue-card__progress">
                        <div class="continue-card__progress-bar" style="width: ${percent}%"></div>
                    </div>
                </div>
                <div class="continue-card__play">
                    <div class="continue-card__play-icon">
                        <svg viewBox="0 0 24 24" fill="currentColor">
                            <path d="M8 5v14l11-7z"/>
                        </svg>
                    </div>
                </div>
            </div>
        `;
    }).join('');

    // Load thumbnails/posters for continue watching items
    for (const item of items) {
        const card = elements.continueWatchingRow.querySelector(`[data-message-id="${item.messageId}"]`);
        if (!card) continue;

        // Try to find file in mediaFiles for thumbnail
        const file = mediaFiles.find(f => f.message_id === item.messageId);
        const movieData = await searchMovieInfo(item.file_name);
        const posterUrl = file ? getPosterUrl(movieData, file) : (movieData?.Poster !== 'N/A' ? movieData?.Poster : null);

        if (posterUrl) {
            const placeholder = card.querySelector('.continue-card__placeholder');
            if (placeholder) {
                const img = document.createElement('img');
                img.className = 'continue-card__poster';
                img.src = posterUrl;
                img.alt = movieData?.Title || item.file_name;
                img.loading = 'lazy';
                img.onerror = () => { img.style.display = 'none'; };
                placeholder.replaceWith(img);
            }
        }
    }
}

/**
 * Format remaining time
 */
function formatRemainingTime(seconds) {
    const mins = Math.ceil(seconds / 60);
    if (mins >= 60) {
        const hours = Math.floor(mins / 60);
        const remainMins = mins % 60;
        return `${hours}h ${remainMins}m remaining`;
    }
    return `${mins} min remaining`;
}

// ===========================================
// SOURCE MANAGEMENT
// ===========================================

/**
 * Load sources configuration from Telegram
 */
async function loadSources() {
    try {
        const config = await invoke('get_sources');
        if (config && config.sources) {
            sourcesConfig = config;
            activeSourceId = config.active_source_id || 'me';
            console.log(`Loaded ${sourcesConfig.sources.length} sources`);
            updateSourceDropdown();
        }
    } catch (error) {
        console.error('Failed to load sources:', error);
    }
}

/**
 * Save sources configuration to Telegram
 */
async function saveSources() {
    try {
        const dataJson = JSON.stringify(sourcesConfig);
        await invoke('save_sources', { data: dataJson });
        console.log('Sources config saved');
    } catch (error) {
        console.error('Failed to save sources:', error);
    }
}

/**
 * Update the source dropdown with all sources
 */
function updateSourceDropdown() {
    if (!elements.sourceSelect) return;

    elements.sourceSelect.innerHTML = sourcesConfig.sources.map(source =>
        `<option value="${source.id}" ${source.id === activeSourceId ? 'selected' : ''}>
            ${escapeHtml(source.name)}
        </option>`
    ).join('');
}

/**
 * Handle source selection change
 */
async function onSourceChange(sourceId) {
    activeSourceId = sourceId;
    sourcesConfig.active_source_id = sourceId;

    // Reset media and reload
    mediaFiles = [];
    lastMessageId = 0;
    hasMoreFiles = true;

    await loadMediaFiles(false);
    saveSources();
}

/**
 * Load media from ALL sources combined
 */
async function loadAllMedia() {
    if (isLoading) return;

    isLoading = true;
    elements.loadingMore.style.display = 'flex';

    const BATCH_SIZE_PER_SOURCE = 12;

    try {
        let allFiles = [];

        // Load from each source
        for (const source of sourcesConfig.sources) {
            try {
                let files;
                if (source.id === 'me') {
                    files = await invoke('list_media', {
                        offsetId: 0,
                        limit: BATCH_SIZE_PER_SOURCE
                    });
                } else {
                    files = await invoke('list_media_from_source', {
                        sourceId: source.id,
                        offsetId: 0,
                        limit: BATCH_SIZE_PER_SOURCE
                    });
                }

                // Add source info to each file for display
                files.forEach(f => f.sourceId = source.id);
                allFiles = [...allFiles, ...files];
            } catch (error) {
                console.error(`Failed to load from source ${source.name}:`, error);
            }
        }

        // Sort by most recent (assuming higher message_id = newer)
        allFiles.sort((a, b) => b.message_id - a.message_id);

        mediaFiles = allFiles;
        hasMoreFiles = false; // For simplicity, no pagination when loading all

        renderMovieGrid();
        renderHeroBanner();
    } catch (error) {
        console.error('Load error:', error);
    }

    isLoading = false;
    elements.loadingMore.style.display = 'none';
}

/**
 * Open Add Source modal
 */
function openAddSourceModal() {
    elements.addSourceModal.style.display = 'flex';
    elements.sourceSearchInput.value = '';
    elements.sourceSearchResults.innerHTML = '';
    renderCurrentSourcesList();
}

/**
 * Close Add Source modal
 */
function closeAddSourceModal() {
    elements.addSourceModal.style.display = 'none';
}

/**
 * Search for chats to add as source
 */
async function searchForSources(query) {
    if (!query || query.length < 2) {
        elements.sourceSearchResults.innerHTML = '';
        return;
    }

    try {
        const results = await invoke('search_chats', { query });
        renderSourceSearchResults(results);
    } catch (error) {
        console.error('Search chats error:', error);
        elements.sourceSearchResults.innerHTML = '<p class="text-muted">Search failed</p>';
    }
}

/**
 * Render search results in modal
 */
function renderSourceSearchResults(results) {
    if (results.length === 0) {
        elements.sourceSearchResults.innerHTML = '<p class="text-muted">No chats found</p>';
        return;
    }

    elements.sourceSearchResults.innerHTML = results.map(source => `
        <div class="source-result-item" data-source-id="${source.id}" data-source-type="${source.source_type}" data-source-name="${escapeHtml(source.name)}">
            <div class="source-result-info">
                <span class="source-result-name">${escapeHtml(source.name)}</span>
                <span class="source-result-type">${source.source_type}</span>
            </div>
            <button class="btn btn-secondary btn-sm">Add</button>
        </div>
    `).join('');
}

/**
 * Add a source to the configuration
 */
async function addSource(source) {
    // Check if already exists
    if (sourcesConfig.sources.some(s => s.id === source.id)) {
        console.log('Source already exists');
        return;
    }

    sourcesConfig.sources.push(source);
    await saveSources();
    renderCurrentSourcesList();

    // Reload media to include new source
    await loadAllMedia();
}

/**
 * Remove a source from configuration
 */
function removeSource(sourceId) {
    if (sourceId === 'me') return; // Can't remove default

    sourcesConfig.sources = sourcesConfig.sources.filter(s => s.id !== sourceId);

    // If active source was removed, switch to default
    if (activeSourceId === sourceId) {
        activeSourceId = 'me';
        sourcesConfig.active_source_id = 'me';
    }

    saveSources();
    updateSourceDropdown();
    renderCurrentSourcesList();
}

/**
 * Render current sources list in modal
 */
function renderCurrentSourcesList() {
    elements.currentSourcesList.innerHTML = sourcesConfig.sources.map(source => `
        <div class="current-source-item ${source.is_default ? 'is-default' : ''}" data-source-id="${source.id}">
            <div class="source-result-info">
                <span class="source-result-name">${escapeHtml(source.name)}</span>
                <span class="source-result-type">${source.source_type}</span>
            </div>
            <button class="source-remove-btn" ${source.is_default ? 'disabled' : ''} title="${source.is_default ? 'Default source' : 'Remove source'}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
            </button>
        </div>
    `).join('');
}

/**
 * Render Hero Banner with featured movie and thumbnails
 */
let featuredMovieId = null;
let featuredMovieData = null;

async function renderHeroBanner() {
    if (mediaFiles.length === 0) return;
    if (!elements.heroTitle || !elements.heroBackdrop) return; // Guard against missing elements

    // Pick first movie as featured (or random from first 5)
    const featuredFile = mediaFiles[0];
    featuredMovieId = featuredFile.message_id;

    const { title } = extractMovieTitle(featuredFile.file_name);

    // Update hero content
    if (elements.heroTitle) elements.heroTitle.textContent = title;
    if (elements.heroDescription) elements.heroDescription.textContent = 'Loading movie info...';
    if (elements.heroGenres) elements.heroGenres.innerHTML = '';

    // Fetch movie data (TMDB primary, OMDB fallback)
    const movieData = await searchMovieInfo(featuredFile.file_name);
    featuredMovieData = { file: featuredFile, omdb: movieData };

    if (movieData) {
        if (elements.heroDescription) elements.heroDescription.textContent = movieData.Plot || 'No description available';

        // Year and rating
        const meta = [];
        if (movieData.Year) meta.push(movieData.Year);
        if (movieData.Rated) meta.push(movieData.Rated);
        if (movieData.Runtime) meta.push(movieData.Runtime);
        if (elements.heroMeta) elements.heroMeta.innerHTML = `<span class="hero-badge">HD</span> ${meta.join(' • ')}`;

        // Genres
        if (movieData.Genre && elements.heroGenres) {
            elements.heroGenres.innerHTML = movieData.Genre.split(',').map(g =>
                `<span>${g.trim()}</span>`
            ).join('');
        }

        // Set backdrop (Prioritize landscape backdrop, fallback to poster)
        const backdropUrl = movieData.Backdrop || getPosterUrl(movieData, featuredFile);
        if (backdropUrl && elements.heroBackdrop) {
            elements.heroBackdrop.style.backgroundImage = `url(${backdropUrl})`;
        }
    }

    // Render thumbnail carousel (first 6 movies)
    renderHeroThumbnails();
}

/**
 * Render thumbnail carousel in hero banner
 */
async function renderHeroThumbnails() {
    if (!elements.heroThumbnails) return;

    const thumbMovies = mediaFiles.slice(0, 6);

    elements.heroThumbnails.innerHTML = thumbMovies.map((file, idx) => `
        <div class="hero-thumb ${idx === 0 ? 'active' : ''}" 
             data-message-id="${file.message_id}" 
             data-file-name="${escapeHtml(file.file_name)}">
        </div>
    `).join('');

    // Load posters async
    for (const file of thumbMovies) {
        loadThumbPoster(file);
    }

    // Start auto-rotation
    startHeroRotation();
}

/**
 * Start/Reset hero auto-rotation
 */
function startHeroRotation() {
    stopHeroRotation();
    heroRotationInterval = setInterval(() => {
        if (!elements.heroThumbnails) return;

        const thumbs = Array.from(elements.heroThumbnails.querySelectorAll('.hero-thumb'));
        if (thumbs.length === 0) return;

        let activeIndex = thumbs.findIndex(t => t.classList.contains('active'));
        // If none active (shouldn't happen), start at 0
        if (activeIndex === -1) activeIndex = 0;

        let nextIndex = (activeIndex + 1) % thumbs.length;

        const nextThumb = thumbs[nextIndex];
        if (nextThumb) {
            const messageId = parseInt(nextThumb.dataset.messageId);
            const fileName = nextThumb.dataset.fileName;
            selectHeroMovie(messageId, fileName);
        }
    }, HERO_ROTATION_DELAY);
}

function stopHeroRotation() {
    if (heroRotationInterval) {
        clearInterval(heroRotationInterval);
        heroRotationInterval = null;
    }
}

/**
 * Load poster for hero thumbnail
 */
async function loadThumbPoster(file) {
    const thumb = elements.heroThumbnails.querySelector(`[data-message-id="${file.message_id}"]`);
    if (!thumb) return;

    const movieData = await searchMovieInfo(file.file_name);
    const posterUrl = getPosterUrl(movieData, file);

    if (posterUrl) {
        const img = document.createElement('img');
        img.src = posterUrl;
        img.alt = movieData?.Title || file.file_name;
        img.loading = 'lazy';
        thumb.appendChild(img);
    }
}

/**
 * Update hero banner when thumbnail is clicked
 */
async function selectHeroMovie(messageId, fileName) {
    // Reset rotation timer
    startHeroRotation();

    // Update active state
    if (elements.heroThumbnails) {
        elements.heroThumbnails.querySelectorAll('.hero-thumb').forEach(t => {
            t.classList.toggle('active', parseInt(t.dataset.messageId) === messageId);
        });
    }

    featuredMovieId = messageId;
    const { title } = extractMovieTitle(fileName);

    elements.heroTitle.textContent = title;
    elements.heroDescription.textContent = 'Loading...';

    const movieData = await searchMovieInfo(fileName);
    const file = mediaFiles.find(f => f.message_id === messageId);
    featuredMovieData = { file, omdb: movieData };

    if (movieData) {
        elements.heroDescription.textContent = movieData.Plot || 'No description available';

        const meta = [];
        if (movieData.Year) meta.push(movieData.Year);
        if (movieData.Rated) meta.push(movieData.Rated);
        if (movieData.Runtime) meta.push(movieData.Runtime);
        elements.heroMeta.innerHTML = `<span class="hero-badge">HD</span> ${meta.join(' • ')}`;

        if (movieData.Genre) {
            elements.heroGenres.innerHTML = movieData.Genre.split(',').map(g =>
                `<span>${g.trim()}</span>`
            ).join('');
        }

        const backdropUrl = movieData.Backdrop || getPosterUrl(movieData, file);
        if (backdropUrl) {
            elements.heroBackdrop.style.backgroundImage = `url(${backdropUrl})`;
        }
    }
}

// ===========================================
// AUTH FLOW
// ===========================================

function showAuthStep(step) {
    elements.phoneStep.style.display = 'none';
    elements.codeStep.style.display = 'none';
    elements.passwordStep.style.display = 'none';

    switch (step) {
        case 'phone':
            elements.phoneStep.style.display = 'block';
            elements.authTitle.textContent = 'Enter Phone Number';
            elements.authSubtitle.textContent = 'Use your Telegram phone number with country code';
            updateStatus('connecting', 'Authenticating...');
            break;
        case 'code':
            elements.codeStep.style.display = 'block';
            elements.authTitle.textContent = 'Verification Code';
            elements.authSubtitle.textContent = 'Enter the code sent to your Telegram app';
            break;
        case 'password':
            elements.passwordStep.style.display = 'block';
            elements.authTitle.textContent = '2FA Password';
            elements.authSubtitle.textContent = 'Enter your two-factor authentication password';
            break;
    }
}

async function submitPhoneNumber() {
    const phone = elements.phoneInput.value.trim();
    if (!phone) {
        showError('Please enter your phone number');
        return;
    }

    setLoading(true);
    try {
        const result = await invoke('send_phone', { phone });
        if (result.success) {
            showAuthStep('code');
        } else {
            showError(result.error || 'Failed to send phone number');
        }
    } catch (error) {
        showError(error || 'Connection error');
    }
    setLoading(false);
}

async function submitAuthCode() {
    const code = elements.codeInput.value.trim();
    if (!code) {
        showError('Please enter the verification code');
        return;
    }

    setLoading(true);
    try {
        const result = await invoke('send_code', { code });
        if (result.success) {
            if (result.step === 'password') {
                if (result.error) { // hint
                    elements.passwordHint.textContent = `Hint: ${result.error}`;
                }
                showAuthStep('password');
            } else {
                onAuthReady();
            }
        } else {
            showError(result.error || 'Invalid code');
        }
    } catch (error) {
        showError(error || 'Connection error');
    }
    setLoading(false);
}

async function submitPassword() {
    const password = elements.passwordInput.value;
    if (!password) {
        showError('Please enter your password');
        return;
    }

    setLoading(true);
    try {
        const result = await invoke('send_password', { password });
        if (result.success) {
            onAuthReady();
        } else {
            showError(result.error || 'Invalid password');
        }
    } catch (error) {
        showError(error || 'Connection error');
    }
    setLoading(false);
}

async function logout() {
    // Logout not implemented in Rust lib currently, but we can clear UI
    mediaFiles = [];
    lastMessageId = 0;
    elements.movieGrid.innerHTML = '';
    elements.mainScreen.style.display = 'none';
    elements.playerScreen.style.display = 'none';
    elements.authScreen.style.display = 'block';
    elements.logoutBtn.style.display = 'none';
    showAuthStep('phone');
    updateStatus('offline', 'Disconnected');
}

// No polling needed for Rust implementation as commands are direct
async function checkAuthOnStart() {
    try {
        const result = await invoke('check_auth_state');
        if (result.success && result.step === 'ready') {
            onAuthReady();
        } else {
            showAuthStep('phone');
        }
    } catch (e) {
        console.error("Auth check failed", e);
        showAuthStep('phone');
    }
}

// Note: checkAuthOnStart() is called from init() after DOMContentLoaded
// to ensure Tauri bridge and backend are ready

async function onAuthReady() {
    updateStatus('online', 'Connected');
    elements.authScreen.style.display = 'none';
    elements.mainScreen.style.display = 'flex';
    elements.logoutBtn.style.display = 'block';

    // Load sources from Telegram
    await loadSources();

    // Load watch progress from Telegram
    await loadWatchProgress();

    // Load media files from all sources
    await loadMediaFiles(false);

    // Render Continue Watching
    renderContinueWatching();

    loadUserProfile();
}

async function loadUserProfile() {
    try {
        const user = await invoke('get_user_me');
        if (user) {
            const username = user.username || 'User';
            elements.userName.textContent = username;
            elements.userProfile.style.display = 'flex';

            // Hide photo element, show initials
            elements.userPhoto.style.display = 'none';

            // Create initials element if it doesn't exist
            let initialsEl = elements.userProfile.querySelector('.user-initials');
            if (!initialsEl) {
                initialsEl = document.createElement('div');
                initialsEl.className = 'user-initials';
                elements.userProfile.insertBefore(initialsEl, elements.userName);
            }
            initialsEl.textContent = username.charAt(0).toUpperCase();
        }
    } catch (e) {
        console.error('Failed to load user profile:', e);
    }
}

// ===========================================
// MEDIA FILES
// ===========================================

async function loadMediaFiles(append = false) {
    if (isLoading) return;
    if (append && !hasMoreFiles) return;

    isLoading = true;
    elements.loadingMore.style.display = 'flex';

    const BATCH_SIZE = 50;

    try {
        const offsetId = append ? lastMessageId : 0;
        let files = [];

        if (activeSourceId === 'me') {
            files = await invoke('list_media', {
                offsetId: offsetId,
                limit: BATCH_SIZE
            });
        } else {
            // Load from specific source
            files = await invoke('list_media_from_source', {
                sourceId: activeSourceId,
                offsetId: offsetId,
                limit: BATCH_SIZE
            });
        }

        if (append) {
            mediaFiles = [...mediaFiles, ...files];
        } else {
            mediaFiles = files;
        }

        if (files.length > 0) {
            lastMessageId = files[files.length - 1].message_id;
            hasMoreFiles = true;
        } else {
            hasMoreFiles = false;
        }

        if (files.length < BATCH_SIZE) {
            hasMoreFiles = false;
        }

        renderMovieGrid();
        if (!append) renderHeroBanner();

    } catch (error) {
        console.error('Load error:', error);
        hasMoreFiles = false;
    }

    isLoading = false;
    elements.loadingMore.style.display = 'none';
}

async function searchFiles(query) {
    if (!query.trim()) {
        renderMovieGrid();
        return;
    }

    isLoading = true;
    elements.loadingMore.style.display = 'flex';

    try {
        const files = await invoke('search_media', {
            query: query,
            limit: 100
        });
        mediaFiles = files;
        renderMovieGrid();
    } catch (error) {
        console.error('Search error:', error);
    }

    isLoading = false;
    elements.loadingMore.style.display = 'none';
}

// ... Sorting functions remain same

// ===========================================
// PLAYER SCREEN
// ===========================================

async function openPlayerScreen(messageId, fileName) {
    currentMessageId = messageId;

    // Direct stream URL
    currentStreamUrl = `${STREAM_BASE_URL}/stream/${messageId}`;

    elements.playerTitle.textContent = fileName;
    elements.videoPlayer.src = currentStreamUrl;

    elements.mainScreen.style.display = 'none';
    elements.playerScreen.style.display = 'flex';

    setupAudioTrackDetection();
    elements.videoPlayer.play().catch(() => { });
}

// ... Rest of player logic + openInVlc remains similar just without manual fetch calls where invoke is used


// ===========================================
// UTILITY FUNCTIONS
// ===========================================

function formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function formatDate(timestamp) {
    const date = new Date(timestamp * 1000);
    return date.toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
    });
}

function formatDuration(seconds) {
    if (!seconds) return '';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (h > 0) {
        return `${h}h ${m}m`;
    }
    return `${m}m`;
}

function showError(message) {
    elements.authError.textContent = message;
    elements.authError.style.display = 'block';
    setTimeout(() => {
        elements.authError.style.display = 'none';
    }, 5000);
}

function setLoading(loading) {
    elements.authLoading.style.display = loading ? 'flex' : 'none';
    elements.phoneBtn.disabled = loading;
    elements.codeBtn.disabled = loading;
    elements.passwordBtn.disabled = loading;
}

function updateStatus(status, text) {
    elements.statusIndicator.className = `status ${status}`;
    elements.statusIndicator.textContent = text;
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// ===========================================
// THEME MANAGEMENT
// ===========================================

function initTheme() {
    const savedTheme = localStorage.getItem('mirai-theme') || 'dark';
    setTheme(savedTheme);
}

function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('mirai-theme', theme);

    // Update icons
    if (theme === 'light') {
        elements.themeIconDark.style.display = 'none';
        elements.themeIconLight.style.display = 'block';
    } else {
        elements.themeIconDark.style.display = 'block';
        elements.themeIconLight.style.display = 'none';
    }
}

function toggleTheme() {
    const currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    setTheme(newTheme);
}

// ===========================================
// MOVIE API INTEGRATION (TMDB Primary + OMDB Fallback)
// ===========================================

const TMDB_API_KEY = '5ce9d50b730d33e675c7b5430cea4b52';
const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/w500';
const TMDB_BACKDROP_BASE = 'https://image.tmdb.org/t/p/w1280';

const OMDB_API_KEY = 'e0fcddee';
const OMDB_BASE_URL = 'https://www.omdbapi.com';

/**
 * Improved movie title extraction from filename
 */
function extractMovieTitle(filename) {
    let title = filename;

    // Remove file extension
    title = title.replace(/\.(mp4|mkv|avi|mov|wmv|flv|webm|m4v)$/i, '');

    // Extract year FIRST - before any cleaning that might remove it
    const yearMatch = title.match(/\b(19|20)\d{2}\b/);
    const year = yearMatch ? yearMatch[0] : null;

    // Remove year from title to help cleanup
    if (year) {
        title = title.replace(year, ' ');
    }

    // Remove common release group patterns at end
    title = title.replace(/[-.]?(XDMovi|YIFY|YTS|RARBG|SPARKS|GECKOS|FGT|EVO|AMZN|NF|WEB).*$/i, '');

    const patterns = [
        /\(\s*\)/g,                                                   // Empty parentheses ( )
        /\([^)]*$/g,                                                  // Unclosed parentheses at end (e.g. "(D")
        /\[.*?\]/g,                                                    // [anything]
        /\{.*?\}/g,                                                    // {anything}
        /\b(S\d{1,2}E\d{1,2}|Season\s?\d+|Episode\s?\d+)\b/gi,        // Series patterns
        /\b(1080|720|480|2160|4K|UHD|HDR|HDR10|SDR)p?\b/gi,          // Quality (optional 'p' to catch 1080 etc)
        /\b(BluRay|BRRip|BDRip|WEBRip|WEB-DL|WEBDL|HDTV|DVDRip|DVDScr|HDRip|HQ)\b/gi,  // Source
        /\b(x264|x265|H\.?264|H\.?265|HEVC|AVC|XviD|DivX|AV1)\b/gi,  // Codec
        /\b(AAC|AC3|DTS|FLAC|MP3|EAC3|TrueHD|Atmos|DD\+?5\.?1|DDP?\d\.?\d?)\b/gi,  // Audio
        /\b(Dual|Multi|Audio|Subs?|Subtitles?|English|Hindi|Tamil|Telugu|Kannada|Malayalam|Korean|Japanese)\b/gi,
        /\b(Extended|Unrated|Directors?\.?Cut|Theatrical|Remastered|IMAX)\b/gi,
        /\b(PROPER|REPACK|REAL|INTERNAL)\b/gi,
        /\b(Yamraaj|XDMovi|MoviesMod|Pahe|PSA|QxR|USURY)\b/gi,        // Common release tags
        /www\.[^\s]+/gi,                                             // URLs
    ];

    for (const pattern of patterns) {
        title = title.replace(pattern, ' ');
    }

    // Clean up separators and whitespace
    title = title.replace(/[-_.]+/g, ' ');
    title = title.replace(/\s+/g, ' ');
    title = title.trim();

    // Remove specific trailing 3-4 digit numbers (likely resolution fragments like 108)
    title = title.replace(/\s\d{3,4}$/, '');
    title = title.trim();

    // Take only first meaningful part (before weird characters)
    const parts = title.split(/[+|]/);
    title = parts[0].trim();

    // Limit length
    if (title.length > 40) {
        title = title.substring(0, 40).trim();
    }

    return { title, year }; // Return extracted year too
}

/**
 * Search TMDB API (primary)
 */
async function searchTMDB(title, year = null) {
    if (!title) return null;

    const cacheKey = `tmdb_${title.toLowerCase()}_${year || ''}`;
    if (movieCache.has(cacheKey)) {
        return movieCache.get(cacheKey);
    }

    try {
        let url = `${TMDB_BASE_URL}/search/movie?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(title)}`;
        if (year) url += `&year=${year}`;

        const response = await fetch(url);
        if (!response.ok) throw new Error('TMDB API error');

        const data = await response.json();

        if (data.results && data.results.length > 0) {
            const movie = data.results[0];
            const result = {
                Title: movie.title,
                Year: movie.release_date?.split('-')[0] || '',
                Plot: movie.overview,
                Poster: movie.poster_path ? `${TMDB_IMAGE_BASE}${movie.poster_path}` : null,
                Backdrop: movie.backdrop_path ? `${TMDB_BACKDROP_BASE}${movie.backdrop_path}` : null,
                imdbRating: movie.vote_average?.toFixed(1),
                Genre: '', // Would need another call to get genres
                source: 'tmdb'
            };
            movieCache.set(cacheKey, result);
            return result;
        }

        return null;
    } catch (error) {
        console.error('TMDB API error:', error);
        return null;
    }
}

/**
 * Search OMDB API (fallback)
 */
async function searchOMDB(title) {
    if (!title) return null;

    const cacheKey = `omdb_${title.toLowerCase()}`;
    if (movieCache.has(cacheKey)) {
        return movieCache.get(cacheKey);
    }

    try {
        const response = await fetch(
            `${OMDB_BASE_URL}?apikey=${OMDB_API_KEY}&t=${encodeURIComponent(title)}&type=movie`
        );
        const data = await response.json();

        if (data.Response === 'True') {
            data.source = 'omdb';
            movieCache.set(cacheKey, data);
            return data;
        }

        // Try search
        const searchResponse = await fetch(
            `${OMDB_BASE_URL}?apikey=${OMDB_API_KEY}&s=${encodeURIComponent(title)}&type=movie`
        );
        const searchData = await searchResponse.json();

        if (searchData.Response === 'True' && searchData.Search?.length > 0) {
            const firstResult = searchData.Search[0];
            const detailResponse = await fetch(
                `${OMDB_BASE_URL}?apikey=${OMDB_API_KEY}&i=${firstResult.imdbID}`
            );
            const detailData = await detailResponse.json();

            if (detailData.Response === 'True') {
                detailData.source = 'omdb';
                movieCache.set(cacheKey, detailData);
                return detailData;
            }
        }

        movieCache.set(cacheKey, null);
        return null;
    } catch (error) {
        console.error('OMDB API error:', error);
        return null;
    }
}

/**
 * Search movie info - TMDB first, then OMDB fallback
 */
async function searchMovieInfo(filename) {
    const { title, year } = extractMovieTitle(filename);
    if (!title || title.length < 2) return null;

    // Try TMDB first
    let result = await searchTMDB(title, year);
    if (result) return result;

    // Fallback to OMDB
    result = await searchOMDB(title);
    return result;
}

function getPosterUrl(movieData, file = null) {
    // Priority 1: Movie API poster
    if (movieData?.Poster && movieData.Poster !== 'N/A') {
        return movieData.Poster;
    }

    // Priority 2: Telegram's own thumbnail (fallback)
    if (file?.has_thumb) {
        return `${BACKEND_URL}/thumb/${file.message_id}`;
    }

    return null;
}

// ===========================================
// AUTH FLOW
// ===========================================

function showAuthStep(step) {
    elements.phoneStep.style.display = 'none';
    elements.codeStep.style.display = 'none';
    elements.passwordStep.style.display = 'none';

    switch (step) {
        case 'phone':
            elements.phoneStep.style.display = 'block';
            elements.authTitle.textContent = 'Enter Phone Number';
            elements.authSubtitle.textContent = 'Use your Telegram phone number with country code';
            updateStatus('connecting', 'Authenticating...');
            break;
        case 'code':
            elements.codeStep.style.display = 'block';
            elements.authTitle.textContent = 'Verification Code';
            elements.authSubtitle.textContent = 'Enter the code sent to your Telegram app';
            break;
        case 'password':
            elements.passwordStep.style.display = 'block';
            elements.authTitle.textContent = '2FA Password';
            elements.authSubtitle.textContent = 'Enter your two-factor authentication password';
            break;
    }
}

// Legacy functions removed (duplicated and updated above)


function sortFiles(files, sortKey) {
    const sorted = [...files];
    switch (sortKey) {
        case 'date-desc':
            sorted.sort((a, b) => b.date - a.date);
            break;
        case 'date-asc':
            sorted.sort((a, b) => a.date - b.date);
            break;
        case 'size-desc':
            sorted.sort((a, b) => b.file_size - a.file_size);
            break;
        case 'size-asc':
            sorted.sort((a, b) => a.file_size - b.file_size);
            break;
        case 'name-asc':
            sorted.sort((a, b) => a.file_name.localeCompare(b.file_name));
            break;
        case 'name-desc':
            sorted.sort((a, b) => b.file_name.localeCompare(a.file_name));
            break;
    }
    return sorted;
}

// ===========================================
// MOVIE GRID RENDERING
// ===========================================

async function renderMovieGrid() {
    if (mediaFiles.length === 0) {
        if (elements.emptyState) elements.emptyState.style.display = 'flex';
        // Clear sections if empty
        if (elements.latestReleasesRow) elements.latestReleasesRow.innerHTML = '';
        if (elements.movieGrid) elements.movieGrid.innerHTML = '';
        return;
    }
    if (elements.emptyState) elements.emptyState.style.display = 'none';

    // Sort files logic
    let sorted = [...mediaFiles];
    if (currentSort === 'date-desc') {
        sorted.sort((a, b) => b.message_id - a.message_id);
    } else if (currentSort === 'date-asc') {
        sorted.sort((a, b) => a.message_id - b.message_id);
    } else if (currentSort === 'size-desc') {
        sorted.sort((a, b) => b.file_size - a.file_size);
    }

    // 1. Render Latest Releases (Top 15) to Horizontal Row
    if (elements.latestReleasesRow) {
        renderSectionRow(sorted.slice(0, 15), elements.latestReleasesRow);
    }

    // 2. Render Main Grid (All Movies)
    if (elements.movieGrid) {
        elements.movieGrid.innerHTML = sorted.map((file, index) => `
            <div class="movie-card movie-card--skeleton" data-index="${index}"></div>
        `).join('');

        for (let i = 0; i < sorted.length; i++) {
            const file = sorted[i];
            const movieData = await searchMovieInfo(file.file_name);

            updateMovieCard(file, movieData, i, elements.movieGrid, 'grid');

            // Batch rendering for grid to prevent freeze
            if (i % 8 === 0) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
    }
}

/**
 * Render a horizontal scrolling row of movies
 */
async function renderSectionRow(files, container) {
    if (!container) return;

    // Render Skeletons first
    container.innerHTML = files.map((file, index) => `
        <div class="movie-card movie-card--skeleton" data-row-index="${index}"></div>
    `).join('');

    // Update with data
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const movieData = await searchMovieInfo(file.file_name);
        updateMovieCard(file, movieData, i, container, 'row');
    }
}

function updateMovieCard(file, movieData, index, container, type = 'grid') {
    const selector = type === 'row' ? `[data-row-index="${index}"]` : `[data-index="${index}"]`;
    const card = container.querySelector(selector);
    if (!card) return;

    // Prioritize Telegram thumbnail, fallback to API poster
    const posterUrl = getPosterUrl(movieData, file);
    const { title: extractedTitle } = extractMovieTitle(file.file_name);
    const title = movieData?.Title || extractedTitle;
    const year = movieData?.Year || '';
    const rating = movieData?.imdbRating || '';
    const duration = movieData?.Runtime || formatDuration(file.duration);
    const genre = movieData?.Genre || '';

    card.className = 'movie-card';
    card.dataset.messageId = file.message_id;
    card.dataset.fileName = file.file_name;
    card.innerHTML = `
        ${posterUrl
            ? `<img class="movie-card__poster" src="${posterUrl}" alt="${escapeHtml(title)}" loading="lazy" onerror="this.onerror=null; this.parentElement.classList.add('poster-error');">`
            : `<div class="movie-card__placeholder">
                 <div class="movie-card__placeholder-icon">
                   <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                     <rect x="2" y="4" width="20" height="16" rx="2"/>
                     <path d="M2 8h20M2 12h20M7 4v16"/>
                   </svg>
                 </div>
                 <span class="movie-card__placeholder-title">${escapeHtml(title)}</span>
               </div>`
        }
        <div class="movie-card__gradient"></div>
        <div class="movie-card__info">
            <h3 class="movie-card__title">${escapeHtml(title)}</h3>
            <div class="movie-card__meta">
                ${year ? `<span>${year}</span>` : ''}
                ${rating && rating !== 'N/A' ? `<span>⭐ ${rating}</span>` : ''}
                ${duration && duration !== 'N/A' ? `<span>${duration}</span>` : ''}
            </div>
            ${genre ? `
                <div class="movie-card__genres">
                    ${genre.split(',').slice(0, 2).map(g => `<span class="genre-tag">${g.trim()}</span>`).join('')}
                </div>
            ` : ''}
        </div>
        <div class="movie-card__play-overlay">
            <div class="movie-card__play-icon">
                <svg viewBox="0 0 24 24" fill="currentColor" width="32" height="32">
                    <path d="M8 5v14l11-7z"/>
                </svg>
            </div>
        </div>
    `;

    // Make entire card clickable
    card.onclick = () => {
        openPlayerScreen(file.message_id, file.file_name);
    };

    card.dataset.omdb = JSON.stringify(movieData || {});
}

// ===========================================
// PLAYER SCREEN
// ===========================================

async function openPlayerScreen(messageId, fileName) {
    currentMessageId = messageId;
    currentFileName = fileName;  // Store for progress tracking

    // Build streaming URL - direct to Rust backend
    currentStreamUrl = `${BACKEND_URL}/stream/${messageId}`;

    elements.playerTitle.textContent = fileName;
    elements.videoPlayer.src = currentStreamUrl;

    // Hide main, show player
    elements.mainScreen.style.display = 'none';
    elements.playerScreen.style.display = 'flex';

    // Setup audio track detection
    setupAudioTrackDetection();

    // Start progress tracking
    startProgressTracking();

    // Resume from saved position if available
    const savedPosition = getSavedPosition(messageId);
    if (savedPosition > 0) {
        elements.videoPlayer.addEventListener('loadedmetadata', function onLoaded() {
            elements.videoPlayer.removeEventListener('loadedmetadata', onLoaded);
            elements.videoPlayer.currentTime = savedPosition;
            console.log(`Resuming playback from ${savedPosition.toFixed(1)}s`);
        });
    }

    // Auto play
    elements.videoPlayer.play().catch(() => { });
}

function setupAudioTrackDetection() {
    const video = elements.videoPlayer;
    const audioTrackContainer = document.getElementById('audio-track-container');
    const audioTrackSelect = document.getElementById('audio-track-select');
    const playerTip = document.getElementById('player-tip');

    // Reset
    audioTrackContainer.style.display = 'none';
    audioTrackSelect.innerHTML = '<option value="0">Default</option>';
    if (playerTip) playerTip.style.display = 'none';

    // Listen for loadedmetadata to detect audio tracks
    video.addEventListener('loadedmetadata', function onMetadata() {
        video.removeEventListener('loadedmetadata', onMetadata);

        // Check if audioTracks API is supported
        if (video.audioTracks && video.audioTracks.length > 0) {
            console.log(`Found ${video.audioTracks.length} audio tracks`);

            if (video.audioTracks.length > 1) {
                // Multiple audio tracks available
                audioTrackSelect.innerHTML = '';

                for (let i = 0; i < video.audioTracks.length; i++) {
                    const track = video.audioTracks[i];
                    const option = document.createElement('option');
                    option.value = i;
                    option.textContent = track.label || track.language || `Track ${i + 1}`;
                    if (track.enabled) {
                        option.selected = true;
                    }
                    audioTrackSelect.appendChild(option);
                }

                audioTrackContainer.style.display = 'flex';

                // Handle track switching
                audioTrackSelect.onchange = function () {
                    const selectedIndex = parseInt(this.value);
                    for (let i = 0; i < video.audioTracks.length; i++) {
                        video.audioTracks[i].enabled = (i === selectedIndex);
                    }
                    console.log(`Switched to audio track ${selectedIndex}`);
                };
            }
        } else {
            // audioTracks API not supported or single track
            console.log('audioTracks API not available or single track');
            if (playerTip) playerTip.style.display = 'block';
        }
    });
}

function closePlayerScreen() {
    // Save final progress before closing
    const video = elements.videoPlayer;
    if (currentMessageId && video.currentTime > 0 && video.duration > 0) {
        updateVideoProgress(currentMessageId, video.currentTime, video.duration, currentFileName);
        saveWatchProgress();
    }

    // Stop progress tracking
    stopProgressTracking();

    video.pause();
    video.src = '';
    elements.playerScreen.style.display = 'none';
    elements.mainScreen.style.display = 'flex';

    // Refresh Continue Watching section
    renderContinueWatching();

    currentMessageId = null;
    currentStreamUrl = null;
    currentFileName = null;

    // Hide audio track selector
    const audioTrackContainer = document.getElementById('audio-track-container');
    if (audioTrackContainer) audioTrackContainer.style.display = 'none';
    const playerTip = document.getElementById('player-tip');
    if (playerTip) playerTip.style.display = 'none';
}

async function openInVlc() {
    if (!currentStreamUrl) return;
    elements.videoPlayer.pause();

    try {
        if (window.__TAURI__) {
            const { invoke } = window.__TAURI__.core;
            await invoke('open_in_player', { player: 'vlc', url: currentStreamUrl });
            console.log('Opened in VLC');
        } else {
            await navigator.clipboard.writeText(currentStreamUrl);
            alert(`Stream URL copied to clipboard!\n\nOpen VLC and use:\nMedia → Open Network Stream\n\nURL: ${currentStreamUrl}`);
        }
    } catch (error) {
        console.error('VLC error:', error);
        // Fallback: copy URL
        await navigator.clipboard.writeText(currentStreamUrl);
        alert(`Could not open VLC directly. URL copied to clipboard:\n${currentStreamUrl}`);
    }
}

async function openInMpv() {
    if (!currentStreamUrl) return;
    elements.videoPlayer.pause();

    try {
        if (window.__TAURI__) {
            const { invoke } = window.__TAURI__.core;
            await invoke('open_in_player', { player: 'mpv', url: currentStreamUrl });
            console.log('Opened in mpv');
        } else {
            await navigator.clipboard.writeText(currentStreamUrl);
            alert(`Stream URL copied to clipboard!\n\nRun in terminal:\nmpv "${currentStreamUrl}"`);
        }
    } catch (error) {
        console.error('mpv error:', error);
        // Fallback: copy URL
        await navigator.clipboard.writeText(currentStreamUrl);
        alert(`Could not open mpv directly. URL copied to clipboard:\n${currentStreamUrl}`);
    }
}

function copyStreamUrl() {
    if (!currentStreamUrl) return;
    navigator.clipboard.writeText(currentStreamUrl).then(() => {
        const btn = elements.copyUrl;
        const originalText = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => {
            btn.textContent = originalText;
        }, 2000);
    });
}

// ===========================================
// EVENT LISTENERS
// ===========================================

function setupEventListeners() {
    // Auth buttons
    elements.phoneBtn.addEventListener('click', submitPhoneNumber);
    elements.codeBtn.addEventListener('click', submitAuthCode);
    elements.passwordBtn.addEventListener('click', submitPassword);
    elements.logoutBtn.addEventListener('click', logout);

    // Enter key handling
    elements.phoneInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') submitPhoneNumber();
    });
    elements.codeInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') submitAuthCode();
    });
    elements.passwordInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') submitPassword();
    });

    // Search
    let searchTimeout;
    elements.searchInput?.addEventListener('input', (e) => {
        clearTimeout(searchTimeout);
        searchTimeout = setTimeout(() => {
            searchFiles(e.target.value);
        }, 300);
    });

    // Sort (only if element exists)
    elements.sortSelect?.addEventListener('change', (e) => {
        currentSort = e.target.value;
        renderMovieGrid();
    });

    // Movie grid click handling
    elements.movieGrid.addEventListener('click', (e) => {
        const card = e.target.closest('.movie-card');
        if (card && !card.classList.contains('movie-card--skeleton')) {
            const messageId = parseInt(card.dataset.messageId);
            const fileName = card.dataset.fileName;
            openPlayerScreen(messageId, fileName);
        }
    });

    // Continue Watching row click handling
    elements.continueWatchingRow?.addEventListener('click', (e) => {
        const card = e.target.closest('.continue-card');
        if (card) {
            const messageId = parseInt(card.dataset.messageId);
            const fileName = card.dataset.fileName;
            openPlayerScreen(messageId, fileName);
        }
    });

    // Hero thumbnails click handling
    elements.heroThumbnails?.addEventListener('click', (e) => {
        const thumb = e.target.closest('.hero-thumb');
        if (thumb) {
            const messageId = parseInt(thumb.dataset.messageId);
            const fileName = thumb.dataset.fileName;
            selectHeroMovie(messageId, fileName);
        }
    });

    // Hero Play button
    elements.heroPlayBtn?.addEventListener('click', () => {
        if (featuredMovieData?.file) {
            openPlayerScreen(featuredMovieData.file.message_id, featuredMovieData.file.file_name);
        }
    });

    // Sidebar navigation
    elements.sidebarItems.forEach(item => {
        item.addEventListener('click', () => {
            const view = item.dataset.view;

            // Update active state
            elements.sidebarItems.forEach(i => i.classList.remove('active'));
            item.classList.add('active');

            // Toggle views
            if (view === 'search') {
                elements.searchView.style.display = 'block';
                elements.heroBanner.style.display = 'none';
                elements.continueWatchingSection.style.display = 'none';
                elements.allMoviesSection.style.display = 'none';
                elements.searchInput?.focus();
            } else if (view === 'home') {
                elements.searchView.style.display = 'none';
                elements.heroBanner.style.display = 'block';
                elements.allMoviesSection.style.display = 'block';
                renderContinueWatching();
            }
        });
    });

    // Source selector change
    elements.sourceSelect?.addEventListener('change', (e) => {
        onSourceChange(e.target.value);
    });

    // Add Source button
    elements.addSourceBtn?.addEventListener('click', openAddSourceModal);

    // Close Source Modal
    elements.closeSourceModal?.addEventListener('click', closeAddSourceModal);

    // Modal backdrop click to close
    elements.addSourceModal?.querySelector('.modal-backdrop')?.addEventListener('click', closeAddSourceModal);

    // Source search input
    let sourceSearchTimeout;
    elements.sourceSearchInput?.addEventListener('input', (e) => {
        clearTimeout(sourceSearchTimeout);
        sourceSearchTimeout = setTimeout(() => {
            searchForSources(e.target.value);
        }, 300);
    });

    // Add source from search results
    elements.sourceSearchResults?.addEventListener('click', (e) => {
        const item = e.target.closest('.source-result-item');
        if (item && (e.target.tagName === 'BUTTON' || e.target.closest('button'))) {
            const source = {
                id: item.dataset.sourceId,
                source_type: item.dataset.sourceType,
                name: item.dataset.sourceName,
                is_default: false
            };
            addSource(source);
        }
    });

    // Remove source from current sources list
    elements.currentSourcesList?.addEventListener('click', (e) => {
        const removeBtn = e.target.closest('.source-remove-btn');
        if (removeBtn && !removeBtn.disabled) {
            const item = removeBtn.closest('.current-source-item');
            if (item) {
                removeSource(item.dataset.sourceId);
            }
        }
    });

    // Infinite scroll
    document.querySelector('.movie-grid-container')?.addEventListener('scroll', (e) => {
        const { scrollTop, scrollHeight, clientHeight } = e.target;
        if (scrollTop + clientHeight >= scrollHeight - 200 && !isLoading) {
            loadMediaFiles(true);
        }
    });

    // Player controls
    elements.playerBack.addEventListener('click', closePlayerScreen);
    elements.playVlc.addEventListener('click', openInVlc);
    elements.playMpv.addEventListener('click', openInMpv);
    elements.copyUrl.addEventListener('click', copyStreamUrl);

    // Escape key
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if (elements.playerScreen.style.display === 'flex') {
                closePlayerScreen();
            }
        }
    });

    // Theme toggle
    elements.themeToggle?.addEventListener('click', toggleTheme);
}

// ===========================================
// INITIALIZE
// ===========================================

async function init() {
    // Initialize theme first
    initTheme();

    setupEventListeners();

    // Wait for Telegram client to be initialized
    console.log('Waiting for Telegram client to initialize...');
    try {
        const clientReady = await invoke('wait_for_client_ready');
        if (clientReady) {
            console.log('Telegram client ready');
        } else {
            console.warn('Timeout waiting for client, proceeding anyway...');
        }
    } catch (error) {
        console.error('Error waiting for client:', error);
    }

    // Trigger auth check
    checkAuthOnStart();
}

document.addEventListener('DOMContentLoaded', init);
