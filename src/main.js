/**
 * TeleDrive - Frontend JavaScript
 * Movie streaming UI with Pyrogram backend
 * Uses HTTP API instead of Tauri invoke for backend communication
 */

// ===========================================
// CONFIGURATION
// ===========================================

let backendUrl = '';

// ===========================================
// STATE
// ===========================================

let mediaFiles = [];
let isLoading = false;
let backendToken = '';

// ===========================================
// OPTIMIZED MOVIE CACHE WITH TTL (L1 memory + L2 localStorage)
// ===========================================

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours TTL for localStorage
const CACHE_MEMORY_TTL_MS = 5 * 60 * 1000; // 5 minutes for in-memory
const CACHE_LS_PREFIX = 'mirai_mc_';
const CACHE_LS_MAX = 300; // max entries in localStorage

// L1: fast in-memory cache
const movieCache = new Map();

// Request deduplication for in-flight movie info requests
const pendingMovieRequests = new Map();

/**
 * Get from cache — checks L1 memory first, then L2 localStorage
 */
function getCacheItem(key) {
    const now = Date.now();

    // L1: in-memory (fast)
    const memItem = movieCache.get(key);
    if (memItem) {
        if (now - memItem.timestamp < CACHE_MEMORY_TTL_MS) return memItem.data;
        movieCache.delete(key);
    }

    // L2: localStorage (survives reload, 24h TTL)
    try {
        const raw = localStorage.getItem(CACHE_LS_PREFIX + key);
        if (raw) {
            const item = JSON.parse(raw);
            if (now - item.timestamp < CACHE_TTL_MS) {
                // Promote to L1
                movieCache.set(key, { data: item.data, timestamp: now });
                return item.data;
            }
            localStorage.removeItem(CACHE_LS_PREFIX + key);
        }
    } catch { /* localStorage unavailable */ }

    return null;
}

/**
 * Set cache item — writes to L1 memory and L2 localStorage
 */
function setCacheItem(key, data) {
    const now = Date.now();

    // Cap in-memory cache to prevent unbounded growth
    if (movieCache.size >= CACHE_LS_MAX) {
        const oldest = [...movieCache.entries()]
            .sort((a, b) => a[1].timestamp - b[1].timestamp)
            .slice(0, Math.max(1, Math.floor(movieCache.size * 0.2)));
        oldest.forEach(([k]) => movieCache.delete(k));
    }

    movieCache.set(key, { data, timestamp: now });

    // Only persist non-null results (null = API miss, no point storing long-term)
    if (data !== null) {
        try {
            localStorage.setItem(CACHE_LS_PREFIX + key, JSON.stringify({ data, timestamp: now }));
        } catch (e) {
            // Storage full — evict oldest entries
            evictOldestCacheEntries();
            try { localStorage.setItem(CACHE_LS_PREFIX + key, JSON.stringify({ data, timestamp: now })); } catch { }
        }
    }
}

/**
 * Evict oldest localStorage cache entries when storage is full
 */
function evictOldestCacheEntries() {
    try {
        const entries = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k?.startsWith(CACHE_LS_PREFIX)) {
                try {
                    const item = JSON.parse(localStorage.getItem(k));
                    entries.push({ key: k, timestamp: item.timestamp });
                } catch { localStorage.removeItem(k); }
            }
        }
        // Remove oldest 20%
        entries.sort((a, b) => a.timestamp - b.timestamp);
        entries.slice(0, Math.max(1, Math.floor(entries.length * 0.2))).forEach(e => localStorage.removeItem(e.key));
    } catch { }
}

/**
 * Clear expired cache entries (L1 memory + L2 localStorage)
 */
function cleanExpiredCache() {
    const now = Date.now();

    // L1 cleanup
    for (const [key, item] of movieCache.entries()) {
        if (now - item.timestamp > CACHE_MEMORY_TTL_MS) movieCache.delete(key);
    }

    // L2 cleanup (cap at CACHE_LS_MAX entries)
    try {
        const entries = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k?.startsWith(CACHE_LS_PREFIX)) {
                try {
                    const item = JSON.parse(localStorage.getItem(k));
                    if (now - item.timestamp > CACHE_TTL_MS) {
                        localStorage.removeItem(k);
                    } else {
                        entries.push({ key: k, timestamp: item.timestamp });
                    }
                } catch { localStorage.removeItem(k); }
            }
        }
        // Trim to max size
        if (entries.length > CACHE_LS_MAX) {
            entries.sort((a, b) => a.timestamp - b.timestamp);
            entries.slice(0, entries.length - CACHE_LS_MAX).forEach(e => localStorage.removeItem(e.key));
        }
    } catch { }
}

// Clean cache every 10 minutes
setInterval(cleanExpiredCache, 10 * 60 * 1000);

/**
 * Build stream URL with quality parameter
 */
function buildBackendUrl(path, params = {}) {
    if (!backendUrl) {
        throw new Error('Local backend URL is not initialized');
    }
    const url = new URL(path, backendUrl);

    if (backendToken) {
        url.searchParams.set('token', backendToken);
    }

    Object.entries(params).forEach(([key, value]) => {
        if (value !== null && value !== undefined && value !== '') {
            url.searchParams.set(key, value);
        }
    });

    return url.toString();
}

function buildStreamUrl(messageId, sourceId = null) {
    const file = mediaFiles.find(item => item.message_id === messageId);
    return buildBackendUrl(`/stream/${messageId}`, {
        source: sourceId,
        filename: file?.file_name || currentFileName,
    });
}

async function downloadFile(messageId, fileName, sourceId = null) {
    const button = document.querySelector(`[data-message-id="${messageId}"] [data-download]`);
    if (button) {
        button.disabled = true;
        button.classList.add('is-downloading');
    }
    scheduleDownloadsPanelRefresh();

    try {
        const item = await invoke('download_offline', {
            messageId,
            sourceId: sourceId && sourceId !== 'me' ? sourceId : null,
            fileName: fileName || `video_${messageId}.mp4`
        });
        offlineFiles.set(`${item.source_id}:${item.message_id}`, item);
        await refreshStorageAnalytics();
        console.log('Saved for offline viewing:', item.local_path);
    } catch (error) {
        const message = errorMessage(error);
        // Cancelling is a user action, not a failure worth an alert.
        if (!/cancel/i.test(message)) {
            showError(`Download failed: ${message}`);
        }
    } finally {
        if (button) {
            button.disabled = false;
            button.classList.remove('is-downloading');
            button.style.removeProperty('--download-progress');
            button.title = 'Download';
        }
        setTimeout(refreshDownloadsPanel, 250);
    }
}

let currentMessageId = null;
let currentStreamUrl = null;
const offlineFiles = new Map();
let liveSyncUnlisten = null;

let currentFileName = null;  // Track current playing file name

// ===========================================
// CONTINUE WATCHING / DOWNLOADS
// ===========================================

// Saved playback positions, keyed "source:messageId".
let resumeEntries = [];
const resumeMap = new Map();
// Resume entry for the file currently shown in the detail modal.
let detailResume = null;
// Debounce handle for re-rendering the downloads panel on progress events.
let downloadsPanelTimer = null;

function resumeKey(sourceId, messageId) {
    return `${sourceId && sourceId !== 'me' ? sourceId : 'me'}:${messageId}`;
}

function resolveSourceId(messageId, sourceIdOverride = null) {
    const mediaFile = mediaFiles.find(file => file.message_id === messageId);
    if (sourceIdOverride && sourceIdOverride !== 'me') return sourceIdOverride;
    if (activeSourceId && activeSourceId !== 'me') return activeSourceId;
    return mediaFile?.sourceId || 'me';
}

function fileResume(file) {
    return resumeMap.get(resumeKey(file?.sourceId, file?.message_id)) || null;
}

function resumeProgressHTML(file) {
    const entry = fileResume(file);
    if (!entry) return '';
    let pct;
    if (entry.position_secs > 0 && entry.duration > 0) {
        pct = (entry.position_secs / entry.duration) * 100;
    } else if (entry.file_size > 0) {
        pct = (entry.position_bytes / entry.file_size) * 100;
    } else {
        return '';
    }
    pct = Math.max(2, Math.min(100, pct));
    return `<div class="movie-card__progress"><span style="width:${pct.toFixed(1)}%"></span></div>`;
}

function formatClock(seconds) {
    if (!seconds || seconds < 0) return '0:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${m}:${String(s).padStart(2, '0')}`;
}

async function loadResumeEntries() {
    try {
        resumeEntries = await invoke('list_resume') || [];
    } catch (error) {
        console.warn('Could not load playback positions:', error);
        resumeEntries = [];
    }
    resumeMap.clear();
    resumeEntries.forEach(entry => resumeMap.set(resumeKey(entry.source_id, entry.message_id), entry));
}

/**
 * Rail of half-watched titles, matched against the library so we only show
 * files we can actually open from here.
 */
async function renderContinueWatching(reload = true) {
    const section = document.getElementById('continue-watching-section');
    const row = document.getElementById('continue-watching-row');
    if (!section || !row) return;

    if (reload) await loadResumeEntries();

    const byKey = new Map(mediaFiles.map(file => [resumeKey(file.sourceId, file.message_id), file]));
    const files = resumeEntries
        .map(entry => byKey.get(resumeKey(entry.source_id, entry.message_id)))
        .filter(Boolean);

    if (files.length === 0 || currentView !== 'home') {
        section.style.display = 'none';
        row.innerHTML = '';
        return;
    }

    section.style.display = 'block';
    await renderSectionRowOptimized(files, row);
}

/** Fill the Downloads section of the settings page. */
async function refreshDownloadsPanel() {
    const list = document.getElementById('downloads-list');
    const empty = document.getElementById('downloads-empty');
    if (!list) return;

    let active = [];
    try { active = await invoke('list_active_downloads') || []; } catch (error) { console.warn('Active downloads unavailable:', error); }

    let done = [];
    try { done = await refreshOfflineFiles() || []; } catch (error) { console.warn('Offline index unavailable:', error); }

    if (active.length === 0 && done.length === 0) {
        list.innerHTML = '';
        if (empty) empty.style.display = 'block';
        return;
    }
    if (empty) empty.style.display = 'none';

    const activeRows = active.map(item => {
        const pct = item.total > 0 ? Math.min(100, Math.floor((item.downloaded / item.total) * 100)) : 0;
        const size = item.total > 0
            ? `${formatBytes(item.downloaded)} / ${formatBytes(item.total)}`
            : formatBytes(item.downloaded);
        return `
            <div class="download-row">
                <div class="download-row__info">
                    <span class="download-row__name">${escapeHtml(item.file_name)}</span>
                    <span class="download-row__meta">${size} · ${pct}%</span>
                    <div class="download-row__bar"><span style="width:${pct}%"></span></div>
                </div>
                <button class="download-row__action" type="button"
                    data-cancel-message="${item.message_id}"
                    data-cancel-source="${escapeHtml(item.source_id)}">Cancel</button>
            </div>`;
    }).join('');

    const doneRows = done.map(item => `
        <div class="download-row download-row--done">
            <div class="download-row__info">
                <span class="download-row__name">${escapeHtml(item.file_name)}</span>
                <span class="download-row__meta">${formatBytes(item.file_size)} · saved offline</span>
            </div>
            <span class="download-row__badge">✓</span>
        </div>`).join('');

    list.innerHTML = activeRows + doneRows;

    list.querySelectorAll('[data-cancel-message]').forEach(btn => {
        btn.addEventListener('click', async () => {
            btn.disabled = true;
            try {
                await invoke('cancel_download', {
                    messageId: Number(btn.dataset.cancelMessage),
                    sourceId: btn.dataset.cancelSource === 'me' ? null : btn.dataset.cancelSource
                });
            } catch (error) {
                console.warn('Cancel failed:', error);
            }
            setTimeout(refreshDownloadsPanel, 300);
        });
    });
}

function scheduleDownloadsPanelRefresh() {
    if (downloadsPanelTimer) return;
    downloadsPanelTimer = setTimeout(() => {
        downloadsPanelTimer = null;
        if (document.getElementById('downloads-list') && elements.settingsView?.style.display === 'block') {
            refreshDownloadsPanel();
        }
    }, 400);
}

/** One global listener: updates card rings and the downloads panel live. */
function startDownloadProgressTracking() {
    listen('download-progress', ({ payload }) => {
        if (!payload) return;

        const button = document.querySelector(`[data-message-id="${payload.messageId}"] [data-download]`);
        if (button && payload.total) {
            const pct = Math.max(0, Math.min(100, Math.floor((payload.downloaded / payload.total) * 100)));
            button.classList.add('is-downloading');
            button.style.setProperty('--download-progress', `${pct}%`);
            button.title = `Downloading… ${pct}%`;
        }

        scheduleDownloadsPanelRefresh();
    });
}

// Source Management State
let sourcesConfig = { version: 1, sources: [{ id: 'me', source_type: 'saved', name: 'Saved Messages', is_default: true }], active_source_id: 'me' };
let activeSourceId = 'me';
let heroRotationInterval = null;
const HERO_ROTATION_DELAY = 8000;
let movieGridRenderGeneration = 0;
let currentView = 'home';
let libraryFilter = 'all';
let librarySort = 'recent';
let libraryStats = { movies: 0, series: 0 };
let toastTimer = null;
const dialogStack = [];
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// ===========================================
// DOM ELEMENTS
// ===========================================

const elements = {
    // Auth
    authScreen: document.getElementById('auth-screen'),
    mainScreen: document.getElementById('main-screen'),
    statusIndicator: document.getElementById('status-indicator'),
    logoutBtn: document.getElementById('logout-btn'),

    // Auth steps
    qrStep: document.getElementById('qr-step'),
    phoneStep: document.getElementById('phone-step'),
    codeStep: document.getElementById('code-step'),
    passwordStep: document.getElementById('password-step'),

    // Auth inputs
    phoneInput: document.getElementById('phone-input'),
    codeInput: document.getElementById('code-input'),
    passwordInput: document.getElementById('password-input'),
    passwordHint: document.getElementById('password-hint'),
    qrCode: document.getElementById('qr-code'),
    qrStatus: document.getElementById('qr-status'),
    qrCountdown: document.getElementById('qr-countdown'),

    // Auth UI
    authTitle: document.getElementById('auth-title'),
    authSubtitle: document.getElementById('auth-subtitle'),
    authError: document.getElementById('auth-error'),
    authLoading: document.getElementById('auth-loading'),

    // Buttons
    phoneBtn: document.getElementById('phone-btn'),
    useQrBtn: document.getElementById('use-qr-btn'),
    qrBtn: document.getElementById('qr-retry-btn'),
    usePhoneBtn: document.getElementById('use-phone-btn'),
    codeBtn: document.getElementById('code-btn'),
    passwordBtn: document.getElementById('password-btn'),

    // Main
    searchInput: document.getElementById('search-input'),
    sortSelect: document.getElementById('sort-select'),
    movieGrid: document.getElementById('movie-grid'),
    loadingMore: document.getElementById('loading-more'),
    emptyState: document.getElementById('empty-state'),
    // Home Sections
    latestReleasesRow: document.getElementById('latest-releases-row'),
    topRatedSection: document.getElementById('top-rated-section'),
    topRatedRow: document.getElementById('top-rated-row'),
    actionSection: document.getElementById('action-movies-section'),
    actionRow: document.getElementById('action-movies-row'),
    allMoviesSection: document.getElementById('all-movies-section'),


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
    searchSectionTitle: document.getElementById('search-section-title'),
    searchResults: document.getElementById('search-results'),
    searchEmpty: document.getElementById('search-empty'),

    // Sources Page
    sourcesView: document.getElementById('sources-view'),
    mySourcesGrid: document.getElementById('my-sources-grid'),
    sourcesEmpty: document.getElementById('sources-empty'),
    discoverSourcesBtn: document.getElementById('discover-sources-btn'),
    discoverSourcesGrid: document.getElementById('discover-sources-grid'),
    discoverSourcesLoading: document.getElementById('discover-sources-loading'),
    discoverSearchInput: document.getElementById('discover-search-input'),

    // Source Movies View
    sourceMoviesView: document.getElementById('source-movies-view'),
    sourceMoviesBack: document.getElementById('source-movies-back'),
    sourceMoviesTitle: document.getElementById('source-movies-title'),
    sourceMoviesLoading: document.getElementById('source-movies-loading'),
    sourceMoviesGrid: document.getElementById('source-movies-grid'),

    addSourceModal: document.getElementById('add-source-modal'),
    closeSourceModal: document.getElementById('close-source-modal'),
    sourceSearchInput: document.getElementById('source-search-input'),
    sourceSearchResults: document.getElementById('source-search-results'),
    currentSourcesList: document.getElementById('current-sources-list'),

    // Settings
    settingsView: document.getElementById('settings-view'),
    settingsBtn: document.getElementById('settings-btn'),
    settingsUserAvatar: document.getElementById('settings-user-avatar'),
    settingsUserName: document.getElementById('settings-user-name'),
    themeToggleCheckbox: document.getElementById('theme-toggle-checkbox'),
    sidebarUserInitials: document.getElementById('sidebar-user-initials'),
    sidebarUser: document.getElementById('sidebar-user'),
};

// ===========================================
// TAURI API CLIENT
// ===========================================

// Stream URL remains HTTP for video players
const { convertFileSrc } = window.__TAURI__.core;
const tauriInvoke = window.__TAURI__.core.invoke;
const { listen } = window.__TAURI__.event;

/** Normalize an invoke rejection into a displayable string. */
function errorMessage(error) {
    if (error == null) return '';
    if (typeof error === 'object' && error.message != null) return String(error.message);
    return String(error);
}

/**
 * Drop back to the login screen when the backend reports the Telegram session
 * is no longer authorized, reusing logout's teardown.
 */
function handleAuthRequired(error) {
    if (error?.code !== 'AUTH_REQUIRED') return;
    if (!elements.authScreen || elements.authScreen.style.display !== 'none') return;
    stopLiveLibrarySync();
    stopHeroRotation();
    cleanupIntervals();
    stopQrLogin();
    mediaFiles = [];
    activeSourceId = 'me';
    sourcesConfig = { version: 1, sources: [{ id: 'me', source_type: 'saved', name: 'Saved Messages', is_default: true }], active_source_id: 'me' };
    elements.mainScreen.style.display = 'none';
    elements.authScreen.style.display = 'block';
    updateStatus('offline', 'Disconnected');
    beginQrLogin();
}

const invoke = async (...args) => {
    try {
        return await tauriInvoke(...args);
    } catch (error) {
        handleAuthRequired(error);
        throw error;
    }
};

// ===========================================
// OPTIMIZATION UTILITIES
// ===========================================

/**
 * Debounce function - prevents excessive function calls
 * @param {Function} func - Function to debounce
 * @param {number} wait - Wait time in ms
 * @returns {Function} Debounced function
 */
function debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
        const later = () => {
            clearTimeout(timeout);
            func(...args);
        };
        clearTimeout(timeout);
        timeout = setTimeout(later, wait);
    };
}

/**
 * Batch fetch movie info for multiple files concurrently
 * Uses Promise.allSettled for resilient parallel fetching
 * @param {Array} files - Array of file objects
 * @param {number} batchSize - Number of concurrent requests (default 5)
 * @returns {Map} Map of filename -> movieData
 */
async function batchFetchMovieInfo(files, batchSize = 5) {
    const results = new Map();

    // Process in batches to avoid overwhelming the API
    for (let i = 0; i < files.length; i += batchSize) {
        const batch = files.slice(i, i + batchSize);
        const promises = batch.map(file =>
            searchMovieInfo(file.file_name)
                .then(data => ({ file, data, success: true }))
                .catch(() => ({ file, data: null, success: false }))
        );

        const batchResults = await Promise.allSettled(promises);

        for (const result of batchResults) {
            if (result.status === 'fulfilled') {
                results.set(result.value.file.file_name, result.value.data);
            }
        }

        // Small delay between batches to be nice to APIs
        if (i + batchSize < files.length) {
            await new Promise(r => setTimeout(r, 100));
        }
    }

    return results;
}

// Track active intervals for cleanup
const activeIntervals = new Set();

/**
 * Register an interval for cleanup tracking
 */
function registerInterval(intervalId) {
    activeIntervals.add(intervalId);
    return intervalId;
}

/**
 * Clear a tracked interval
 */
function clearTrackedInterval(intervalId) {
    if (intervalId) {
        clearInterval(intervalId);
        activeIntervals.delete(intervalId);
    }
}

/**
 * Cleanup all tracked intervals (called on view switch)
 */
function cleanupIntervals() {
    for (const id of activeIntervals) {
        clearInterval(id);
    }
    activeIntervals.clear();
}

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
    const target = elements.authScreen.style.display !== 'none'
        ? elements.authError : document.getElementById('app-toast');
    clearTimeout(toastTimer);
    target.textContent = errorMessage(message);
    target.style.display = 'block';
    toastTimer = setTimeout(() => { target.style.display = 'none'; }, 6000);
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

/** Escape a value for use inside a double-quoted HTML attribute. */
function escapeAttr(value) {
    return escapeHtml(value == null ? '' : String(value)).replace(/"/g, '&quot;');
}

/**
 * Attributes for a poster <img>. The CSP forbids inline handlers, so the
 * fallback URL travels in a data attribute and is applied by the delegated
 * error listener installed with the event listeners.
 */
function posterFallbackAttrs(fallbackUrl) {
    return fallbackUrl ? ` data-fallback="${escapeAttr(fallbackUrl)}"` : '';
}

/**
 * Image `error` events don't bubble, and the app's CSP blocks inline handlers,
 * so both the poster fallback and card clicks are handled here by delegation.
 */
function installPosterFallbacks() {
    document.addEventListener('error', (event) => {
        const img = event.target;
        if (!(img instanceof HTMLImageElement)) return;

        // Cast headshots: hide the image and reveal the initials placeholder.
        if (img.dataset.fallbackHide !== undefined) {
            img.style.display = 'none';
            if (img.nextElementSibling) img.nextElementSibling.style.display = 'flex';
            return;
        }

        // First failure of a poster: try the Telegram thumbnail.
        const fallback = img.dataset.fallback;
        if (fallback && img.dataset.fallbackUsed !== '1') {
            img.dataset.fallbackUsed = '1';
            img.src = fallback;
            return;
        }

        // Nothing left to try; let the card show its placeholder artwork.
        const card = img.closest('.movie-card, .series-card, .movie-poster-card');
        if (card) card.classList.add('poster-error');
        else img.style.display = 'none';
    }, true);

    // Cards rendered as HTML strings used to carry an inline onclick, which the
    // CSP blocks. Dispatch through a data attribute instead.
    document.addEventListener('click', (event) => {
        const download = event.target.closest('[data-download]');
        if (download) {
            const owner = download.closest('[data-open-message-id]');
            if (owner) downloadFile(Number(owner.dataset.openMessageId), owner.dataset.openFileName, owner.dataset.openSourceId || null);
            return;
        }
        const card = event.target.closest('[data-open-message-id]');
        if (!card) return;
        const messageId = Number(card.dataset.openMessageId);
        if (!messageId) return;
        showDetailModal(
            messageId,
            card.dataset.openFileName || '',
            card.dataset.openSourceId || null
        );
    });
}

// Dialog focus stays within the active sheet and returns to its trigger.
function focusDialog(panel, close) {
    if (dialogStack.some(item => item.panel === panel)) return;
    dialogStack.push({ panel, close, trigger: document.activeElement });
    elements.mainScreen.inert = true;
    document.querySelector('.header').inert = true;
    (panel.querySelector('input:not([type="hidden"]), button') || panel).focus();
}

function releaseDialog(panel) {
    const index = dialogStack.findIndex(item => item.panel === panel);
    if (index < 0) return;
    const [item] = dialogStack.splice(index, 1);
    elements.mainScreen.inert = dialogStack.length > 0;
    document.querySelector('.header').inert = dialogStack.length > 0;
    if (item.trigger?.isConnected) item.trigger.focus({ preventScroll: true });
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

    // Update settings checkbox if it exists
    if (elements.themeToggleCheckbox) {
        elements.themeToggleCheckbox.checked = (theme === 'dark');
    }
}

function refreshHomeVisibility() {
    const home = currentView === 'home';
    document.getElementById('library-heading').style.display = home ? 'flex' : 'none';
    elements.heroBanner.style.display = home && mediaFiles.length ? 'block' : 'none';
    elements.allMoviesSection.style.display = home ? 'block' : 'none';
    document.getElementById('latest-releases-section').style.display = home && libraryStats.movies ? 'block' : 'none';
    if (!home) document.getElementById('continue-watching-section').style.display = 'none';
    elements.topRatedSection.style.display = 'none';
    elements.actionSection.style.display = 'none';
}

function navigateTo(view) {
    currentView = view;
    const labels = { home: 'Library', search: 'Search', sources: 'Sources', settings: 'Settings' };
    document.getElementById('current-view-label').textContent = labels[view];
    elements.sidebarItems.forEach(item => {
        const active = item.dataset.view === view;
        item.classList.toggle('active', active);
        if (active) item.setAttribute('aria-current', 'page');
        else item.removeAttribute('aria-current');
    });
    elements.settingsBtn.classList.toggle('active', view === 'settings');
    if (view === 'settings') elements.settingsBtn.setAttribute('aria-current', 'page');
    else elements.settingsBtn.removeAttribute('aria-current');
    elements.searchView.style.display = view === 'search' ? 'block' : 'none';
    elements.sourcesView.style.display = view === 'sources' ? 'block' : 'none';
    elements.settingsView.style.display = view === 'settings' ? 'block' : 'none';
    refreshHomeVisibility();
    document.getElementById('main-content').scrollTop = 0;
    if (view === 'home') {
        renderContinueWatching();
        startHeroRotation();
    } else {
        stopHeroRotation();
        document.getElementById('hero-video')?.pause();
    }
    if (view === 'search') {
        elements.searchInput.focus();
        const query = elements.searchInput.value.trim().toLowerCase();
        const files = query ? mediaFiles.filter(file => file.file_name.toLowerCase().includes(query)) : mediaFiles;
        renderSearchGrid(files, query ? `Results for “${elements.searchInput.value.trim()}”` : 'In your library');
    }
    if (view === 'sources') renderSourcesPage();
    if (view === 'settings') {
        refreshDownloadsPanel();
        refreshStorageAnalytics();
    }
}

function switchToSettingsView() { navigateTo('settings'); }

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
        }
    } catch (error) {
        console.error('Failed to load sources:', error);
    }

    // Ensure there's always at least the default "Saved Messages" source
    if (!sourcesConfig.sources || sourcesConfig.sources.length === 0) {
        console.log('No sources found, adding default Saved Messages source');
        sourcesConfig = {
            version: 1,
            sources: [{
                id: 'me',
                source_type: 'saved',
                name: 'Saved Messages',
                is_default: true
            }],
            active_source_id: 'me'
        };
        activeSourceId = 'me';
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

// ===========================================
// INDEXING PROGRESS UI
// ===========================================

const indexingBar = {
    el: null,
    textEl: null,
    countEl: null,
    fillEl: null,

    init() {
        this.el      = document.getElementById('indexing-bar');
        this.textEl  = document.getElementById('indexing-bar-text');
        this.countEl = document.getElementById('indexing-bar-count');
        this.fillEl  = document.getElementById('indexing-bar-fill');
    },

    show(text = 'Indexing sources...') {
        if (!this.el) this.init();
        if (this.textEl) this.textEl.textContent = text;
        if (this.countEl) this.countEl.textContent = '';
        if (this.fillEl) this.fillEl.style.width = '0%';
        if (this.el) this.el.style.display = 'block';
    },

    update(text, loaded, total) {
        if (!this.el) return;
        if (this.textEl) this.textEl.textContent = text;
        if (this.countEl) this.countEl.textContent = total ? `${loaded} / ${total}` : `${loaded} files`;
        if (this.fillEl && total) this.fillEl.style.width = `${Math.min(100, (loaded / total) * 100)}%`;
    },

    hide() {
        if (!this.el) return;
        this.el.style.opacity = '0';
        this.el.style.transition = 'opacity 0.4s ease';
        setTimeout(() => {
            if (this.el) { this.el.style.display = 'none'; this.el.style.opacity = ''; }
        }, 420);
    }
};

// ===========================================
// SOURCE PAGE FETCHER
// ===========================================

/**
 * Fetch one page of media files from a source
 */
async function fetchSourcePage(sourceId, offsetId, limit) {
    if (sourceId === 'me') {
        return await invoke('list_media', { offsetId, limit });
    }
    return await invoke('list_media_from_source', { sourceId, offsetId, limit });
}

// ===========================================
// LOAD ALL MEDIA (FULL PAGINATION)
// ===========================================

const PAGE_SIZE = 50;        // files per API call
const MAX_PER_SOURCE = 1000; // safety cap — prevents infinite loop on huge channels

let backgroundLoadAbort = false; // set to true to cancel in-progress background fetch

/**
 * Merge new files into global mediaFiles, deduplicate, re-render incrementally.
 * Called after each background page arrives.
 */
let _renderScheduled = false;
function scheduleGridUpdate(newFiles) {
    // Merge into global list
    newFiles.forEach(f => {
        // Only add if not already present by message_id + source
        const exists = mediaFiles.some(
            m => m.message_id === f.message_id && m.sourceId === f.sourceId
        );
        if (!exists) mediaFiles.push(f);
    });

    // Re-sort and deduplicate
    mediaFiles.sort((a, b) => b.message_id - a.message_id);
    mediaFiles = deduplicateMediaFiles(mediaFiles);

    // Debounce re-render: at most once every 1.5s during background load
    if (!_renderScheduled) {
        _renderScheduled = true;
        setTimeout(() => {
            _renderScheduled = false;
            renderMovieGrid();
        }, 1500);
    }
}

/**
 * Load media from ALL sources with full pagination.
 *
 * Phase 1 (fast): Fetch first PAGE_SIZE files from every source simultaneously,
 *                 render immediately so the user sees something right away.
 * Phase 2 (background): Paginate remaining files per source, appending to the
 *                 grid as each page arrives. Shows indexing progress bar.
 */
async function loadAllMedia() {
    if (isLoading) return;
    isLoading = true;
    backgroundLoadAbort = false;
    elements.loadingMore.style.display = 'flex';
    indexingBar.show('Loading sources...');

    try {
        // ── Phase 1: first page from every source in parallel ──────────────
        const firstPageResults = await Promise.allSettled(
            sourcesConfig.sources.map(async (source) => {
                const files = await fetchSourcePage(source.id, 0, PAGE_SIZE);
                files.forEach(f => f.sourceId = source.id);
                return { source, files };
            })
        );

        let allFiles = [];
        // Track per-source pagination state for Phase 2
        const sourceStates = [];

        for (const result of firstPageResults) {
            if (result.status !== 'fulfilled') {
                console.warn('Source failed on first page:', result.reason);
                continue;
            }
            const { source, files } = result.value;
            allFiles = [...allFiles, ...files];

            const exhausted = files.length < PAGE_SIZE;
            sourceStates.push({
                source,
                lastId: files.length > 0 ? files[files.length - 1].message_id : 0,
                fetched: files.length,
                exhausted
            });
        }

        // Sort, deduplicate, render first batch immediately
        allFiles.sort((a, b) => b.message_id - a.message_id);
        mediaFiles = deduplicateMediaFiles(allFiles);
        renderMovieGrid();
        renderHeroBanner();

        elements.loadingMore.style.display = 'none';
        isLoading = false;

        // ── Phase 2: background pagination ────────────────────────────────
        const pending = sourceStates.filter(s => !s.exhausted);
        if (pending.length === 0) {
            indexingBar.hide();
            return;
        }

        let totalFetched = mediaFiles.length;
        indexingBar.update('Indexing all files...', totalFetched, null);

        // Process all pending sources concurrently, page by page
        await Promise.allSettled(pending.map(async (state) => {
            const { source } = state;

            while (!state.exhausted && state.fetched < MAX_PER_SOURCE) {
                if (backgroundLoadAbort) return;

                let page;
                try {
                    page = await fetchSourcePage(source.id, state.lastId, PAGE_SIZE);
                    page.forEach(f => f.sourceId = source.id);
                } catch (e) {
                    console.warn(`Page fetch failed for ${source.name}:`, e);
                    break;
                }

                if (page.length === 0) { state.exhausted = true; break; }

                state.lastId = page[page.length - 1].message_id;
                state.fetched += page.length;
                totalFetched += page.length;

                scheduleGridUpdate(page);
                indexingBar.update(
                    `Indexing "${source.name}"...`,
                    mediaFiles.length,
                    null
                );

                if (page.length < PAGE_SIZE) { state.exhausted = true; break; }

                // Small yield so Telegram API isn't hammered
                await new Promise(r => setTimeout(r, 120));
            }
        }));

        // Final render to catch anything missed by debounce
        if (!backgroundLoadAbort) {
            renderMovieGrid();
            indexingBar.update('Done', mediaFiles.length, mediaFiles.length);
            setTimeout(() => indexingBar.hide(), 1500);
        } else {
            indexingBar.hide();
        }

    } catch (error) {
        console.error('loadAllMedia error:', error);
        elements.loadingMore.style.display = 'none';
        isLoading = false;
        indexingBar.hide();
    }
}

/**
 * Open Add Source modal
 */
function openAddSourceModal() {
    elements.addSourceModal.style.display = 'flex';
    elements.sourceSearchInput.value = '';
    elements.sourceSearchResults.innerHTML = '';
    renderCurrentSourcesList();
    focusDialog(elements.addSourceModal.querySelector('[role="dialog"]'), closeAddSourceModal);
    elements.sourceSearchInput.focus();
}

/**
 * Close Add Source modal
 */
function closeAddSourceModal() {
    elements.addSourceModal.style.display = 'none';
    releaseDialog(elements.addSourceModal.querySelector('[role="dialog"]'));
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
 * Get icon SVG for source type
 */
function getSourceIcon(sourceType) {
    switch (sourceType?.toLowerCase()) {
        case 'group':
            return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                <circle cx="9" cy="7" r="4"/>
                <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
                <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
            </svg>`;
        case 'channel':
            return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M22 12h-4l-3 9L9 3l-3 9H2"/>
            </svg>`;
        case 'bot':
            return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="3" y="11" width="18" height="10" rx="2"/>
                <circle cx="12" cy="5" r="2"/>
                <path d="M12 7v4"/>
                <line x1="8" y1="16" x2="8" y2="16"/>
                <line x1="16" y1="16" x2="16" y2="16"/>
            </svg>`;
        case 'user':
        case 'contact':
            return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
                <circle cx="12" cy="7" r="4"/>
            </svg>`;
        default:
            return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
            </svg>`;
    }
}

/**
 * Render Sources Page with grid of sources
 */
function renderSourcesPage() {
    const grid = elements.mySourcesGrid;
    const emptyState = elements.sourcesEmpty;

    console.log('renderSourcesPage called', { grid, emptyState, sourcesConfig });

    if (!grid) {
        console.error('mySourcesGrid not found');
        return;
    }

    // Ensure sources is an array
    const sources = sourcesConfig?.sources || [];
    console.log('Sources:', sources);

    // Check if only default source exists
    const hasOnlyDefault = sources.length === 1 && sources[0]?.is_default;
    const hasNoSources = sources.length === 0;

    // Show empty state if no sources at all
    if (hasNoSources) {
        console.log('No sources - showing empty state');
        grid.innerHTML = '';
        if (emptyState) emptyState.style.display = 'flex';
        return;
    }

    if (emptyState) emptyState.style.display = 'none';

    // Build HTML with info banner if only default source
    let html = '';

    if (hasOnlyDefault) {
        html += `
            <div class="sources-info-banner">
                <div class="sources-info-banner__icon">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="24" height="24">
                        <circle cx="12" cy="12" r="10"/>
                        <line x1="12" y1="16" x2="12" y2="12"/>
                        <line x1="12" y1="8" x2="12.01" y2="8"/>
                    </svg>
                </div>
                <div class="sources-info-banner__text">
                    <strong>Room for more.</strong>
                    <span>Search for Telegram groups, channels, or contacts with movies below to add them as media sources.</span>
                </div>
            </div>
        `;
    }

    // Show all sources
    html += sources.map(source => `
        <div class="source-card" role="button" tabindex="0" aria-label="Browse ${escapeAttr(source.name)}" data-source-id="${source.id}" data-source-name="${escapeAttr(source.name)}">
            <div class="source-card__gradient"></div>
            <div class="source-card__content">
                <div class="source-card__icon">
                    ${getSourceIcon(source.source_type)}
                </div>
                <span class="source-card__name">${escapeHtml(source.name)}</span>
                <span class="source-card__type">${source.source_type || 'Default'}</span>
            </div>
            ${!source.is_default ? `
                <button class="source-card__remove" data-source-id="${source.id}" title="Remove source">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14">
                        <line x1="18" y1="6" x2="6" y2="18"/>
                        <line x1="6" y1="6" x2="18" y2="18"/>
                    </svg>
                </button>
            ` : ''}
        </div>
    `).join('');

    grid.innerHTML = html;

    // Add click handlers for source cards
    grid.querySelectorAll('.source-card').forEach(card => {
        card.addEventListener('click', (e) => {
            if (e.target.closest('.source-card__remove')) return;
            const sourceId = card.dataset.sourceId;
            const sourceName = card.dataset.sourceName;
            browseSourceMovies(sourceId, sourceName);
        });
    });

    // Add click handlers for remove buttons
    grid.querySelectorAll('.source-card__remove').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const sourceId = btn.dataset.sourceId;
            removeSource(sourceId);
            renderSourcesPage(); // Refresh
        });
    });
}

/**
 * Browse movies from a specific source (shows inline poster grid)
 */
async function browseSourceMovies(sourceId, sourceName) {
    const sourcesContent = document.querySelector('.sources-page__content');
    const moviesView = elements.sourceMoviesView;

    if (!moviesView) return;

    // Hide sources content, show movies view
    if (sourcesContent) sourcesContent.style.display = 'none';
    moviesView.style.display = 'block';

    // Set title
    elements.sourceMoviesTitle.textContent = sourceName;

    // Show loading
    elements.sourceMoviesLoading.style.display = 'flex';
    elements.sourceMoviesGrid.innerHTML = '';

    try {
        // Fetch movies from this source
        let files;
        if (sourceId === 'me') {
            files = await invoke('list_media', { offsetId: 0, limit: 50 });
        } else {
            files = await invoke('list_media_from_source', {
                sourceId: sourceId,
                offsetId: 0,
                limit: 50
            });
        }

        elements.sourceMoviesLoading.style.display = 'none';

        if (!files || files.length === 0) {
            elements.sourceMoviesGrid.innerHTML = `
                <div style="grid-column: 1/-1; text-align: center; padding: 48px; color: var(--text-tertiary);">
                    <p>No movies found in this source</p>
                </div>
            `;
            return;
        }

        // Render skeleton cards first
        elements.sourceMoviesGrid.innerHTML = files.map((file, i) => `
            <div class="movie-poster-card movie-poster-card--skeleton" data-index="${i}">
                <div class="movie-poster-card__placeholder">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="2" y="4" width="20" height="16" rx="2"/>
                        <path d="M10 9l5 3-5 3V9z"/>
                    </svg>
                </div>
            </div>
        `).join('');

        // Load posters progressively
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            const card = elements.sourceMoviesGrid.querySelector(`[data-index="${i}"]`);
            if (!card) continue;

            const { title } = extractMovieTitle(file.file_name);
            const movieData = await searchMovieInfo(file.file_name);
            const posterUrl = getPosterUrl(movieData, file);
            const thumbUrl = file?.has_thumb ?
                buildBackendUrl(`/thumb/${file.message_id}`, { source: sourceId && sourceId !== 'me' ? sourceId : null })
                : '';

            // Store thumb URL in data attribute for fallback
            card.dataset.thumbUrl = thumbUrl;
            card.innerHTML = `
                ${posterUrl ?
                    `<img class="movie-poster-card__image" src="${posterUrl}" alt="${escapeHtml(title)}" loading="lazy"${posterFallbackAttrs(thumbUrl)}>` :
                    `<div class="movie-poster-card__placeholder">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                            <rect x="2" y="4" width="20" height="16" rx="2"/>
                            <path d="M10 9l5 3-5 3V9z"/>
                        </svg>
                    </div>`
                }
                <div class="movie-poster-card__overlay">
                    <span class="movie-poster-card__title">${escapeHtml(title)}</span>
                </div>
            `;

            card.dataset.messageId = file.message_id;
            card.dataset.fileName = file.file_name;
            card.classList.remove('movie-poster-card--skeleton');

            // Add click handler to play
            card.addEventListener('click', () => {
                openPlayerScreen(file.message_id, file.file_name, sourceId);
            });

            // Batch to prevent freeze
            if (i % 5 === 0) {
                await new Promise(r => setTimeout(r, 50));
            }
        }

    } catch (error) {
        console.error('Error loading source movies:', error);
        elements.sourceMoviesLoading.style.display = 'none';
        elements.sourceMoviesGrid.innerHTML = `
            <div style="grid-column: 1/-1; text-align: center; padding: 48px; color: var(--text-tertiary);">
                <p>Failed to load movies from this source</p>
            </div>
        `;
    }
}

/**
 * Go back from source movies view to sources list
 */
function goBackToSourcesList() {
    const sourcesContent = document.querySelector('.sources-page__content');
    const moviesView = elements.sourceMoviesView;

    if (moviesView) moviesView.style.display = 'none';
    if (sourcesContent) sourcesContent.style.display = 'block';
}

/**
 * Discover available sources from Telegram
 */
async function discoverSources() {
    const loadingEl = elements.discoverSourcesLoading;
    const gridEl = elements.discoverSourcesGrid;
    const btn = elements.discoverSourcesBtn;

    if (!gridEl) return;

    // Show loading state
    if (loadingEl) loadingEl.style.display = 'flex';
    gridEl.innerHTML = '';
    if (btn) btn.disabled = true;

    // Get search query if any
    const query = elements.discoverSearchInput ? elements.discoverSearchInput.value.trim() : '';

    try {
        let results = [];

        if (query.length >= 2) {
            // Search mode
            console.log('Searching sources with query:', query);
            results = await invoke('search_chats', { query });
        } else {
            // Discovery mode (default)
            console.log('Discovering sources (default)');
            results = await invoke('get_dialogs_with_media');
        }

        console.log('Discovered sources:', results);

        if (loadingEl) loadingEl.style.display = 'none';

        if (!results || results.length === 0) {
            gridEl.innerHTML = '<p style="color: var(--text-tertiary); padding: 16px; text-align: center;">No additional sources found with video files.</p>';
            return;
        }

        // Filter out sources already added
        const existingIds = sourcesConfig.sources.map(s => s.id);
        const newSources = results.filter(s => !existingIds.includes(s.id));

        if (newSources.length === 0) {
            gridEl.innerHTML = '<p style="color: var(--text-tertiary); padding: 16px; text-align: center;">All available sources have already been added!</p>';
            return;
        }

        gridEl.innerHTML = newSources.map(source => `
            <div class="source-card source-card--result" 
                 data-source-id="${source.id}" 
                 data-source-type="${source.source_type}" 
                 data-source-name="${escapeHtml(source.name)}">
                <div class="source-card__gradient"></div>
                <div class="source-card__content">
                    <div class="source-card__icon">
                        ${getSourceIcon(source.source_type)}
                    </div>
                    <span class="source-card__name">${escapeHtml(source.name)}</span>
                    <span class="source-card__type">${source.source_type || 'Source'}</span>
                </div>
            </div>
        `).join('');

        // Add click handlers to add sources
        gridEl.querySelectorAll('.source-card--result').forEach(card => {
            card.addEventListener('click', async () => {
                const source = {
                    id: card.dataset.sourceId,
                    source_type: card.dataset.sourceType,
                    name: card.dataset.sourceName,
                    is_default: false
                };
                await addSource(source);
                renderSourcesPage();
                // Remove from discover grid
                card.remove();
            });
        });

    } catch (error) {
        console.error('Discover sources error:', error);
        if (loadingEl) loadingEl.style.display = 'none';
        gridEl.innerHTML = '<p style="color: var(--text-tertiary); padding: 16px; text-align: center;">Failed to discover sources. Try again.</p>';
    } finally {
        if (btn) btn.disabled = false;
    }
}

/**
 * Handle discover search input (debounced)
 */
const handleDiscoverSearch = debounce(async () => {
    discoverSources();
}, 500);

// Initialize search listener
if (elements.discoverSearchInput) {
    elements.discoverSearchInput.addEventListener('input', handleDiscoverSearch);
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
    featuredMovieData = { file: featuredFile, omdb: null };

    const { title } = extractMovieTitle(featuredFile.file_name);

    // Update hero content
    if (elements.heroTitle) elements.heroTitle.textContent = title;
    if (elements.heroDescription) elements.heroDescription.textContent = 'From your personal collection. Ready to watch.';
    if (elements.heroGenres) elements.heroGenres.innerHTML = '';

    // Fetch movie data via IMDb Rust backend
    const movieData = await searchMovieInfo(featuredFile.file_name);
    if (featuredMovieId !== featuredFile.message_id) return;
    featuredMovieData = { file: featuredFile, omdb: movieData };

    if (movieData) {
        if (elements.heroDescription) elements.heroDescription.textContent = movieData.Plot || 'No description available';

        // Year and rating
        const meta = [];
        if (movieData.Year) meta.push(movieData.Year);
        if (movieData.Rated) meta.push(movieData.Rated);
        if (movieData.Runtime) meta.push(movieData.Runtime);
        if (elements.heroMeta) elements.heroMeta.innerHTML = `<span class="hero-badge">${escapeHtml(detectQuality(featuredFile.file_name, featuredFile.height).join(' / ') || 'VIDEO')}</span> ${meta.map(escapeHtml).join(' · ')}`;

        // Genres
        if (movieData.Genre && elements.heroGenres) {
            elements.heroGenres.innerHTML = movieData.Genre.split(',').map(g =>
                `<span>${g.trim()}</span>`
            ).join('');
        }

        // Set backdrop image
        const backdropUrl = movieData.Backdrop || getPosterUrl(movieData, featuredFile);
        if (backdropUrl && elements.heroBackdrop) {
            elements.heroBackdrop.style.backgroundImage = `url(${backdropUrl})`;
        }
        // Set hero trailer video
        setHeroTrailer(movieData.TrailerStreams || []);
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
        <button type="button" class="hero-thumb ${idx === 0 ? 'active' : ''}"
             aria-label="Feature ${escapeAttr(extractMovieTitle(file.file_name).title)}"
             aria-pressed="${idx === 0}"
             data-message-id="${file.message_id}"
             data-file-name="${escapeAttr(file.file_name)}">
        </button>
    `).join('');

    // Load posters async
    for (const file of thumbMovies) {
        loadThumbPoster(file);
    }

    // Start auto-rotation
    startHeroRotation();
}

/**
 * Start/Reset hero auto-rotation (with cleanup tracking)
 */
function startHeroRotation() {
    stopHeroRotation();
    if (currentView !== 'home' || reducedMotion.matches || mediaFiles.length < 2) return;
    heroRotationInterval = setInterval(() => {
        if (document.hidden || elements.heroBanner.matches(':hover, :focus-within') || document.getElementById('detail-modal').style.display === 'flex') return;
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

    // Register for cleanup tracking
    registerInterval(heroRotationInterval);
}

function stopHeroRotation() {
    if (heroRotationInterval) {
        clearTrackedInterval(heroRotationInterval);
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
    const thumbUrl = file?.has_thumb ?
        buildBackendUrl(`/thumb/${file.message_id}`, { source: file.sourceId && file.sourceId !== 'me' ? file.sourceId : null })
        : null;

    if (posterUrl) {
        const img = document.createElement('img');
        img.src = posterUrl;
        img.alt = movieData?.Title || file.file_name;
        img.loading = 'lazy';
        img.onerror = () => {
            img.onerror = null;
            // Fallback to Telegram thumbnail
            if (thumbUrl && img.src !== thumbUrl) {
                img.src = thumbUrl;
            }
        };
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
            const active = parseInt(t.dataset.messageId) === messageId;
            t.classList.toggle('active', active);
            t.setAttribute('aria-pressed', String(active));
        });
    }

    featuredMovieId = messageId;
    featuredMovieData = { file: mediaFiles.find(f => f.message_id === messageId), omdb: null };
    const { title } = extractMovieTitle(fileName);

    elements.heroTitle.textContent = title;
    elements.heroDescription.textContent = 'From your personal collection. Ready to watch.';
    elements.heroGenres.innerHTML = '';
    elements.heroMeta.innerHTML = '';
    elements.heroBackdrop.style.backgroundImage = '';
    setHeroTrailer([]);

    const movieData = await searchMovieInfo(fileName);
    if (featuredMovieId !== messageId) return;
    const file = mediaFiles.find(f => f.message_id === messageId);
    featuredMovieData = { file, omdb: movieData };

    if (movieData) {
        elements.heroDescription.textContent = movieData.Plot || 'No description available';

        const meta = [];
        if (movieData.Year) meta.push(movieData.Year);
        if (movieData.Rated) meta.push(movieData.Rated);
        if (movieData.Runtime) meta.push(movieData.Runtime);
        elements.heroMeta.innerHTML = `<span class="hero-badge">${escapeHtml(detectQuality(fileName, file?.height).join(' / ') || 'VIDEO')}</span> ${meta.map(escapeHtml).join(' · ')}`;

        if (movieData.Genre) {
            elements.heroGenres.innerHTML = movieData.Genre.split(',').map(g =>
                `<span>${g.trim()}</span>`
            ).join('');
        }

        const backdropUrl = movieData.Backdrop || getPosterUrl(movieData, file);
        if (backdropUrl) {
            elements.heroBackdrop.style.backgroundImage = `url(${backdropUrl})`;
        }
        setHeroTrailer(movieData.TrailerStreams || []);
    }
}

/**
 * Set or clear the hero banner trailer video
 */
// HLS instance trackers so we can destroy old ones before creating new
let _heroHls = null;
let _detailHls = null;

/**
 * Attach a trailer stream to a <video> element using hls.js for HLS,
 * or native src for MP4. Destroys any previous HLS instance on that slot.
 * @param {HTMLVideoElement} videoEl
 * @param {string} url
 * @param {'hero'|'detail'} slot
 * @param {Function} onReady - called when video can play
 * @param {Function} onFail  - called on error
 */
function attachTrailer(videoEl, url, slot, onReady, onFail) {
    // Destroy previous HLS instance for this slot
    if (slot === 'hero' && _heroHls)   { _heroHls.destroy();  _heroHls = null; }
    if (slot === 'detail' && _detailHls) { _detailHls.destroy(); _detailHls = null; }

    const isHls = url.includes('.m3u8') || url.includes('application/x-mpegURL');

    if (isHls && typeof Hls !== 'undefined' && Hls.isSupported()) {
        const hls = new Hls({ autoStartLoad: true, startLevel: -1 });
        if (slot === 'hero') _heroHls = hls; else _detailHls = hls;
        hls.loadSource(url);
        hls.attachMedia(videoEl);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
            videoEl.play().catch(() => {});
            onReady?.();
        });
        hls.on(Hls.Events.ERROR, (_, data) => {
            if (data.fatal) { hls.destroy(); onFail?.(); }
        });
    } else if (videoEl.canPlayType('application/vnd.apple.mpegurl') && isHls) {
        // Native HLS (Safari)
        videoEl.src = url;
        videoEl.addEventListener('canplay', onReady, { once: true });
        videoEl.addEventListener('error', onFail, { once: true });
        videoEl.play().catch(() => {});
    } else {
        // Plain MP4 / other
        videoEl.src = url;
        videoEl.addEventListener('canplay', onReady, { once: true });
        videoEl.addEventListener('error', onFail, { once: true });
        videoEl.play().catch(() => {});
    }
}

function setHeroTrailer(trailerStreams) {
    const heroBanner = document.getElementById('hero-banner');
    const heroVideo = document.getElementById('hero-video');
    if (!heroVideo) return;

    if (reducedMotion.matches || currentView !== 'home') trailerStreams = [];
    // Prefer HLS HD, then any HLS, then MP4
    const stream = trailerStreams.find(t => t.definition === 'HD')
        ?? trailerStreams.find(t => t.mime_type?.includes('mpegURL') || t.url?.includes('.m3u8'))
        ?? trailerStreams.find(t => t.mime_type?.includes('mp4'))
        ?? trailerStreams[0];

    if (stream?.url) {
        attachTrailer(
            heroVideo, stream.url, 'hero',
            () => { heroVideo.classList.add('loaded'); heroBanner?.classList.add('has-trailer'); },
            () => { heroVideo.classList.remove('loaded'); heroBanner?.classList.remove('has-trailer'); }
        );
    } else {
        if (_heroHls) { _heroHls.destroy(); _heroHls = null; }
        heroVideo.pause();
        heroVideo.removeAttribute('src');
        heroVideo.classList.remove('loaded');
        heroBanner?.classList.remove('has-trailer');
    }
}

// ===========================================
// MOVIE DETAIL MODAL
// ===========================================

let detailModalFile = null;

async function showDetailModal(messageId, fileName, sourceIdOverride = null) {
    const modal = document.getElementById('detail-modal');
    if (!modal) {
        openPlayerScreen(messageId, fileName, sourceIdOverride);
        return;
    }

    const request = detailModalFile = { messageId, fileName, sourceIdOverride };

    // Reset state
    const detailTrailer = document.getElementById('detail-trailer');
    const detailHeroImg = document.getElementById('detail-hero-img');
    const detailTitle = document.getElementById('detail-title');
    const detailMeta = document.getElementById('detail-meta');
    const detailPlot = document.getElementById('detail-plot');
    const detailDirectorsRow = document.getElementById('detail-directors-row');
    const detailDirectors = document.getElementById('detail-directors');
    const detailCastSection = document.getElementById('detail-cast-section');
    const detailCastRow = document.getElementById('detail-cast-row');

    const { title: extractedTitle } = extractMovieTitle(fileName);
    if (detailTitle) detailTitle.textContent = extractedTitle;
    if (detailMeta) detailMeta.innerHTML = '';
    if (detailPlot) detailPlot.textContent = 'Loading...';
    if (detailDirectorsRow) detailDirectorsRow.style.display = 'none';
    if (detailCastSection) detailCastSection.style.display = 'none';
    if (detailTrailer) { detailTrailer.removeAttribute('src'); detailTrailer.classList.remove('loaded'); }
    if (detailHeroImg) detailHeroImg.style.backgroundImage = '';

    modal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    focusDialog(modal.querySelector('[role="dialog"]'), closeDetailModal);

    // Resume position is independent of the metadata fetch, so show it first.
    const resumeSource = resolveSourceId(messageId, sourceIdOverride);
    detailResume = null;
    try {
        const resume = await invoke('get_resume_position', {
            messageId,
            sourceId: resumeSource !== 'me' ? resumeSource : null
        });
        if (detailModalFile !== request) return;
        detailResume = resume;
    } catch (error) {
        console.warn('Resume position unavailable:', error);
    }
    updateDetailResumeUI();

    // Fetch movie data
    const file = mediaFiles.find(f => f.message_id === messageId);
    const movieData = await searchMovieInfo(fileName);
    if (detailModalFile !== request) return;

    if (detailTitle) detailTitle.textContent = movieData?.Title || extractedTitle;

    // Hero image (backdrop or poster)
    const heroUrl = movieData?.Backdrop || movieData?.Poster || getPosterUrl(movieData, file);
    if (heroUrl && detailHeroImg) {
        detailHeroImg.style.backgroundImage = `url(${heroUrl})`;
    }

    // Trailer video
    if (detailTrailer && movieData?.TrailerStreams?.length) {
        const stream = movieData.TrailerStreams.find(t => t.definition === 'HD')
            ?? movieData.TrailerStreams.find(t => t.mime_type?.includes('mpegURL') || t.url?.includes('.m3u8'))
            ?? movieData.TrailerStreams.find(t => t.mime_type?.includes('mp4'))
            ?? movieData.TrailerStreams[0];
        if (stream?.url) {
            attachTrailer(
                detailTrailer, stream.url, 'detail',
                () => detailTrailer.classList.add('loaded'),
                () => {}
            );
        }
    }

    // Meta row
    if (detailMeta) {
        const parts = [];
        if (movieData?.Year) parts.push(`<span>${movieData.Year}</span>`);
        if (movieData?.imdbRating && movieData.imdbRating !== 'N/A')
            parts.push(`<span class="meta-rating">⭐ ${movieData.imdbRating}</span>`);
        if (movieData?.Genre)
            movieData.Genre.split(',').slice(0, 3).forEach(g =>
                parts.push(`<span class="meta-badge">${g.trim()}</span>`)
            );
        detailMeta.innerHTML = parts.join('');
    }

    // Plot
    if (detailPlot) detailPlot.textContent = movieData?.Plot || 'No description available.';

    // Directors
    if (detailDirectorsRow && detailDirectors && movieData?.Directors?.length) {
        detailDirectors.textContent = movieData.Directors.join(', ');
        detailDirectorsRow.style.display = 'flex';
    }

    // Cast
    if (detailCastSection && detailCastRow && movieData?.FullCast?.length) {
        detailCastRow.innerHTML = movieData.FullCast.slice(0, 12).map(actor => `
            <div class="cast-card">
                ${actor.headshot_url
                    ? `<img class="cast-card__img" src="${actor.headshot_url}" alt="${escapeHtml(actor.name)}" loading="lazy" data-fallback-hide="true">
                       <div class="cast-card__placeholder" style="display:none;">${escapeHtml(actor.name.charAt(0))}</div>`
                    : `<div class="cast-card__placeholder">${escapeHtml(actor.name.charAt(0))}</div>`
                }
                <span class="cast-card__name">${escapeHtml(actor.name)}</span>
                ${actor.role ? `<span class="cast-card__role">${escapeHtml(actor.role)}</span>` : ''}
            </div>
        `).join('');
        detailCastSection.style.display = 'block';
    }
}

/** Reflect the saved position in the detail modal's buttons. */
function updateDetailResumeUI() {
    const playBtn = document.getElementById('detail-play-btn');
    const restartBtn = document.getElementById('detail-restart-btn');
    const secs = detailResume?.position_secs || 0;

    if (playBtn) {
        const label = secs > 0 ? `Resume ${formatClock(secs)}` : 'Watch Now';
        playBtn.innerHTML = `
            <svg viewBox="0 0 24 24" fill="currentColor" width="20" height="20"><path d="M8 5v14l11-7z"/></svg>
            ${label}`;
    }
    if (restartBtn) restartBtn.style.display = secs > 0 ? 'inline-flex' : 'none';
}

function closeDetailModal() {
    const modal = document.getElementById('detail-modal');
    if (!modal) return;
    modal.style.display = 'none';
    releaseDialog(modal.querySelector('[role="dialog"]'));
    document.body.style.overflow = '';
    detailResume = null;

    // Stop trailer and destroy HLS
    const detailTrailer = document.getElementById('detail-trailer');
    if (_detailHls) { _detailHls.destroy(); _detailHls = null; }
    if (detailTrailer) {
        detailTrailer.pause();
        detailTrailer.removeAttribute('src');
        detailTrailer.classList.remove('loaded');
    }

    detailModalFile = null;
}

// ===========================================
// AUTH FLOW
// ===========================================

let qrLoginTimer = null;
let qrLoginGeneration = 0;
let qrCountdownTimer = null;
let qrToken = null;
let qrExpiresAt = 0;
let qrFailures = 0;

// Telegram QR tokens live ~30s, so poll well inside that window. Polling much
// faster only earns FLOOD_WAIT, which is fatal if the loop gives up on it.
const QR_POLL_MS = 2500;
const QR_MAX_BACKOFF_MS = 15000;
const QR_MAX_FAILURES = 8;

function stopQrLogin() {
    qrLoginGeneration++;
    if (qrLoginTimer) {
        clearTimeout(qrLoginTimer);
        qrLoginTimer = null;
    }
    if (qrCountdownTimer) {
        clearInterval(qrCountdownTimer);
        qrCountdownTimer = null;
    }
    qrToken = null;
    qrExpiresAt = 0;
}

/**
 * Count down the current QR's lifetime so an expiring code is visible rather
 * than silently dead, and flag the expired state so the user knows to rescan.
 */
function startQrCountdown() {
    if (qrCountdownTimer) clearInterval(qrCountdownTimer);
    if (!qrExpiresAt || !elements.qrCountdown) return;

    const tick = () => {
        if (!elements.qrCountdown) return;
        const left = Math.max(0, Math.round((qrExpiresAt - Date.now()) / 1000));
        elements.qrCountdown.textContent = left > 0
            ? `Code refreshes in ${left}s`
            : 'Code expired — generating a new one…';
        elements.qrCode.classList.toggle('qr-code--expired', left === 0);
    };

    tick();
    qrCountdownTimer = setInterval(tick, 500);
}

async function refreshOfflineFiles() {
    const items = await invoke('list_offline_files');
    offlineFiles.clear();
    items.forEach(item => offlineFiles.set(`${item.source_id}:${item.message_id}`, item));
    return items;
}

async function refreshStorageAnalytics() {
    let items = [];
    try { items = await refreshOfflineFiles(); } catch (error) { console.warn('Offline index unavailable:', error); }
    const libraryBytes = mediaFiles.reduce((sum, file) => sum + Number(file.file_size || 0), 0);
    const offlineBytes = items.reduce((sum, file) => sum + Number(file.file_size || 0), 0);
    const set = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
    set('analytics-files', mediaFiles.length.toLocaleString());
    set('analytics-library-size', formatBytes(libraryBytes));
    set('analytics-offline-files', items.length.toLocaleString());
    set('analytics-offline-size', formatBytes(offlineBytes));
}

function exportSourcePack() {
    const pack = {
        format: 'mirai-source-pack',
        version: 1,
        exported_at: new Date().toISOString(),
        sources: sourcesConfig.sources.filter(source => source.id !== 'me').map(({ id, source_type, name }) => ({
            id, source_type, name
        }))
    };
    const blob = new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'mirai-sources.mirai-sources.json';
    link.click();
    URL.revokeObjectURL(link.href);
}

async function importSourcePack(file) {
    const pack = JSON.parse(await file.text());
    if (pack?.format !== 'mirai-source-pack' || !Array.isArray(pack.sources)) {
        throw new Error('This is not a valid Mirai source pack');
    }
    let added = 0;
    for (const source of pack.sources) {
        if (!source.id || !source.name || sourcesConfig.sources.some(item => item.id === source.id)) continue;
        try {
            // A successful lookup proves the recipient's Telegram account can resolve the source.
            await invoke('list_media_from_source', { sourceId: String(source.id), offsetId: 0, limit: 1 });
            sourcesConfig.sources.push({ id: String(source.id), source_type: source.source_type || 'channel', name: source.name, is_default: false });
            added++;
        } catch (error) {
            console.warn(`Skipped inaccessible shared source ${source.name}:`, error);
        }
    }
    await saveSources();
    await loadAllMedia();
    return added;
}

/**
 * Listen for Telegram's own push updates. This replaced a 20s poll that
 * re-listed every source forever, whether or not anything had changed.
 */
async function startLiveLibrarySync() {
    if (liveSyncUnlisten) return;

    const unlisten = await listen('new-media', ({ payload }) => {
        const { sourceId, file } = payload;

        // Ignore chats the user hasn't added as a source.
        const known = sourcesConfig.sources?.some(source => source.id === sourceId);
        if (!known) return;

        file.sourceId = sourceId;
        const before = mediaFiles.length;
        scheduleGridUpdate([file]);
        if (mediaFiles.length > before) renderHeroBanner();
    });

    // A concurrent call may have won the race while we were awaiting.
    if (liveSyncUnlisten) unlisten();
    else liveSyncUnlisten = unlisten;
}

async function stopLiveLibrarySync() {
    if (!liveSyncUnlisten) return;
    await liveSyncUnlisten();
    liveSyncUnlisten = null;
}

function showAuthStep(step) {
    if (step !== 'qr') stopQrLogin();
    elements.qrStep.style.display = 'none';
    elements.phoneStep.style.display = 'none';
    elements.codeStep.style.display = 'none';
    elements.passwordStep.style.display = 'none';

    switch (step) {
        case 'qr':
            elements.qrStep.style.display = 'block';
            elements.authTitle.textContent = 'Scan with Telegram';
            elements.authSubtitle.textContent = 'Approve this device from your phone';
            updateStatus('connecting', 'Waiting for QR scan...');
            break;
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

async function beginQrLogin() {
    stopQrLogin();
    const generation = qrLoginGeneration;
    showAuthStep('qr');
    elements.qrCode.innerHTML = '';
    elements.qrCode.classList.remove('qr-code--expired');
    if (elements.qrCountdown) elements.qrCountdown.textContent = '';
    elements.qrStatus.textContent = 'Creating a secure QR code...';
    qrFailures = 0;
    setLoading(true);

    const poll = async () => {
        if (generation !== qrLoginGeneration) return;
        try {
            const result = await invoke('start_qr_login');
            if (generation !== qrLoginGeneration) return;
            setLoading(false);

            if (result.success && result.step === 'ready') {
                stopQrLogin();
                await onAuthReady();
                return;
            }
            if (!result.success) {
                showError(result.error || 'Could not start QR login');
                elements.qrStatus.textContent = 'QR login failed. Try again or use your phone number.';
                return;
            }

            qrFailures = 0;
            // Telegram returns the same token until it expires, so only repaint
            // when the code actually rotates — otherwise the QR flickers on
            // every poll and any pending scan animation resets.
            const token = result.token || result.qr_svg;
            if (result.qr_svg && token !== qrToken) {
                qrToken = token;
                qrExpiresAt = result.expires ? result.expires * 1000 : 0;
                elements.qrCode.innerHTML = result.qr_svg;
                elements.qrCode.classList.remove('qr-code--expired');
                startQrCountdown();
                elements.qrStatus.textContent = 'Waiting for you to scan and approve...';
            }
            qrLoginTimer = setTimeout(poll, QR_POLL_MS);
        } catch (error) {
            if (generation !== qrLoginGeneration) return;
            setLoading(false);
            qrFailures++;
            // Never abandon the loop on a transient error: a flood wait or a
            // dropped connection used to strand the user on a stale QR with no
            // way forward but restarting the app.
            if (qrFailures >= QR_MAX_FAILURES) {
                showError(errorMessage(error) || 'Connection error');
                elements.qrStatus.textContent = 'Lost connection to Telegram. Try again or use your phone number.';
                return;
            }
            elements.qrStatus.textContent = `Reconnecting to Telegram... (attempt ${qrFailures})`;
            const delay = Math.min(QR_MAX_BACKOFF_MS, QR_POLL_MS * 2 ** (qrFailures - 1));
            qrLoginTimer = setTimeout(poll, delay);
        }
    };
    await poll();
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
        showError(errorMessage(error) || 'Connection error');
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
        showError(errorMessage(error) || 'Connection error');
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
        showError(errorMessage(error) || 'Connection error');
    }
    setLoading(false);
}

async function logout() {
    try {
        // Tear down everything that would otherwise keep running behind the
        // auth screen: the Telegram push listener, the hero rotation timer and
        // any other tracked interval.
        await stopLiveLibrarySync();
        stopHeroRotation();
        cleanupIntervals();
        stopQrLogin();

        await invoke('logout');
        mediaFiles = [];
        activeSourceId = 'me';
        sourcesConfig = { version: 1, sources: [{ id: 'me', source_type: 'saved', name: 'Saved Messages', is_default: true }], active_source_id: 'me' };
        if (elements.movieGrid) elements.movieGrid.innerHTML = '';
        if (elements.mainScreen) elements.mainScreen.style.display = 'none';
        if (elements.authScreen) elements.authScreen.style.display = 'block';
        if (elements.logoutBtn) elements.logoutBtn.style.display = '';
        beginQrLogin();
        updateStatus('offline', 'Disconnected');
    } catch (error) {
        console.error('Logout failed:', error);
        showError(errorMessage(error) || 'Logout failed');
    }
}

// No polling needed for Rust implementation as commands are direct
async function checkAuthOnStart() {
    try {
        const result = await invoke('check_auth_state');
        if (result.success && result.step === 'ready') {
            onAuthReady();
        } else {
            beginQrLogin();
        }
    } catch (e) {
        console.error("Auth check failed", e);
        beginQrLogin();
    }
}

// Note: checkAuthOnStart() is called from init() after DOMContentLoaded
// to ensure Tauri bridge and backend are ready

async function onAuthReady() {
    stopQrLogin();
    updateStatus('online', 'Connected');
    elements.authScreen.style.display = 'none';

    // Show full-screen loading skeleton immediately, before heavy work
    const appSkeleton = document.getElementById('app-loading-skeleton');
    if (appSkeleton) appSkeleton.style.display = 'flex';

    // Load sources from Telegram
    await loadSources();

    // Saved playback positions feed the card progress bars and the
    // Continue Watching rail, so load them before the first grid render.
    await loadResumeEntries();

    // Load media files from ALL sources combined
    await loadAllMedia();

    // Reveal the real UI and hide skeleton
    if (appSkeleton) {
        appSkeleton.style.opacity = '0';
        appSkeleton.style.transition = 'opacity 0.3s ease';
        setTimeout(() => { appSkeleton.style.display = 'none'; appSkeleton.style.opacity = ''; }, 320);
    }
    elements.mainScreen.style.display = 'flex';
    elements.statusIndicator.style.display = '';
    navigateTo('home');

    await renderContinueWatching(false);
    await refreshStorageAnalytics();
    startLiveLibrarySync();
    loadUserProfile();
}

async function loadUserProfile() {
    try {
        const user = await invoke('get_user_me');
        if (user) {
            const username = user.username || user.first_name || 'User';
            const firstName = user.first_name || username;
            const lastName = user.last_name || '';

            // Generate two-letter initials
            let initials = '';
            if (firstName && lastName) {
                initials = (firstName.charAt(0) + lastName.charAt(0)).toUpperCase();
            } else if (firstName) {
                // Use first two letters of first name if no last name
                initials = firstName.substring(0, 2).toUpperCase();
            } else {
                initials = 'US';
            }

            // Update sidebar avatar with two-letter initials
            if (elements.sidebarUserInitials) {
                elements.sidebarUserInitials.textContent = initials;
            }

            const sidebarName = document.getElementById('sidebar-user-name');
            if (sidebarName) sidebarName.textContent = firstName + (lastName ? ' ' + lastName : '');

            // Update settings page user info
            if (elements.settingsUserAvatar) {
                elements.settingsUserAvatar.textContent = initials;
            }
            if (elements.settingsUserName) {
                elements.settingsUserName.textContent = firstName + (lastName ? ' ' + lastName : '');
            }

            console.log('User profile loaded:', username, 'Initials:', initials);
        }
    } catch (e) {
        console.error('Failed to load user profile:', e);
    }
}

/**
 * Search every configured source on Telegram's servers, not just the pages
 * already loaded into `mediaFiles`.
 */
async function searchFiles(query) {
    // One account-wide search covers every chat, including ones not added as a
    // source, and avoids firing one request per source.
    try {
        const files = await invoke('search_all_media', { query, limit: 100 });
        return (files || []).map(file => ({
            ...file,
            sourceId: file.source_id || 'me'
        }));
    } catch (error) {
        console.warn('Account-wide search failed, falling back to per-source:', error);
    }

    const sources = sourcesConfig.sources?.length
        ? sourcesConfig.sources.map(source => source.id)
        : ['me'];

    const results = await Promise.allSettled(sources.map(async sourceId => {
        const files = await invoke('search_media', {
            query,
            sourceId: sourceId === 'me' ? null : sourceId,
            limit: 100
        });
        files.forEach(file => file.sourceId = sourceId);
        return files;
    }));

    return results
        .filter(result => result.status === 'fulfilled')
        .flatMap(result => result.value);
}

// ... Sorting functions remain same

// ===========================================
// PLAYER SCREEN
// ===========================================

async function openPlayerScreen(messageId, fileName, sourceIdOverride = null, startSeconds = 0) {
    currentMessageId = messageId;
    currentFileName = fileName;

    const sourceId = resolveSourceId(messageId, sourceIdOverride);
    currentStreamUrl = buildStreamUrl(messageId, sourceId === 'me' ? null : sourceId);

    await openCurrentInExternalPlayer('', startSeconds, messageId, sourceId);
}

/**
 * Playback is always external (VLC). There is no in-app player: the embedded
 * one was unreachable, since openPlayerScreen returned before ever calling it.
 */
async function openCurrentInExternalPlayer(reason = '', startSeconds = 0, messageId = currentMessageId, sourceId = null) {
    if (!currentStreamUrl) return;

    try {
        console.log('[Player] Opening in VLC:', currentFileName, reason, startSeconds || '');
        await invoke('open_in_player', {
            player: 'vlc',
            url: currentStreamUrl,
            startSeconds: startSeconds > 0 ? Math.floor(startSeconds) : null,
            messageId,
            sourceId: sourceId && sourceId !== 'me' ? sourceId : null,
        });
        console.log('[Player] VLC launched successfully');
    } catch (e) {
        console.error('[Player] Failed to open VLC:', e);
        alert('VLC Media Player is not installed.\n\nPlease install VLC from: https://www.videolan.org/vlc/\n\nVLC is required for video playback with full codec support (HEVC, MKV, multi-audio, etc.)');
    }
}

// ===========================================
// MOVIE API INTEGRATION (IMDb via Rust Backend)
// ===========================================

/**
 * Improved movie title extraction from filename
 */
function extractMovieTitle(filename) {
    let title = filename;

    // Remove file extension
    title = title.replace(/\.(mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts|m2ts|vob|rmvb|rm|3gp)$/i, '');

    // Strip ALL emojis first (before any other processing) - comprehensive Unicode emoji range
    title = title.replace(/[\u{1F000}-\u{1FFFF}]|[\u{2600}-\u{27BF}]|[\u{2B00}-\u{2BFF}]|[\u{FE00}-\u{FEFF}]|[\u{1F900}-\u{1F9FF}]|[\uD800-\uDBFF][\uDC00-\uDFFF]/gu, '');

    // Take only first meaningful part before channel-style separators
    const parts = title.split(/[+|@~]/);
    title = parts[0].trim();

    // Remove URLs (before separator cleanup)
    title = title.replace(/(?:https?:\/\/)?(?:www\.)\S+/gi, '');
    title = title.replace(/\bwww\.[^\s.]+\.[^\s]+/gi, '');

    // Extract year BEFORE cleanup that might remove it
    // Only treat it as a year if followed by noise tokens (not if it's mid-title like "2001: A Space Odyssey")
    const yearMatch = title.match(/(?<=[._\s\[(])((?:19|20)\d{2})(?=[._\s\])-]|$)/);
    const year = yearMatch ? yearMatch[1] : null;

    // Remove year from title only when surrounded by separators/noise (not mid-word)
    if (year) {
        title = title.replace(new RegExp(`(?<=[._\\s\\[(])${year}(?=[._\\s\\])-]|$)`, ''), ' ');
    }

    // Release group suffixes at the end. The group tag is usually the LAST
    // token ("H.264-NTb"), so it must be allowed to end the string — the old
    // pattern required a separator after the group and never matched those.
    title = title.replace(/[-.\s]+(YIFY|YTS(?:\.MX|\.AG)?|RARBG|SPARKS|GECKOS|FGT|EVO|NTb|NTG|CMRG|FLEET|BLOW|SiGMA|AGLET|Pahe|PSA|QxR|USURY|Yamraaj|XDMovi|MoviesMod|DesireMovies|9xMovies|HDHub4u|FilmyZilla|Vegamovies|TamilRockers|Tamilmv|MoviesDA|1TamilMV|Bolly4u|Khatrimaza|WorldFree4u|Filmywap|Mp4moviez|Coolmoviez|Rdxhd|Movierulz|Jalshamoviez|Downloadhub|Skymovieshd|Cinemavilla|Moviesda|Isaimini|Tamilyogi|Gomovies|SSR|GalaxyRG|MkvCage|MkvHub|MkvKing|Tigole|FraMeSToR|LAZYCUNTS|TOMMY|HANDJOB|TGx|CMS|HONE|FRDS|TTR|AMZN|WEB-DL)(?=[-.\s]|$).*$/gi, '');

    // Unknown release groups (nothing enumerates every group tag). Strip a
    // trailing -TOKEN only when what precedes it still looks like a release,
    // so real titles ending in a short word ("...No.Way") are left alone.
    const groupTail = title.match(/[-.\s][A-Za-z0-9]{2,16}$/);
    if (groupTail && groupTail.index > 0) {
        const head = title.slice(0, groupTail.index);
        // The year has already been removed by this point, so the only release
        // markers left are quality/source tokens — "1080p" must count, not just
        // a bare "1080", or every "...1080p.WEB.H264-GROUP" survives intact.
        if (/(19|20)\d{2}|\b\d{3,4}\s*[pi]\b|\b(1080|720|2160|480|4K)\b|BluRay|WEB-?DL|WEBRip|HDTV|BRRip|BDRip/i.test(head)) {
            title = head;
        }
    }

    const patterns = [
        /\(\s*\)/g,                                                           // Empty parentheses
        /\([^)]*$/g,                                                          // Unclosed parentheses at end
        /\[.*?\]/g,                                                            // [anything]
        /\{.*?\}/g,                                                            // {anything}
        /\b(S\d{1,2}E\d{1,2}(?:-?E?\d{1,2})?|Season\s?\d+|Episode\s?\d+)\b/gi,  // Series patterns
        /\b(?:2160|1080|720|480)\s*[pi]\b/gi,                                  // 1080p / 720i
        /(?<=[._\s\-\[(])(?:2160|1080|720|480)(?=[._\s\]\)-]|$)/gi,            // bare 1080
        /\b(4K|UHD|HDR10\+?|HDR|SDR|DV|Dolby\.?Vision)\b/gi,                   // Quality
        /\b(BluRay|BRRip|BDRip|WEBRip|WEB-DL|WEBDL|WEB|HDTV|DVDRip|DVDScr|HDRip|HQ|AMZN|NF|DSNP|HMAX|ATVP|PCOK|HULU|STV)\b/gi,  // Source
        /\b(x\.?264|x\.?265|H\.?264|H\.?265|HEVC|AVC|XviD|DivX|AV1|VP9|10bit|8bit|Hi10P)\b/gi,  // Codec
        /\b(AAC|AC3|DTS(?:-HD|-MA|-X)?|FLAC|MP3|EAC3|TrueHD|Atmos|DD\+?5\.?1|DDP?\d\.?\d?|MA\.\d\.\d)\b/gi,  // Audio
        /(?<=[._\s\-\[(])[257]\.[01](?=[._\s\]\)-]|$)/g,                       // bare 5.1 / 7.1 / 2.0
        // Language tags ONLY when appearing as standalone noise tokens (after a separator), not as part of a title
        /(?<=[._\s\[-])(Dual|Multi|ESub|ESubs|Subs?|Subtitles?|English|Hindi|Tamil|Telugu|Kannada|Malayalam|Bengali|Punjabi|Marathi|Korean|Japanese|Chinese|Arabic|Spanish|French|German|Italian|Portuguese|Russian|Turkish|Thai|Vietnamese)(?=[._\s\]-]|$)/gi,
        /\b(Extended|Unrated|Directors?\.?Cut|Theatrical|Remastered|IMAX|Open\.?Matte|Hybrid)\b/gi,
        /\b(PROPER|REPACK|REAL|INTERNAL|READNFO|RETAIL|EXTENDED|COMPLETE|REMUX)\b/gi,
        /\b(p\d{3,4})\b/gi,                                                   // p1080, p720 etc
        /-\s*$/, // Trailing dash
    ];

    for (const pattern of patterns) {
        title = title.replace(pattern, ' ');
    }

    // Clean up separators and whitespace
    title = title.replace(/[-_.]+/g, ' ');
    title = title.replace(/\s+/g, ' ');
    title = title.trim();

    // Remove trailing isolated digits (resolution fragments like "108" or "72")
    title = title.replace(/\s+\d{2,4}$/, '').trim();

    // Remove remaining lone special chars at end
    title = title.replace(/[\s\-_.,;:!?()[\]{}]+$/, '').trim();

    // Capitalize properly (title case) — helps API matching
    title = title.replace(/\b\w/g, c => c.toUpperCase());

    // Limit length — 60 chars to accommodate long valid titles
    if (title.length > 60) {
        title = title.substring(0, 60).trim();
    }

    return { title, year };
}

// ===========================================
// SERIES DETECTION & GROUPING
// ===========================================

/**
 * Detect if a filename is a TV series episode
 * Returns: { isSeries, showName, season, episode, title }
 */
function detectSeriesInfo(filename) {
    // Common TV series patterns
    const patterns = [
        // S01E01, S1E1, S01E01-E03 (multi-episode)
        {
            regex: /^(.+?)[\s._-]+S(\d{1,2})E(\d{1,2})(?:-?E?(\d{1,2}))?/i,
            handler: (match) => ({
                showName: cleanShowName(match[1]),
                season: parseInt(match[2]),
                episode: parseInt(match[3]),
                endEpisode: match[4] ? parseInt(match[4]) : null
            })
        },
        // 1x01, 1x1
        {
            regex: /^(.+?)[\s._-]+(\d{1,2})x(\d{1,2})/i,
            handler: (match) => ({
                showName: cleanShowName(match[1]),
                season: parseInt(match[2]),
                episode: parseInt(match[3])
            })
        },
        // Season 1 Episode 01
        {
            regex: /^(.+?)[\s._-]+Season[\s._-]?(\d{1,2})[\s._-]+Episode[\s._-]?(\d{1,2})/i,
            handler: (match) => ({
                showName: cleanShowName(match[1]),
                season: parseInt(match[2]),
                episode: parseInt(match[3])
            })
        },
        // [1x01] format
        {
            regex: /^(.+?)[\s._-]*\[(\d{1,2})x(\d{1,2})\]/i,
            handler: (match) => ({
                showName: cleanShowName(match[1]),
                season: parseInt(match[2]),
                episode: parseInt(match[3])
            })
        },
        // Episode 01 (when part of a series folder/context)
        {
            regex: /^(.+?)[\s._-]+(?:Ep?\.?|Episode)[\s._-]?(\d{1,3})/i,
            handler: (match) => ({
                showName: cleanShowName(match[1]),
                season: 1, // Assume season 1 if not specified
                episode: parseInt(match[2])
            })
        }
    ];

    for (const { regex, handler } of patterns) {
        const match = filename.match(regex);
        if (match) {
            const info = handler(match);
            return {
                isSeries: true,
                ...info,
                originalName: filename
            };
        }
    }

    // Not a series
    return {
        isSeries: false,
        showName: null,
        season: null,
        episode: null
    };
}

/**
 * Clean show name by removing special characters and extra spaces
 */
function cleanShowName(name) {
    return name
        .replace(/[._-]/g, ' ')  // Replace separators with spaces
        .replace(/\s+/g, ' ')    // Collapse multiple spaces
        .trim();
}

/**
 * Group media files into movies and series
 * @param {Array} mediaFiles - Array of media file objects
 * @returns {{ movies: Array, series: Map<string, SeriesInfo> }}
 */
function groupMediaBySeries(mediaFiles) {
    const movies = [];
    const seriesMap = new Map(); // showName -> SeriesInfo

    for (const file of mediaFiles) {
        const seriesInfo = detectSeriesInfo(file.file_name);

        if (seriesInfo.isSeries) {
            const showName = normalizeTitleKey(seriesInfo.showName);

            // Initialize series entry if not exists
            if (!seriesMap.has(showName)) {
                seriesMap.set(showName, {
                    name: seriesInfo.showName, // Original case
                    nameKey: showName,          // Lowercase for lookup
                    seasons: new Map(),         // season number -> episodes[]
                    totalEpisodes: 0,
                    files: [],
                    sources: new Set(),
                    qualities: new Set()
                });
            }

            const show = seriesMap.get(showName);

            // Add file to show's file list
            show.files.push(file);
            show.totalEpisodes++;

            // Track source and quality
            if (file.sourceId) show.sources.add(file.sourceId);
            detectQuality(file.file_name, file.height).forEach(q => show.qualities.add(q));

            // Initialize season if not exists
            if (!show.seasons.has(seriesInfo.season)) {
                show.seasons.set(seriesInfo.season, []);
            }

            // Add episode to season
            show.seasons.get(seriesInfo.season).push({
                ...file,
                episode: seriesInfo.episode,
                season: seriesInfo.season,
                seriesInfo: seriesInfo
            });
        } else {
            // It's a movie
            movies.push(file);
        }
    }

    // Post-processing: Sort episodes and detect season info
    for (const [showName, show] of seriesMap) {
        // Sort seasons
        show.seasonsArray = Array.from(show.seasons.keys()).sort((a, b) => a - b);

        // Sort episodes within each season
        for (const [seasonNum, episodes] of show.seasons) {
            episodes.sort((a, b) => a.episode - b.episode);
        }

        // Calculate total seasons
        show.totalSeasons = show.seasons.size;

        // Find latest episode (for "Continue Watching")
        show.latestEpisode = findLatestEpisode(show);
    }

    return { movies, series: seriesMap };
}

/**
 * Detect video quality from filename
 */
function detectQuality(filename, height = null) {
    const qualities = [];
    const lower = filename.toLowerCase();

    // Telegram reports the real video height; trust it over the filename.
    if (height > 0) {
        if (height >= 1800) qualities.push('4K');
        else if (height >= 1000) qualities.push('1080p');
        else if (height >= 700) qualities.push('720p');
        else qualities.push(`${height}p`);
    } else {
        if (lower.includes('2160') || lower.includes('4k') || lower.includes('uhd')) {
            qualities.push('4K');
        }
        if (lower.includes('1080')) {
            qualities.push('1080p');
        }
        if (lower.includes('720')) {
            qualities.push('720p');
        }
        if (lower.includes('480')) {
            qualities.push('480p');
        }
    }

    // HDR is never in the video attributes, only ever in the name.
    if (lower.includes('hdr')) {
        qualities.push('HDR');
    }

    return qualities;
}

/**
 * Find the latest episode in a series (by message_id or date)
 */
function findLatestEpisode(show) {
    let latest = null;
    let latestId = 0;

    for (const [seasonNum, episodes] of show.seasons) {
        for (const episode of episodes) {
            if (episode.message_id > latestId) {
                latestId = episode.message_id;
                latest = episode;
            }
        }
    }

    return latest;
}

/**
 * Find next episode after given episode
 */
/**
 * IMPROVED DEDUPLICATION with series support
 */
/**
 * Canonical form of a title for equality tests. Strips every separator so
 * "Avengers: Endgame", "Avengers.Endgame" and "Avengers Endgame" collapse to
 * one key — punctuation is cosmetic in release names but was previously part
 * of the identity, which let the same film through as separate entries.
 */
function normalizeTitleKey(value) {
    return (value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function deduplicateMediaFiles(files) {
    // key -> bucket of kept entries [{ index, year, file }]
    const buckets = new Map();
    const kept = [];

    for (const file of files) {
        const seriesInfo = detectSeriesInfo(file.file_name);
        let key;
        let year = null;

        if (seriesInfo.isSeries) {
            key = `series:${normalizeTitleKey(seriesInfo.showName)}:s${seriesInfo.season}e${seriesInfo.episode}`;
        } else {
            const parsed = extractMovieTitle(file.file_name);
            year = parsed.year;
            key = `movie:${normalizeTitleKey(parsed.title)}`;
        }

        let bucket = buckets.get(key);
        if (!bucket) {
            bucket = [];
            buckets.set(key, bucket);
        }

        // A missing year must not split a film into two entries. Two files that
        // BOTH name a year are only the same film when the years agree, so
        // remakes sharing a title (The Thing 1982 / 2011) stay separate.
        const match = bucket.find(entry =>
            entry.year === null || year === null || entry.year === year);

        if (!match) {
            bucket.push({ index: kept.length, year, file });
            kept.push(file);
            continue;
        }

        // Same film: keep the better copy.
        if (compareFileQuality(file, match.file)) {
            kept[match.index] = file;
            match.file = file;
            if (year !== null) match.year = year;
        }
    }

    console.log(`Deduplication: ${files.length} files -> ${kept.length} unique files`);
    return kept;
}

/**
 * Compare two files to determine which is better quality
 * Returns true if file1 is better than file2
 */
function compareFileQuality(file1, file2) {
    // Priority 1: File size (larger = better quality, usually)
    if (Math.abs(file1.file_size - file2.file_size) > file2.file_size * 0.1) {
        return file1.file_size > file2.file_size;
    }

    // Priority 2: Resolution
    const qualities1 = detectQuality(file1.file_name, file1.height);
    const qualities2 = detectQuality(file2.file_name, file2.height);

    const qualityOrder = { '4K': 4, '1080p': 3, '720p': 2, '480p': 1 };
    const maxQuality1 = Math.max(...qualities1.map(q => qualityOrder[q] || 0));
    const maxQuality2 = Math.max(...qualities2.map(q => qualityOrder[q] || 0));

    if (maxQuality1 !== maxQuality2) {
        return maxQuality1 > maxQuality2;
    }

    // Priority 3: Codec preference (HEVC/x265 > x264)
    const hasHEVC1 = /h\.?265|hevc|x265/i.test(file1.file_name);
    const hasHEVC2 = /h\.?265|hevc|x265/i.test(file2.file_name);

    if (hasHEVC1 !== hasHEVC2) {
        return hasHEVC1; // Prefer HEVC
    }

    // Default: keep newer file (higher message_id)
    return file1.message_id > file2.message_id;
}

/**
 * Bump whenever the metadata source changes shape. Entries written by an older
 * provider stay valid for the full 24h cache TTL, so without this a stale record
 * with an empty Plot would keep suppressing descriptions until it expired.
 */
const IMDB_CACHE_VERSION = 'v2';

/**
 * Search IMDb via Rust backend - with TTL cache
 * Returns a normalized movieData object with the same shape used throughout the UI.
 */
async function searchIMDb(title) {
    if (!title) return null;

    const cacheKey = `${IMDB_CACHE_VERSION}_imdb_${title.toLowerCase()}`;

    const cached = getCacheItem(cacheKey);
    if (cached !== null) return cached;

    try {
        const response = await fetch(buildBackendUrl(`/movie/${encodeURIComponent(title)}`));
        if (!response.ok) {
            // Don't cache 404s — a different variant might succeed
            return null;
        }

        const d = await response.json();
        if (!d || d.error) {
            return null;
        }

        const result = {
            Title: d.title,
            Year: d.year ? String(d.year) : '',
            Plot: d.plot || '',
            Poster: d.poster_url || null,
            Backdrop: d.banner_url || null,
            imdbRating: d.rating ? String(d.rating) : '',
            Genre: Array.isArray(d.genres) ? d.genres.join(', ') : '',
            Cast: d.cast || '',
            Directors: Array.isArray(d.directors) ? d.directors : [],
            FullCast: Array.isArray(d.full_cast) ? d.full_cast : [],
            TrailerStreams: Array.isArray(d.trailer_streams) ? d.trailer_streams : [],
            imdbID: d.imdb_id,
            source: 'imdb'
        };

        setCacheItem(cacheKey, result);
        return result;
    } catch (error) {
        console.error('IMDb API error:', error);
        return null;
    }
}

/**
 * Normalize a raw candidate string into a clean title for querying
 */
function normalizeCandidate(raw) {
    return raw
        .replace(/[._]/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/[\s\-_.,;:!?()[\]{}]+$/, '')
        .replace(/\b\w/g, c => c.toUpperCase())
        .trim();
}

/**
 * Build all title variants to try, using multiple independent extraction strategies
 * on both the cleaned title and the raw filename.
 * @param {string} cleanedTitle - Output of extractMovieTitle
 * @param {string} year - Extracted year (or null)
 * @param {string} rawFilename - Original filename
 */
function buildTitleVariants(cleanedTitle, year, rawFilename = '') {
    const candidates = [];

    // --- Strategy 1: cleaned title (full + progressively shorter) ---
    const t = cleanedTitle.trim();
    candidates.push(t);
    const words = t.split(' ');
    if (words.length > 4) candidates.push(words.slice(0, 4).join(' '));
    if (words.length > 3) candidates.push(words.slice(0, 3).join(' '));
    if (words.length > 2) candidates.push(words.slice(0, 2).join(' '));

    // --- Strategy 2: raw filename split at first quality/noise token ---
    if (rawFilename) {
        const noExt = rawFilename.replace(/\.(mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts|m2ts|vob|rmvb|rm|3gp)$/i, '');

        // Cut at first quality/source/codec token
        const noisePattern = /[\s._\-[\(](2160p?|1080p?|720p?|480p?|4K|UHD|BluRay|BRRip|BDRip|WEBRip|WEB[-.]?DL|HDTV|DVDRip|HEVC|x264|x265|H\.?264|H\.?265|REMUX|PROPER|REPACK)/i;
        const noiseMatch = noExt.match(noisePattern);
        if (noiseMatch) {
            const beforeNoise = noExt.slice(0, noiseMatch.index);
            candidates.push(normalizeCandidate(beforeNoise));
        }

        // Cut at year position (everything before the year)
        const yearInRaw = noExt.match(/[\s._\-\[(]((?:19|20)\d{2})[\s._\-\])]|$/);
        if (yearInRaw) {
            const beforeYear = noExt.slice(0, yearInRaw.index);
            candidates.push(normalizeCandidate(beforeYear));
        }

        // Cut at first opening bracket/paren
        const bracketMatch = noExt.match(/[\[(]/);
        if (bracketMatch) {
            const beforeBracket = noExt.slice(0, bracketMatch.index);
            candidates.push(normalizeCandidate(beforeBracket));
        }

        // Split on channel-style separators (+, |, @) and take first part
        const pipeParts = noExt.split(/[+|@~]/);
        if (pipeParts.length > 1) {
            candidates.push(normalizeCandidate(pipeParts[0]));
        }
    }

    // --- Strategy 3: title with year appended (IMDb suggestion handles "Inception 2010") ---
    if (year) {
        candidates.push(`${t} ${year}`);
        if (words.length > 3) candidates.push(`${words.slice(0, 3).join(' ')} ${year}`);
    }

    // Deduplicate, filter too-short or empty
    const seen = new Set();
    return candidates
        .map(c => (c || '').trim())
        .filter(c => {
            if (c.length < 2) return false;
            if (seen.has(c.toLowerCase())) return false;
            seen.add(c.toLowerCase());
            return true;
        });
}

/**
 * Search movie info via IMDb Rust backend.
 * Multi-attempt: tries progressively shorter title variants on failure.
 * Includes request deduplication to prevent duplicate API calls.
 * @param {string} filename
 * @param {'auto'|'movie'|'tv'} hint - Unused, kept for call-site compatibility
 */
async function searchMovieInfo(filename, hint = 'auto') {
    const { title, year } = extractMovieTitle(filename);
    if (!title || title.length < 2) return null;

    const dedupeKey = `movie_${title.toLowerCase()}_${year || ''}`;

    if (pendingMovieRequests.has(dedupeKey)) {
        return pendingMovieRequests.get(dedupeKey);
    }

    const fetchPromise = (async () => {
        const variants = buildTitleVariants(title, year, filename);

        for (const t of variants) {
            const result = await searchIMDb(t);
            if (result) return result;
        }

        return null;
    })();

    pendingMovieRequests.set(dedupeKey, fetchPromise);

    try {
        return await fetchPromise;
    } finally {
        pendingMovieRequests.delete(dedupeKey);
    }
}

function getPosterUrl(movieData, file = null) {
    // Priority 1: Movie API poster
    if (movieData?.Poster && movieData.Poster !== 'N/A') {
        return movieData.Poster;
    }

    // Priority 2: Telegram's own thumbnail (fallback)
    if (file?.has_thumb) {
        return buildBackendUrl(`/thumb/${file.message_id}`, {
            source: file.sourceId && file.sourceId !== 'me' ? file.sourceId : null
        });
    }

    return null;
}

/**
 * Get Telegram thumbnail URL for a file (for fallback use)
 */
function getTelegramThumbUrl(file) {
    if (file?.has_thumb) {
        return buildBackendUrl(`/thumb/${file.message_id}`, {
            source: file.sourceId && file.sourceId !== 'me' ? file.sourceId : null
        });
    }
    return null;
}

// ===========================================
// MOVIE GRID RENDERING (OPTIMIZED)
// ===========================================

async function renderMovieGrid() {
    const renderGeneration = ++movieGridRenderGeneration;
    const sorted = [...mediaFiles].sort((a, b) => b.message_id - a.message_id);
    const { movies: allMovies, series: allSeries } = groupMediaBySeries(sorted);
    libraryStats = { movies: allMovies.length, series: allSeries.size };
    const total = allMovies.length + allSeries.size;
    document.getElementById('sidebar-library-count').textContent = total;
    document.getElementById('sidebar-sources-count').textContent = sourcesConfig.sources.length;
    document.getElementById('collection-count').textContent = `${total} ${total === 1 ? 'title' : 'titles'}`;
    const sourceCount = sourcesConfig.sources.length;
    document.getElementById('library-summary').textContent = `${allMovies.length} ${allMovies.length === 1 ? 'movie' : 'movies'} · ${allSeries.size} ${allSeries.size === 1 ? 'show' : 'shows'} · ${sourceCount} connected ${sourceCount === 1 ? 'source' : 'sources'}`;
    refreshHomeVisibility();

    if (mediaFiles.length === 0) {
        document.getElementById('collection-empty').style.display = 'none';
        if (elements.emptyState) elements.emptyState.style.display = 'flex';
        // Clear sections if empty
        if (elements.latestReleasesRow) elements.latestReleasesRow.innerHTML = '';
        if (elements.movieGrid) elements.movieGrid.innerHTML = '';
        return;
    }
    if (elements.emptyState) elements.emptyState.style.display = 'none';

    const movies = libraryFilter === 'series' ? [] : [...allMovies];
    const series = libraryFilter === 'movies' ? new Map() : allSeries;
    if (librarySort === 'title') movies.sort((a, b) => extractMovieTitle(a.file_name).title.localeCompare(extractMovieTitle(b.file_name).title));
    document.getElementById('collection-empty').style.display = movies.length + series.size === 0 ? 'block' : 'none';

    // 1. Render Latest Releases (Top 15 movies only) to Horizontal Row
    if (elements.latestReleasesRow) {
        renderSectionRowOptimized(allMovies.slice(0, 15), elements.latestReleasesRow);
    }

    // 2. Render Main Grid with series and movies
    if (elements.movieGrid) {
        // Render series cards first
        const seriesCards = [];
        for (const show of series.values()) {
            // We can also optimize series card rendering by not blocking entirely, 
            // but there are usually fewer series than movies
            seriesCards.push(await renderSeriesCard(show));
        }

        // Render movie cards immediately without waiting for API
        const movieCardsHTML = [];
        for (let i = 0; i < movies.length; i++) {
            const file = movies[i];
            movieCardsHTML.push(renderMovieCardHTML(file, null));
        }

        // Ignore a slower metadata response after a newer filter selection.
        if (renderGeneration !== movieGridRenderGeneration) return;
        elements.movieGrid.innerHTML = seriesCards.join('') + movieCardsHTML.join('');
        const cards = [...elements.movieGrid.children].sort((a, b) => librarySort === 'title'
            ? a.querySelector('h3').textContent.localeCompare(b.querySelector('h3').textContent)
            : Number(b.dataset.added) - Number(a.dataset.added));
        elements.movieGrid.replaceChildren(...cards);

        // Attach series card click listeners
        attachSeriesCardListeners(series);

        // Fetch movie info in background to avoid blocking the UI
        setTimeout(async () => {
            for (let i = 0; i < movies.length; i += 10) {
                if (renderGeneration !== movieGridRenderGeneration) return;

                const batch = movies.slice(i, i + 10);
                const infoMap = await batchFetchMovieInfo(batch, 5);

                if (renderGeneration !== movieGridRenderGeneration) return;
                
                for (const file of batch) {
                    const data = infoMap.get(file.file_name);
                    if (data) {
                        const card = elements.movieGrid.querySelector(`.movie-card[data-message-id="${file.message_id}"]`);
                        if (card) {
                            // Create a temporary container to generate the updated inner HTML
                            const tempDiv = document.createElement('div');
                            tempDiv.innerHTML = renderMovieCardHTML(file, data);
                            const updatedCard = tempDiv.firstElementChild;
                            if (updatedCard) {
                                card.innerHTML = updatedCard.innerHTML;
                                card.dataset.omdb = JSON.stringify(data);
                            }
                        }
                    }
                }
                await new Promise(r => setTimeout(r, 50));
            }
        }, 100);
    }
}

/**
 * Render a horizontal scrolling row of movies (OPTIMIZED with batch fetch)
 */
async function renderSectionRowOptimized(files, container) {
    if (!container) return;
    if (files.length === 0) { container.innerHTML = ''; return; }
    const generation = String(Number(container.dataset.renderGeneration || 0) + 1);
    container.dataset.renderGeneration = generation;

    // Render Skeletons first for immediate feedback
    container.innerHTML = files.map((file, index) => `
        <div class="movie-card movie-card--skeleton" data-row-index="${index}"></div>
    `).join('');

    // Batch fetch all movie info at once
    const movieInfoMap = await batchFetchMovieInfo(files, 5);
    if (container.dataset.renderGeneration !== generation) return;

    // Update all cards with fetched data
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const movieData = movieInfoMap.get(file.file_name) || null;
        updateMovieCard(file, movieData, i, container, 'row');
    }
}

/**
 * Render search page grid with movies
 */
async function renderSearchGrid(files, sectionTitle = 'In your library') {
    const grid = elements.searchResults;
    if (!grid) return;
    const generation = String(Number(grid.dataset.renderGeneration || 0) + 1);
    grid.dataset.renderGeneration = generation;
    elements.searchSectionTitle.textContent = sectionTitle;
    elements.searchEmpty.style.display = files?.length ? 'none' : 'flex';
    grid.innerHTML = (files || []).map(file => renderMovieCardHTML(file, null)).join('');

    for (let i = 0; i < (files?.length || 0); i += 10) {
        const batch = files.slice(i, i + 10);
        const info = await batchFetchMovieInfo(batch, 5);
        if (grid.dataset.renderGeneration !== generation) return;
        for (const file of batch) {
            const card = [...grid.children].find(item =>
                Number(item.dataset.messageId) === file.message_id &&
                (item.dataset.openSourceId || 'me') === (file.sourceId || 'me'));
            if (card && info.get(file.file_name)) card.innerHTML = movieCardContents(file, info.get(file.file_name));
        }
    }
}

function updateMovieCard(file, movieData, index, container, type = 'grid') {
    const selector = type === 'row' ? `[data-row-index="${index}"]` : `[data-index="${index}"]`;
    const card = container.querySelector(selector);
    if (card) card.outerHTML = renderMovieCardHTML(file, movieData);
}

// ===========================================
// SERIES UI RENDERING
// ===========================================

/**
 * Render series card (collapsed view)
 */
async function renderSeriesCard(show) {
    // Fetch series info via IMDb Rust backend
    const movieData = await searchMovieInfo(show.name, 'tv');
    const posterUrl = movieData?.Poster && movieData.Poster !== 'N/A'
        ? movieData.Poster
        : null;

    const totalSeasons = show.totalSeasons;
    const totalEpisodes = show.totalEpisodes;
    return `
        <div class="series-card" role="button" tabindex="0" aria-label="Browse ${escapeAttr(show.name)} episodes" data-added="${Math.max(...[...show.seasons.values()].flat().map(file => file.message_id))}" data-show-name="${escapeAttr(show.nameKey)}">
            <div class="series-card__artwork">
            ${posterUrl ?
            `<img class="series-card__poster" src="${posterUrl}" alt="${escapeHtml(show.name)}" loading="lazy">` :
            `<div class="series-card__placeholder">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="2" y="4" width="20" height="16" rx="2"/>
                        <path d="M2 8h20M2 12h20M7 4v16"/>
                    </svg>
                </div>`
        }
            <div class="series-card__badge">TV SERIES</div>
            </div>
            <div class="series-card__info">
                <h3 class="series-card__title">${escapeHtml(show.name)}</h3>
                <div class="series-card__meta">
                    <span>${totalSeasons} season${totalSeasons > 1 ? 's' : ''}</span>
                    <span>·</span>
                    <span>${totalEpisodes} episodes</span>
                </div>
            </div>
        </div>
    `;
}

/**
 * Expand series to show season/episode list
 */
function expandSeries(showName, seriesMap) {
    const show = seriesMap.get(showName);
    if (!show) return;

    // Create modal or inline expansion
    const modal = document.createElement('div');
    modal.className = 'series-detail-modal';
    modal.innerHTML = `
        <div class="series-detail-modal__backdrop"></div>
        <div class="series-detail-modal__content" role="dialog" aria-modal="true" aria-labelledby="series-dialog-title" tabindex="-1">
            <button class="series-detail-modal__close" aria-label="Close series details">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
            </button>
            
            <div class="series-detail-header">
                <h2 id="series-dialog-title">${escapeHtml(show.name)}</h2>
                <p class="series-detail-stats">
                    ${show.totalSeasons} Seasons • ${show.totalEpisodes} Episodes
                </p>
            </div>
            
            <div class="series-detail-seasons">
                ${renderSeasonsList(show)}
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    const panel = modal.querySelector('[role="dialog"]');
    const close = () => { modal.remove(); releaseDialog(panel); };
    focusDialog(panel, close);
    modal.querySelector('.series-detail-modal__close').addEventListener('click', close);
    modal.querySelector('.series-detail-modal__backdrop').addEventListener('click', close);

    // Season accordion handlers
    modal.querySelectorAll('.season-header').forEach(header => {
        header.addEventListener('click', () => {
            header.parentElement.classList.toggle('season--expanded');
        });
    });

    // Episode click handlers
    modal.querySelectorAll('.episode-item').forEach(item => {
        item.addEventListener('click', () => {
            const messageId = parseInt(item.dataset.messageId);
            const fileName = item.dataset.fileName;
            const sourceId = item.dataset.sourceId;
            close();
            openPlayerScreen(messageId, fileName, sourceId);
        });
    });
}

/**
 * Render list of seasons with episodes
 */
function renderSeasonsList(show) {
    return show.seasonsArray.map(seasonNum => {
        const episodes = show.seasons.get(seasonNum);

        return `
            <div class="season">
                <div class="season-header">
                    <h3>Season ${seasonNum}</h3>
                    <span class="season-episode-count">${episodes.length} Episodes</span>
                    <svg class="season-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor">
                        <path d="M6 9l6 6 6-6"/>
                    </svg>
                </div>
                <div class="season-episodes">
                    ${episodes.map((ep, idx) => `
                        <div class="episode-item" 
                             data-message-id="${ep.message_id}" 
                             data-file-name="${escapeHtml(ep.file_name)}"
                             data-source-id="${ep.sourceId || 'me'}">
                            <div class="episode-number">${ep.episode}</div>
                            <div class="episode-info">
                                <span class="episode-title">Episode ${ep.episode}</span>
                                <span class="episode-meta">${formatBytes(ep.file_size)}</span>
                            </div>
                            <div class="episode-play">
                                <svg viewBox="0 0 24 24" fill="currentColor" width="20" height="20">
                                    <path d="M8 5v14l11-7z"/>
                                </svg>
                            </div>
                        </div>
                    `).join('')}
                </div>
            </div>
        `;
    }).join('');
}

/**
 * Render a single movie card as HTML string (for series integration)
 */
function movieCardContents(file, movieData) {
    const posterUrl = getPosterUrl(movieData, file);
    const extracted = extractMovieTitle(file.file_name);
    const title = movieData?.Title || extracted.title;
    const year = movieData?.Year || extracted.year || '';
    const rating = movieData?.imdbRating;
    const duration = movieData?.Runtime || formatDuration(file.duration);
    return `
        <div class="movie-card__artwork">
            ${posterUrl
                ? `<img class="movie-card__poster" src="${escapeAttr(posterUrl)}" alt="${escapeAttr(title)}" loading="lazy" decoding="async"${posterFallbackAttrs(getTelegramThumbUrl(file))}>`
                : `<div class="movie-card__placeholder"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4m-4 6h4m10-6h4m-4 6h4"/></svg></div>`}
            <div class="movie-card__play-overlay" aria-hidden="true"><div class="movie-card__play-icon"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></div></div>
            ${resumeProgressHTML(file)}
            <button type="button" class="movie-card__download-btn" title="Download" aria-label="Download ${escapeAttr(title)}" data-download="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" width="14" height="14"><path d="M5 16v4h14v-4M12 3v12m-4-4 4 4 4-4"/></svg></button>
        </div>
        <div class="movie-card__info">
            <h3 class="movie-card__title" title="${escapeAttr(title)}">${escapeHtml(title)}</h3>
            <div class="movie-card__meta">
                ${year ? `<span>${escapeHtml(String(year))}</span>` : ''}
                ${duration && duration !== 'N/A' ? `<span>${escapeHtml(duration)}</span>` : ''}
                ${rating && rating !== 'N/A' ? `<span class="card-rating" aria-label="IMDb rating ${escapeAttr(rating)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m12 3 2.8 5.7 6.3.9-4.6 4.4 1.1 6.3-5.6-3-5.6 3 1.1-6.3L3 9.6l6.2-.9Z"/></svg>${escapeHtml(rating)}</span>` : ''}
            </div>
        </div>`;
}

function renderMovieCardHTML(file, movieData) {
    const title = movieData?.Title || extractMovieTitle(file.file_name).title;
    return `<div class="movie-card" role="button" tabindex="0" aria-label="View ${escapeAttr(title)}"
        data-message-id="${file.message_id}"
        data-added="${file.message_id}"
        data-file-name="${escapeAttr(file.file_name)}"
        data-open-message-id="${file.message_id}"
        data-open-file-name="${escapeAttr(file.file_name)}"
        data-open-source-id="${file.sourceId && file.sourceId !== 'me' ? escapeAttr(file.sourceId) : ''}"
        data-omdb="${escapeAttr(JSON.stringify(movieData || {}))}">${movieCardContents(file, movieData)}</div>`;
}

/**
 * Attach click listeners to series cards
 */
function attachSeriesCardListeners(seriesMap) {
    document.querySelectorAll('.series-card').forEach(card => {
        card.addEventListener('click', () => {
            const showName = card.dataset.showName;
            expandSeries(showName, seriesMap);
        });
    });
}

// ===========================================
// EVENT LISTENERS
// ============================================

function setupEventListeners() {
    // Auth buttons
    elements.phoneBtn.addEventListener('click', submitPhoneNumber);
    elements.useQrBtn.addEventListener('click', beginQrLogin);
    elements.qrBtn.addEventListener('click', beginQrLogin);
    elements.usePhoneBtn.addEventListener('click', () => showAuthStep('phone'));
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

    // Cards share one delegated click handler, including download actions.
    document.addEventListener('keydown', event => {
        const card = event.target.closest('.movie-card, .series-card, .source-card');
        if (card && event.target === card && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            card.click();
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && elements.authScreen.style.display === 'none' && dialogStack.length === 0) {
            event.preventDefault();
            navigateTo('search');
        }
    });
    document.getElementById('header-search-btn').addEventListener('click', () => navigateTo('search'));
    document.getElementById('manage-sources-btn').addEventListener('click', () => navigateTo('sources'));
    document.getElementById('empty-add-source-btn').addEventListener('click', openAddSourceModal);
    document.querySelectorAll('[data-library-filter]').forEach(button => {
        button.addEventListener('click', () => {
            libraryFilter = button.dataset.libraryFilter;
            document.querySelectorAll('[data-library-filter]').forEach(filter => {
                const active = filter === button;
                filter.classList.toggle('active', active);
                filter.setAttribute('aria-pressed', String(active));
            });
            renderMovieGrid();
        });
    });
    elements.sortSelect.addEventListener('change', () => {
        librarySort = elements.sortSelect.value;
        renderMovieGrid();
    });
    const searchShortcut = document.querySelector('.header-search kbd');
    if (/Mac|iPhone|iPad/.test(navigator.platform)) searchShortcut.textContent = '⌘ K';

    // Hero thumbnails click handling
    elements.heroThumbnails?.addEventListener('click', (e) => {
        const thumb = e.target.closest('.hero-thumb');
        if (thumb) {
            const messageId = parseInt(thumb.dataset.messageId);
            const fileName = thumb.dataset.fileName;
            selectHeroMovie(messageId, fileName);
        }
    });

    elements.heroPlayBtn?.addEventListener('click', () => {
        const file = featuredMovieData?.file;
        if (file) openPlayerScreen(file.message_id, file.file_name, file.sourceId || null, fileResume(file)?.position_secs || 0);
    });
    document.getElementById('hero-details-btn').addEventListener('click', () => {
        const file = featuredMovieData?.file;
        if (file) showDetailModal(file.message_id, file.file_name, file.sourceId || null);
    });
    reducedMotion.addEventListener('change', () => {
        if (reducedMotion.matches) { stopHeroRotation(); setHeroTrailer([]); }
        else startHeroRotation();
    });

    // Detail modal close
    document.getElementById('detail-modal-close')?.addEventListener('click', closeDetailModal);
    document.getElementById('detail-modal-backdrop')?.addEventListener('click', closeDetailModal);
    document.addEventListener('keydown', event => {
        const active = dialogStack.at(-1);
        if (!active) return;
        if (event.key === 'Escape') { event.preventDefault(); active.close(); }
        if (event.key === 'Tab') {
            const focusable = [...active.panel.querySelectorAll('button:not(:disabled), input:not(:disabled), select, [tabindex="0"]')]
                .filter(item => item.getClientRects().length);
            const first = focusable[0], last = focusable.at(-1);
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }
    });

    // Detail modal play button → launch VLC
    // Detail modal play button -> launch in-app player
    document.getElementById('detail-play-btn')?.addEventListener('click', () => {
        if (!detailModalFile) return;
        const { messageId, fileName, sourceIdOverride } = detailModalFile;
        // Read before closeDetailModal() clears it.
        const startSeconds = detailResume?.position_secs || 0;
        closeDetailModal();
        openPlayerScreen(messageId, fileName, sourceIdOverride, startSeconds);
    });

    // Play from the beginning and forget the saved position.
    document.getElementById('detail-restart-btn')?.addEventListener('click', async () => {
        if (!detailModalFile) return;
        const { messageId, fileName, sourceIdOverride } = detailModalFile;
        const sourceId = resolveSourceId(messageId, sourceIdOverride);
        try {
            await invoke('clear_resume', {
                messageId,
                sourceId: sourceId !== 'me' ? sourceId : null
            });
        } catch (error) {
            console.warn('Could not clear resume position:', error);
        }
        await loadResumeEntries();
        closeDetailModal();
        openPlayerScreen(messageId, fileName, sourceIdOverride, 0);
    });

    // Detail modal download button
    document.getElementById('detail-download-btn')?.addEventListener('click', () => {
        if (detailModalFile) {
            const { messageId, fileName, sourceIdOverride } = detailModalFile;
            downloadFile(messageId, fileName, sourceIdOverride);
        }
    });

    document.getElementById('refresh-analytics-btn')?.addEventListener('click', refreshStorageAnalytics);
    document.getElementById('export-sources-btn')?.addEventListener('click', exportSourcePack);
    const importInput = document.getElementById('import-sources-input');
    document.getElementById('import-sources-btn')?.addEventListener('click', () => importInput?.click());
    importInput?.addEventListener('change', async () => {
        const file = importInput.files?.[0];
        if (!file) return;
        try {
            const added = await importSourcePack(file);
            if (!added) showError('No new accessible sources were found in this pack');
        } catch (error) {
            showError(errorMessage(error));
        } finally {
            importInput.value = '';
        }
    });

    elements.sidebarItems.forEach(item => {
        item.addEventListener('click', () => navigateTo(item.dataset.view));
    });

    // "See all" toggles a carousel between its first screenful and the
    // full set, keeping the rail scrollable without a separate page.
    document.querySelectorAll('.section-see-all').forEach(btn => {
        btn.addEventListener('click', () => {
            const row = document.getElementById(btn.dataset.target);
            if (!row) return;

            const expanded = row.classList.toggle('content-row--expanded');
            btn.textContent = expanded ? 'Show less' : 'See all';
            btn.setAttribute('aria-expanded', String(expanded));

            if (!expanded) row.scrollTo({ left: 0, behavior: 'smooth' });
        });
    });

    // Search input with debounce
    let searchTimeout;
    elements.searchInput?.addEventListener('input', (e) => {
        clearTimeout(searchTimeout);
        const query = e.target.value.trim().toLowerCase();

        searchTimeout = setTimeout(async () => {
            if (!query) {
                renderSearchGrid(mediaFiles, 'In your library');
                return;
            }

            const raw = e.target.value.trim();

            // Show what's already loaded straight away, then replace it with the
            // server-side result, which reaches history we never paged in.
            const local = mediaFiles.filter(file => {
                const { title } = extractMovieTitle(file.file_name);
                return title.toLowerCase().includes(query) ||
                    file.file_name.toLowerCase().includes(query);
            });
            renderSearchGrid(local, `Results for "${raw}"`);

            try {
                const remote = deduplicateMediaFiles([...local, ...await searchFiles(raw)]);
                // A newer keystroke may have landed while we were waiting.
                if (elements.searchInput.value.trim() !== raw) return;
                renderSearchGrid(remote, `Results for "${raw}"`);
            } catch (error) {
                console.error('Search error:', error);
            }
        }, 300);
    });

    // Discover Sources button
    elements.discoverSourcesBtn?.addEventListener('click', discoverSources);

    // Source Movies Back button
    elements.sourceMoviesBack?.addEventListener('click', goBackToSourcesList);

    // Source selector change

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

    // Theme toggle checkbox in settings
    elements.themeToggleCheckbox?.addEventListener('change', (e) => {
        const newTheme = e.target.checked ? 'dark' : 'light';
        setTheme(newTheme);
    });

    // Settings button in sidebar
    elements.settingsBtn?.addEventListener('click', switchToSettingsView);

    // Sidebar user avatar click - also goes to settings
    elements.sidebarUser?.addEventListener('click', switchToSettingsView);

}

// ===========================================
// INITIALIZE
// ===========================================

async function init() {
    // Initialize theme first
    initTheme();

    setupEventListeners();
    installPosterFallbacks();
    startDownloadProgressTracking();

    // Wait for Telegram client to be initialized.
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

    try {
        const info = await invoke('get_backend_info');
        backendUrl = `http://127.0.0.1:${info.port}`;
        backendToken = info.token;
    } catch (error) {
        console.error('Failed to get backend info:', error);
        showError('Local streaming backend unavailable');
        return;
    }

    // Trigger auth check
    checkAuthOnStart();
}

document.addEventListener('DOMContentLoaded', init);
