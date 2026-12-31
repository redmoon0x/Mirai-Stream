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
let postersEnabled = true;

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

    const [activeResult, offlineResult] = await Promise.allSettled([
        invoke('list_active_downloads'), refreshOfflineFiles(),
    ]);
    const active = activeResult.value || [];
    const done = offlineResult.value || [];
    const unavailable = [activeResult, offlineResult].some(result => result.status === 'rejected');
    empty.textContent = unavailable ? 'Some download information is unavailable.' : 'No active or saved downloads.';
    empty.hidden = !unavailable && (active.length > 0 || done.length > 0);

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
                    data-cancel-source="${escapeAttr(item.source_id)}">Cancel</button>
            </div>`;
    }).join('');

    const doneRows = done.map(item => `
        <div class="download-row download-row--done">
            <div class="download-row__info">
                <span class="download-row__name">${escapeHtml(item.file_name)}</span>
                <span class="download-row__meta">${formatBytes(item.file_size)} · saved offline</span>
            </div>
            <span class="download-row__badge" aria-hidden="true">✓</span>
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
    workspaceHeader: document.getElementById('workspace-header'),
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
    passwordVisibility: document.getElementById('password-visibility'),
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
    authMethodButtons: document.querySelectorAll('[data-auth-step]'),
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
    settingsUserLabel: document.getElementById('settings-user-label'),
    signOutDialog: document.getElementById('sign-out-dialog'),
    themeToggleCheckbox: document.getElementById('theme-toggle-checkbox'),
    posterToggleCheckbox: document.getElementById('poster-toggle-checkbox'),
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
    if (elements.signOutDialog.open) elements.signOutDialog.close();
    resetAccountDisplay();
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
 * Run an async worker over items with bounded concurrency, preserving order.
 */
async function runWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    let nextIndex = 0;
    const workerCount = Math.min(Math.max(1, limit), items.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
        while (nextIndex < items.length) {
            const index = nextIndex++;
            results[index] = await worker(items[index], index);
        }
    }));
    return results;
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
    if (metadataRetryTimer) {
        clearTimeout(metadataRetryTimer);
        metadataRetryTimer = null;
    }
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
    if (elements.authScreen.style.display !== 'none') {
        elements.authError.textContent = errorMessage(message);
        elements.authError.style.display = 'block';
        return;
    }
    const target = document.getElementById('app-toast');
    clearTimeout(toastTimer);
    target.textContent = errorMessage(message);
    target.style.display = 'block';
    toastTimer = setTimeout(() => { target.style.display = 'none'; }, 6000);
}

function clearAuthError() {
    elements.authError.style.display = 'none';
    elements.authError.textContent = '';
}

function setAuthLoading(message = '') {
    elements.authLoading.querySelector('span').textContent = message;
    elements.authLoading.style.display = message ? 'flex' : 'none';
    for (const button of [elements.phoneBtn, elements.codeBtn, elements.passwordBtn, ...elements.authMethodButtons]) {
        button.disabled = Boolean(message);
    }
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
    initPosterPreference();
}

function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('mirai-theme', theme);

    // Update settings checkbox if it exists
    if (elements.themeToggleCheckbox) {
        elements.themeToggleCheckbox.checked = (theme === 'dark');
    }
}

const POSTER_PREF_KEY = 'mirai-posters';

function initPosterPreference() {
    const stored = localStorage.getItem(POSTER_PREF_KEY);
    postersEnabled = stored !== 'off';
    document.documentElement.setAttribute('data-posters', postersEnabled ? 'on' : 'off');
    if (elements.posterToggleCheckbox) {
        elements.posterToggleCheckbox.checked = postersEnabled;
    }
}

function setPosterPreference(enabled) {
    postersEnabled = !!enabled;
    localStorage.setItem(POSTER_PREF_KEY, postersEnabled ? 'on' : 'off');
    document.documentElement.setAttribute('data-posters', postersEnabled ? 'on' : 'off');
    if (elements.posterToggleCheckbox) {
        elements.posterToggleCheckbox.checked = postersEnabled;
    }
    if (!elements.authScreen || elements.authScreen.style.display !== 'none') return;
    renderMovieGrid();
    renderHeroBanner();
    if (currentView === 'search') {
        const raw = elements.searchInput?.value.trim() || '';
        const query = raw.toLowerCase();
        const files = query
            ? mediaFiles.filter(file => extractMovieTitle(file.file_name).title.toLowerCase().includes(query) || file.file_name.toLowerCase().includes(query))
            : mediaFiles;
        renderSearchGrid(files, query ? `Results for "${raw}"` : 'In your library');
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
        elements.settingsView.querySelector('h1').focus({ preventScroll: true });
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

const PAGE_SIZE = 100;        // files per API call (Telegram's search page limit)
const MAX_PER_SOURCE = 5000; // safety cap — prevents infinite loop on huge channels
const SOURCE_FETCH_CONCURRENCY = 3; // bounded source fan-out to avoid flood waits

let backgroundLoadAbort = false; // set to true to cancel in-progress background fetch
let loadGeneration = 0;          // invalidates a superseded background index run

function mediaFileKey(file) {
    return `${file.sourceId || 'me'}:${file.message_id}`;
}

let mediaFileKeys = new Set();
function resetMediaFileIndex() {
    mediaFileKeys = new Set(mediaFiles.map(mediaFileKey));
}

/**
 * Append new files into the global library without O(n^2) scans. The expensive
 * sort/dedup/render work is debounced to at most once every 1.5s during
 * background pagination.
 */
let _renderTimer = null;
function applyGridUpdate() {
    mediaFiles.sort((a, b) => b.message_id - a.message_id);
    mediaFiles = deduplicateMediaFiles(mediaFiles);
    resetMediaFileIndex();
    renderMovieGrid();
}

function flushGridUpdate() {
    if (_renderTimer) {
        clearTimeout(_renderTimer);
        _renderTimer = null;
    }
    applyGridUpdate();
}

function scheduleGridUpdate(newFiles) {
    let added = 0;
    for (const file of newFiles) {
        const key = mediaFileKey(file);
        if (mediaFileKeys.has(key)) continue;
        mediaFileKeys.add(key);
        mediaFiles.push(file);
        added++;
    }
    if (!added) return;

    if (!_renderTimer) {
        _renderTimer = setTimeout(() => {
            _renderTimer = null;
            applyGridUpdate();
        }, 1500);
    }
}

/**
 * Load media from ALL sources with full pagination.
 *
 * Phase 1 (fast): Fetch first PAGE_SIZE files from every source (bounded
 *                 concurrency), render immediately so the user sees something.
 * Phase 2 (background): Paginate remaining files per source, appending to the
 *                 grid as each page arrives. Shows indexing progress bar.
 */
async function loadAllMedia() {
    if (isLoading) return;
    isLoading = true;
    const generation = ++loadGeneration;
    backgroundLoadAbort = false;
    elements.loadingMore.style.display = 'flex';
    indexingBar.show('Loading sources...');

    try {
        // ── Phase 1: first page from every source, bounded concurrency ──────
        const firstPageResults = await runWithConcurrency(
            sourcesConfig.sources,
            SOURCE_FETCH_CONCURRENCY,
            async (source) => {
                try {
                    const files = await fetchSourcePage(source.id, 0, PAGE_SIZE);
                    files.forEach(f => f.sourceId = source.id);
                    return { source, files };
                } catch (error) {
                    console.warn(`Source failed on first page (${source.name}):`, error);
                    return { source, files: null };
                }
            }
        );

        if (generation !== loadGeneration) return;

        let allFiles = [];
        // Track per-source pagination state for Phase 2
        const sourceStates = [];

        for (const { source, files } of firstPageResults) {
            if (!files) continue;
            allFiles = allFiles.concat(files);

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
        resetMediaFileIndex();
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

        // Process pending sources concurrently (bounded), page by page
        await runWithConcurrency(pending, SOURCE_FETCH_CONCURRENCY, async (state) => {
            const { source } = state;

            while (!state.exhausted && state.fetched < MAX_PER_SOURCE) {
                if (backgroundLoadAbort || generation !== loadGeneration) return;

                let page;
                try {
                    page = await fetchSourcePage(source.id, state.lastId, PAGE_SIZE);
                    page.forEach(f => f.sourceId = source.id);
                } catch (e) {
                    console.warn(`Page fetch failed for ${source.name}:`, e);
                    break;
                }

                if (backgroundLoadAbort || generation !== loadGeneration) return;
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
        });

        if (generation !== loadGeneration) return;

        // Final render to catch anything missed by debounce
        if (!backgroundLoadAbort) {
            flushGridUpdate();
            indexingBar.update('Done', mediaFiles.length, mediaFiles.length);
            setTimeout(() => indexingBar.hide(), 1500);
        } else {
            indexingBar.hide();
        }

    } catch (error) {
        console.error('loadAllMedia error:', error);
        if (generation === loadGeneration) {
            elements.loadingMore.style.display = 'none';
            isLoading = false;
            indexingBar.hide();
        }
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
        <div class="source-result-item" data-source-id="${escapeAttr(source.id)}" data-source-type="${escapeAttr(source.source_type)}" data-source-name="${escapeAttr(source.name)}">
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
        <div class="current-source-item ${source.is_default ? 'is-default' : ''}" data-source-id="${escapeAttr(source.id)}">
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
        <div class="source-card" role="button" tabindex="0" aria-label="Browse ${escapeAttr(source.name)}" data-source-id="${escapeAttr(source.id)}" data-source-name="${escapeAttr(source.name)}">
            <div class="source-card__gradient"></div>
            <div class="source-card__content">
                <div class="source-card__icon">
                    ${getSourceIcon(source.source_type)}
                </div>
                <span class="source-card__name">${escapeHtml(source.name)}</span>
                <span class="source-card__type">${source.source_type || 'Default'}</span>
            </div>
            ${!source.is_default ? `
                <button class="source-card__remove" data-source-id="${escapeAttr(source.id)}" title="Remove source">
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
        (files || []).forEach(file => { file.sourceId = sourceId; });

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
            const thumbUrl = file?.has_thumb && postersEnabled
                ? buildBackendUrl(`/thumb/${file.message_id}`, { source: sourceId && sourceId !== 'me' ? sourceId : null })
                : '';

            // Store thumb URL in data attribute for fallback
            card.dataset.thumbUrl = thumbUrl;
            card.innerHTML = `
                <div class="movie-poster-card__placeholder">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="2" y="4" width="20" height="16" rx="2"/>
                        <path d="M10 9l5 3-5 3V9z"/>
                    </svg>
                </div>
                ${posterUrl ?
                    `<img class="movie-poster-card__image" src="${escapeAttr(posterUrl)}" alt="${escapeAttr(title)}" loading="lazy" decoding="async"${posterFallbackAttrs(thumbUrl)}>` : ''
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
                 data-source-id="${escapeAttr(source.id)}" 
                 data-source-type="${escapeAttr(source.source_type)}" 
                 data-source-name="${escapeAttr(source.name)}">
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

    // Prefer a video movie for the featured slot over series episodes or audio.
    const { movies: heroMovies } = groupMediaBySeries(mediaFiles);
    const featuredFile = heroMovies.find(file =>
        (file.mime_type || '').startsWith('video') || file.height
    ) || heroMovies[0] || mediaFiles[0];
    featuredMovieId = featuredFile.message_id;
    featuredMovieData = { file: featuredFile, omdb: null };

    const seriesInfo = detectSeriesInfo(featuredFile.file_name);
    const title = seriesInfo.isSeries
        ? seriesInfo.showName
        : extractMovieTitle(featuredFile.file_name).title;

    // Update hero content
    if (elements.heroTitle) elements.heroTitle.textContent = title;
    if (elements.heroDescription) elements.heroDescription.textContent = 'From your personal collection. Ready to watch.';
    if (elements.heroGenres) elements.heroGenres.innerHTML = '';

    // Fetch movie data via IMDb Rust backend
    const movieData = seriesInfo.isSeries
        ? await searchSeriesInfo(seriesInfo.showName)
        : await searchMovieInfo(featuredFile.file_name);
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
                `<span>${escapeHtml(g.trim())}</span>`
            ).join('');
        }

        // Set backdrop image
        const backdropUrl = postersEnabled ? (movieData.Backdrop || getPosterUrl(movieData, featuredFile)) : null;
        if (backdropUrl && elements.heroBackdrop) {
            elements.heroBackdrop.style.backgroundImage = `url("${backdropUrl}")`;
        } else if (elements.heroBackdrop) {
            elements.heroBackdrop.style.backgroundImage = '';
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
    if (!thumb || !postersEnabled) return;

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
                `<span>${escapeHtml(g.trim())}</span>`
            ).join('');
        }

        const backdropUrl = postersEnabled ? (movieData.Backdrop || getPosterUrl(movieData, file)) : null;
        if (backdropUrl) {
            elements.heroBackdrop.style.backgroundImage = `url("${backdropUrl}")`;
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
    const detailAbout = document.getElementById('detail-about');
    const detailPanel = modal.querySelector('.detail-modal__panel');
    const detailPoster = document.getElementById('detail-poster');
    const detailDirectorsRow = document.getElementById('detail-directors-row');
    const detailDirectors = document.getElementById('detail-directors');
    const detailCastSection = document.getElementById('detail-cast-section');
    const detailCastRow = document.getElementById('detail-cast-row');
    const detailResumeBar = document.getElementById('detail-resume-bar');
    const detailDownloadBtn = document.getElementById('detail-download-btn');

    const { title: extractedTitle } = extractMovieTitle(fileName);
    if (detailTitle) detailTitle.textContent = extractedTitle;
    if (detailMeta) detailMeta.innerHTML = '';
    if (detailPlot) detailPlot.textContent = 'Loading…';
    if (detailDirectorsRow) detailDirectorsRow.style.display = 'none';
    if (detailCastSection) detailCastSection.style.display = 'none';
    if (detailAbout) detailAbout.classList.remove('has-poster');
    if (detailPanel) detailPanel.classList.remove('has-poster');
    if (detailPoster) detailPoster.style.backgroundImage = '';
    if (detailResumeBar) detailResumeBar.style.display = 'none';
    if (detailTrailer) { detailTrailer.removeAttribute('src'); detailTrailer.classList.remove('loaded'); }
    if (detailHeroImg) detailHeroImg.style.backgroundImage = '';
    if (detailDownloadBtn) {
        detailDownloadBtn.disabled = false;
        detailDownloadBtn.classList.remove('is-offline');
        detailDownloadBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="20" height="20"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> Download`;
    }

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

    // Hero backdrop
    const heroUrl = postersEnabled
        ? (movieData?.Backdrop || movieData?.Poster || getPosterUrl(movieData, file))
        : null;
    if (heroUrl && detailHeroImg) {
        const safeHeroUrl = String(heroUrl).replace(/["\\\r\n]/g, ch => encodeURIComponent(ch));
        detailHeroImg.style.backgroundImage = `url("${safeHeroUrl}")`;
    }

    // Poster overlapping the hero
    const posterUrl = getPosterUrl(movieData, file);
    if (posterUrl && detailPoster && detailAbout) {
        const safePoster = String(posterUrl).replace(/["\\\r\n]/g, ch => encodeURIComponent(ch));
        detailPoster.style.backgroundImage = `url("${safePoster}")`;
        detailAbout.classList.add('has-poster');
        if (detailPanel) detailPanel.classList.add('has-poster');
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
        if (movieData?.Year) parts.push(`<span class="meta-chip">${escapeHtml(String(movieData.Year))}</span>`);
        if (file?.duration) parts.push(`<span class="meta-chip">${escapeHtml(formatDuration(file.duration))}</span>`);
        if (file?.file_size) parts.push(`<span class="meta-chip">${escapeHtml(formatBytes(file.file_size))}</span>`);
        const quality = detectQuality(fileName, file?.height).join(' · ');
        if (quality) parts.push(`<span class="meta-badge">${escapeHtml(quality)}</span>`);
        if (movieData?.imdbRating && movieData.imdbRating !== 'N/A')
            parts.push(`<span class="meta-rating"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="m12 3 2.8 5.7 6.3.9-4.6 4.4 1.1 6.3-5.6-3-5.6 3 1.1-6.3L3 9.6l6.2-.9Z"/></svg>${escapeHtml(String(movieData.imdbRating))}</span>`);
        if (movieData?.Genre)
            movieData.Genre.split(',').slice(0, 4).forEach(g =>
                parts.push(`<span class="meta-badge">${escapeHtml(g.trim())}</span>`)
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
        detailCastRow.innerHTML = movieData.FullCast.slice(0, 12).map(actor => {
            const initials = (actor.name || '?')
                .split(/\s+/).filter(Boolean).slice(0, 2)
                .map(word => word.charAt(0)).join('').toUpperCase() || '?';
            return `
            <div class="cast-card">
                ${actor.headshot_url
                    ? `<img class="cast-card__img" src="${escapeAttr(actor.headshot_url)}" alt="${escapeAttr(actor.name)}" loading="lazy" data-fallback-hide="true">
                       <div class="cast-card__placeholder" style="display:none;">${escapeHtml(initials)}</div>`
                    : `<div class="cast-card__placeholder">${escapeHtml(initials)}</div>`
                }
                <span class="cast-card__name">${escapeHtml(actor.name)}</span>
                ${actor.role ? `<span class="cast-card__role">${escapeHtml(actor.role)}</span>` : ''}
            </div>`;
        }).join('');
        detailCastSection.style.display = 'block';
    }

    // Offline state on the download action
    if (detailDownloadBtn) {
        const offlineItem = offlineFiles.get(`${resumeSource}:${messageId}`);
        if (offlineItem) {
            detailDownloadBtn.disabled = true;
            detailDownloadBtn.classList.add('is-offline');
            detailDownloadBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="20" height="20"><polyline points="20 6 9 17 4 12"/></svg> Saved offline`;
        }
    }
}

/** Reflect the saved position in the detail modal's buttons. */
function updateDetailResumeUI() {
    const playBtn = document.getElementById('detail-play-btn');
    const restartBtn = document.getElementById('detail-restart-btn');
    const resumeBar = document.getElementById('detail-resume-bar');
    const resumeFill = document.getElementById('detail-resume-fill');
    const resumeLabel = document.getElementById('detail-resume-label');
    const secs = detailResume?.position_secs || 0;

    if (playBtn) {
        const label = secs > 0 ? `Resume ${formatClock(secs)}` : 'Play';
        playBtn.innerHTML = `
            <svg viewBox="0 0 24 24" fill="currentColor" width="20" height="20"><path d="M8 5v14l11-7z"/></svg>
            ${label}`;
    }
    if (restartBtn) restartBtn.style.display = secs > 0 ? 'inline-flex' : 'none';
    if (resumeBar) resumeBar.style.display = secs > 0 ? 'flex' : 'none';
    if (secs > 0 && detailResume) {
        const total = Number(detailResume.duration || 0);
        const pct = total > 0
            ? Math.max(2, Math.min(100, (Number(detailResume.position_secs || 0) / total) * 100))
            : Math.max(2, Math.min(100, (Number(detailResume.position_bytes || 0) / Number(detailResume.file_size || 1)) * 100));
        if (resumeFill) resumeFill.style.width = `${pct.toFixed(1)}%`;
        if (resumeLabel) {
            resumeLabel.textContent = total > 0
                ? `Resume at ${formatClock(secs)} · ${Math.round(pct)}% watched`
                : `Resume at ${formatClock(secs)}`;
        }
    }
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
    elements.qrCode.replaceChildren();
    elements.qrCode.classList.remove('qr-code--expired');
    elements.qrCountdown.textContent = '';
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
            ? `Refreshes in ${left}s`
            : 'Code expired. Waiting for a new one…';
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

function setSettingsFeedback(id, message, error = false) {
    const status = document.getElementById(id);
    status.textContent = message;
    status.dataset.error = String(error);
}

async function refreshStorageAnalytics(announce = false) {
    const refresh = document.getElementById('refresh-analytics-btn');
    if (refresh.disabled) return;
    refresh.disabled = true;
    setSettingsFeedback('storage-status', announce ? 'Checking storage…' : '');
    const libraryBytes = mediaFiles.reduce((sum, file) => sum + Number(file.file_size || 0), 0);
    const largestVideo = mediaFiles.reduce((max, file) => Math.max(max, Number(file.file_size || 0)), 0);
    const set = (id, value) => { document.getElementById(id).textContent = value; };
    set('analytics-files', mediaFiles.length.toLocaleString());
    set('analytics-library-size', formatBytes(libraryBytes));
    set('analytics-largest-file', largestVideo > 0 ? formatBytes(largestVideo) : '—');
    try {
        const items = await refreshOfflineFiles();
        const offlineBytes = items.reduce((sum, file) => sum + Number(file.file_size || 0), 0);
        set('analytics-offline-files', items.length.toLocaleString());
        set('analytics-offline-size', formatBytes(offlineBytes));
        if (announce) setSettingsFeedback('storage-status', 'Storage updated.');
    } catch {
        set('analytics-offline-files', '—');
        set('analytics-offline-size', '—');
        setSettingsFeedback('storage-status', 'Offline storage is unavailable. Try refreshing again.', true);
    } finally {
        refresh.disabled = false;
    }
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

function setPasswordVisibility(visible) {
    elements.passwordInput.type = visible ? 'text' : 'password';
    elements.passwordVisibility.textContent = visible ? 'Hide password' : 'Show password';
    elements.passwordVisibility.setAttribute('aria-pressed', String(visible));
}

function showAuthStep(step, { focus = true, hint, scanned = false } = {}) {
    stopQrLogin();
    clearAuthError();
    elements.codeInput.value = '';
    elements.passwordInput.value = '';
    setPasswordVisibility(false);
    elements.passwordHint.textContent = hint ? `Hint: ${hint}` : '';
    elements.passwordHint.hidden = !hint;

    const steps = {
        qr: [elements.qrStep, 'Scan with Telegram', 'Approve this device from your phone.', elements.authTitle],
        phone: [elements.phoneStep, 'Use your phone number', 'Include the country code for your Telegram number.', elements.phoneInput],
        code: [elements.codeStep, 'Enter your verification code', 'Check the Telegram app for your login code.', elements.codeInput],
        password: [elements.passwordStep, 'Enter your password', scanned
            ? 'QR scan approved. Enter your Telegram two-step verification password to finish.'
            : 'Telegram requires your two-step verification password.', elements.passwordInput],
    };
    for (const [name, [section]] of Object.entries(steps)) section.hidden = name !== step;
    const [, title, subtitle, target] = steps[step];
    elements.authTitle.textContent = title;
    elements.authSubtitle.textContent = subtitle;
    updateStatus('connecting', step === 'qr' ? 'Waiting for QR scan…' : 'Signing in…');
    if (focus) target.focus();
}

async function beginQrLogin({ focus = false, switchFromPhone = false, notice } = {}) {
    elements.workspaceHeader.inert = true;
    showAuthStep('qr', { focus });
    if (notice) showError(notice);
    const generation = qrLoginGeneration;
    elements.qrStatus.textContent = 'Creating a QR code…';
    qrFailures = 0;

    const poll = async (switchMethod = false) => {
        if (generation !== qrLoginGeneration) return;
        try {
            const result = await invoke('start_qr_login', { switchFromPhone: switchMethod });
            if (generation !== qrLoginGeneration) return;

            if (result.success && result.step === 'ready') {
                await onAuthReady();
                return;
            }
            if (result.success && result.step === 'password') {
                showAuthStep('password', { hint: result.error, scanned: true });
                return;
            }
            if (!result.success) {
                showError(result.error || 'Could not start QR login');
                elements.qrStatus.textContent = 'QR login failed. Try again or use your phone number.';
                return;
            }

            if (qrFailures) clearAuthError();
            qrFailures = 0;
            const token = result.token || result.qr_svg;
            if (result.qr_svg && token !== qrToken) {
                qrToken = token;
                qrExpiresAt = result.expires ? result.expires * 1000 : 0;
                elements.qrCode.innerHTML = result.qr_svg;
                elements.qrCode.classList.remove('qr-code--expired');
                startQrCountdown();
            }
            if (qrToken) elements.qrStatus.textContent = 'Waiting for you to scan and approve';
            qrLoginTimer = setTimeout(poll, QR_POLL_MS);
        } catch (error) {
            if (generation !== qrLoginGeneration) return;
            qrFailures++;
            if (qrFailures === QR_MAX_FAILURES) showError(errorMessage(error) || 'Could not reach Telegram');
            elements.qrStatus.textContent = qrFailures >= QR_MAX_FAILURES
                ? 'Still trying to connect. You can also use your phone number.'
                : 'Reconnecting to Telegram…';
            const delay = Math.min(QR_MAX_BACKOFF_MS, QR_POLL_MS * 2 ** Math.min(qrFailures - 1, 4));
            qrLoginTimer = setTimeout(poll, delay);
        }
    };
    await poll(switchFromPhone);
}

const authForms = [
    { form: elements.phoneStep, input: elements.phoneInput, key: 'phone', command: 'send_phone', busy: 'Sending a code…', missing: 'Enter your phone number.' },
    { form: elements.codeStep, input: elements.codeInput, key: 'code', command: 'send_code', busy: 'Verifying your code…', missing: 'Enter your verification code.' },
    { form: elements.passwordStep, input: elements.passwordInput, key: 'password', command: 'send_password', busy: 'Checking your password…', missing: 'Enter your Telegram password.' },
];

async function submitAuthForm({ input, key, command, busy, missing }) {
    if (elements.phoneBtn.disabled) return;
    clearAuthError();
    const value = key === 'password' ? input.value : input.value.trim();
    if (!value) {
        showError(missing);
        input.focus();
        return;
    }

    if (key === 'password') {
        input.value = '';
        setPasswordVisibility(false);
    }
    setAuthLoading(busy);
    try {
        const result = await invoke(command, { [key]: value });
        if (result.step === 'restart') {
            beginQrLogin({ focus: true, notice: result.error });
        } else if (!result.success) {
            input.focus();
            showError(result.error || 'Telegram could not complete sign-in. Try again.');
        } else if (result.step === 'ready') {
            await onAuthReady();
        } else {
            showAuthStep(result.step, { hint: result.error });
        }
    } catch (error) {
        showError(errorMessage(error) || 'Could not reach Telegram. Try again.');
        input.focus();
    } finally {
        setAuthLoading();
    }
}

async function logout() {
    elements.logoutBtn.disabled = true;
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
        resetAccountDisplay();
        beginQrLogin({ focus: true });
    } catch (error) {
        console.error('Sign-out failed:', error);
        showError(errorMessage(error) || 'Could not sign out');
    } finally {
        elements.logoutBtn.disabled = false;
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
    elements.workspaceHeader.inert = false;
    elements.statusIndicator.style.display = '';
    navigateTo('home');

    await renderContinueWatching(false);
    await refreshStorageAnalytics();
    startLiveLibrarySync();
    loadUserProfile();
}

function renderAccount(user) {
    const parts = [user?.first_name, user?.last_name].filter(Boolean);
    const name = parts.join(' ') || user?.username || 'Telegram';
    const initials = parts.length === 2
        ? `${Array.from(parts[0])[0]}${Array.from(parts[1])[0]}`.toUpperCase()
        : Array.from(name).slice(0, 2).join('').toUpperCase();
    elements.sidebarUserInitials.textContent = initials;
    document.getElementById('sidebar-user-name').textContent = name;
    elements.settingsUserAvatar.textContent = initials;
    elements.settingsUserName.textContent = name;
    elements.settingsUserLabel.textContent = user?.username ? `@${user.username}` : 'Telegram account';
}

function resetAccountDisplay() {
    elements.phoneInput.value = '';
    renderAccount(null);
    setSettingsFeedback('source-pack-status', '');
}

async function loadUserProfile() {
    try {
        const user = await invoke('get_user_me');
        if (elements.authScreen.style.display === 'none') renderAccount(user);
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
        try {
            await invoke('open_in_player', {
                player: 'mpv',
                url: currentStreamUrl,
                startSeconds: startSeconds > 0 ? Math.floor(startSeconds) : null,
                messageId,
                sourceId: sourceId && sourceId !== 'me' ? sourceId : null,
            });
            return;
        } catch (mpvError) {
            console.error('[Player] Failed to open VLC or mpv:', e, mpvError);
            alert('Mirai Stream could not launch VLC or mpv.\n\nInstall VLC (https://www.videolan.org/vlc/) or mpv, then try again. Video playback uses an external player; the rest of the app keeps working without one.');
        }
    }
}

async function openRepoLink(kind) {
    try {
        await invoke('open_repo_link', { kind });
    } catch (error) {
        console.warn('Could not open external link:', error);
    }
}

// ===========================================
// MOVIE API INTEGRATION (IMDb via Rust Backend)
// ===========================================

const MEDIA_EXT_RE = /(?:\.(?:mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts|m2ts|mts|vob|rmvb|rm|3gp|mpg|mpeg|m4a|mp3|flac|ogg|opus|wav|aac|m3u8))+$/i;
const EMOJI_RE = /[\u{1F000}-\u{1FFFF}]|[\u{2600}-\u{27BF}]|[\u{2B00}-\u{2BFF}]|[\u{FE00}-\u{FEFF}]|[\u{1F900}-\u{1F9FF}]|[\uD800-\uDBFF][\uDC00-\uDFFF]/gu;

const TITLE_STOPWORDS = new Set([
    'the', 'a', 'an', 'of', 'and', 'in', 'on', 'for', 'to', 'with', 'at', 'by', 'from', 'or', 'vs',
]);

// Quality / codec / source / audio / language / release-flag tokens. Everything
// after the first of these in a release filename is metadata noise (including
// trailing channel tags). Boundaries use non-alphanumeric lookarounds instead
// of \b because Telegram filenames separate words with underscores, which JS
// regexes count as word characters.
const RELEASE_CUT_RE = /(?<![a-z0-9])(?:2160p?|1440p?|1080p?|720p?|480p?|360p?|240p?|4k|8k|2k|uhd|fhd|hd|sd|hq|hdr10?\+?|hdr|sdr|dv|bluray|blu-ray|brrip|bdrip|bdremux|remux|webrip|web[-. ]?dl|webdl|web[-. ]?hd|webhd|hdtv|hdrip|hdts|hdtc|camrip|cam|hdcam|predvd|dvdrip|dvdscr|tsrip|prehd|x264|x265|h\.?264|h\.?265|hevc|avc|xvid|divx|av1|vp9|10bit|8bit|hi10p|aac\d?|ac3|eac3|dts(?:[- ]?(?:hd|ma|x))?|truehd|atmos|flac|mp3|dd\+?\d(?:\.\d)?|ddp|6ch|2ch|5\.1|7\.1|2\.0|\d{3,4}kbps|\d{3,4}mb|extended|unrated|uncut|uncensored|directors? cut|theatrical|remastered|imax|open matte|hybrid|proper|repack|internal|readnfo|retail|complete|combined|ova|dubb|dubbed|dub|subbed|esubs?|msubs?|subtitles?|subs?|dual|multi|audio|true\s+web|amzn|zee5|netflix|hotstar|webseries|full\s+(?:movie|film)|br)(?![a-z0-9])/i;

const SITE_GROUP_TOKENS = 'YIFY|YTS(?:\\.MX|\\.AG)?|RARBG|SPARKS|GECKOS|FGT|EVO|NTb|NTG|CMRG|FLEET|BLOW|SiGMA|AGLET|Pahe|PSA|QxR|USURY|Yamraaj|XDMovi|SSR|GalaxyRG|MkvCage|MkvHub|MkvKing|Tigole|FraMeSToR|LAZYCUNTS|TOMMY|HANDJOB|TGx|CMS|HONE|FRDS|TTR|AMZN|Movies?Mod|Movies?Drive|VegaMovies|HDHub4u|FilmyZilla|TamilRockers|Tamilmv|MoviesDA|1TamilMV|Bolly4u|Khatrimaza|WorldFree4u|Filmywap|Mp4moviez|Coolmoviez|Rdxhd|Movierulz|Jalshamoviez|Downloadhub|Skymovieshd|Cinemavilla|Isaimini|Tamilyogi|Gomovies|KatMovieHD|Moviesflix|MoviesKi|MkvMoviesPoint|MkvCinemas|PagalMovies|ExtraMovies|IBOMMA|TelegramChannel|HTMoviez|9xMovies|Movies4u|MoviesVerse|MoviesPoint|MoviesZilla|FilmZone|FilmClub|PrimeFlix|MovieHub|FreeMovies|MoviesFlix|World4uFree';
const SITE_GROUP_RE = new RegExp(`\\b(?:${SITE_GROUP_TOKENS})\\b`, 'gi');
const DOMAIN_TOKEN_RE = /\b[a-z0-9-]+\.(?:com|net|org|in|xyz|club|live|pro)\b/gi;

const LANGUAGE_WORDS = 'hindi|tamil|telugu|kannada|malayalam|bengali|punjabi|marathi|gujarati|urdu|english|korean|japanese|chinese|arabic|spanish|french|german|italian|portuguese|russian|turkish|thai|vietnamese|kannad';
const LANGUAGE_PHRASE_RE = new RegExp(`\\b(?:(?:${LANGUAGE_WORDS})\\s+(?:dubbed|dubb|dub|subbed|subs?|subtitles?|hq|hdrip|hdtc|hd|uncut)|(?:dual|multi)\\s*audio|dual\\s*audio|multi\\s*audio)\\b`, 'gi');
const DUBBED_SUB_RE = /\b(?:dubbed|dubb|dub|subbed|esubs?|msubs?|subtitles?|subs?|dual|multi|audio)\b/gi;
const RELEASE_FLAGS_RE = /\b(?:extended|unrated|uncut|uncensored|directors?\s*\.?\s*cut|theatrical|remastered|imax|open\s*matte|hybrid|proper|repack|internal|readnfo|retail|remux|complete|combined|ova|webseries)\b/gi;
const UPPER_RELEASE_FLAGS_RE = /\b(?:REAL|PROPER|REPACK|INTERNAL|READNFO|RETAIL|REMUX)\b/g;
const TRAILING_PROMO_RE = /(?:\s*[-–]?\s*\b(?:official\s+)?(?:trailer|teaser|promo)\b)+\s*$/i;
const SERIES_MARKER_RE = /\bS\d{1,2}[\s._-]*E\d{1,3}\b|\b\d{1,2}\s*x\s*\d{1,3}\b|\bSeason\s*\d{1,2}\b|\bEpisode\s*\d{1,3}\b|\bEP\.?\s*\d{1,3}(?:\s*[-–]\s*(?:EP)?\d{1,3})?\b|\bCOMBINED\b/i;

const titleParseCache = new Map();
const seriesParseCache = new Map();

function memoizeParse(cache, key, compute) {
    if (cache.has(key)) return cache.get(key);
    const value = compute();
    if (cache.size > 20000) cache.clear();
    cache.set(key, value);
    return value;
}

function regexMatches(re, text) {
    re.lastIndex = 0;
    const matched = re.test(text);
    re.lastIndex = 0;
    return matched;
}

function isNoiseGroup(text) {
    const trimmed = (text || '').trim();
    if (!trimmed) return true;
    if (/^(?:19|20)\d{2}$/.test(trimmed)) return true;
    if (new RegExp(`^(?:${LANGUAGE_WORDS})$`, 'i').test(trimmed)) return true;
    if (regexMatches(SERIES_MARKER_RE, trimmed)) return true;
    if (regexMatches(RELEASE_CUT_RE, trimmed)) return true;
    if (regexMatches(SITE_GROUP_RE, trimmed)) return true;
    if (regexMatches(LANGUAGE_PHRASE_RE, trimmed)) return true;
    const withoutNoise = trimmed
        .replace(/(?:19|20)\d{2}/g, ' ')
        .replace(RELEASE_CUT_RE, ' ')
        .replace(new RegExp(`\\b(?:${LANGUAGE_WORDS})\\b`, 'gi'), ' ')
        .replace(/\b(?:hd|sd|fhd|2k|8k|hq|atmos|truehd|ddp?|dd\+?5\.?1)\b/gi, ' ')
        .replace(DUBBED_SUB_RE, ' ')
        .replace(RELEASE_FLAGS_RE, ' ')
        .replace(SITE_GROUP_RE, ' ')
        .replace(/\b(?:official|full|movie|movies|watch|online|download|free|join|telegram|channel|sub|dub)\b/gi, ' ')
        .replace(/[\s._\-–+,|]+/g, '');
    return withoutNoise.length === 0;
}

function looksLikeSiteSegment(segment) {
    const text = (segment || '').trim();
    if (!text) return true;
    if (/^\d{2,4}p?$/i.test(text)) return true;
    if (/^(?:19|20)\d{2}$/.test(text)) return true;
    if (/^[xX]\d{1,2}$/.test(text)) return true;
    if (text.split(/\s+/).length > 5) return false;
    return /telegram|t\.me|channel\b|movies?(?:drive|mod|flix|hub|verse|villa|point|adda|zone|king|4u)|moviez|moviesz|filmy|hdhub|katmovie|mkv|4u\b|zilla|free\s*(?:movie|download)|official|trailer|teaser|promo|download|challengers/i.test(text);
}

/** Whether a string begins with a release-noise token (used after a year). */
function startsWithReleaseNoise(tail) {
    if (!tail) return true;
    if (new RegExp(`^(?:${LANGUAGE_WORDS})(?![a-z0-9])`, 'i').test(tail)) return true;
    if (/^(?:dubb?ed?|dual|multi|subs?|subtitles?|esubs?|full\s+(?:movie|film)|seasons?|webseries|true\s+web)(?![a-z0-9])/i.test(tail)) return true;
    const match = tail.match(RELEASE_CUT_RE);
    return !!match && match.index === 0;
}

function findReleaseYear(text) {
    const matches = [...text.matchAll(/(?<![A-Za-z0-9])((?:19|20)\d{2})(?![A-Za-z0-9])/g)];
    for (const match of matches) {
        const before = text.slice(0, match.index);
        const after = text.slice(match.index + match[1].length);
        const inBracket = /[([{]\s*$/.test(before) && /^\s*[\])}]/.test(after);
        if (!inBracket && !/[A-Za-z0-9]/.test(before)) continue;
        const tail = after.replace(/^[\s)\]}:.,\-]+/, '');
        if (inBracket || startsWithReleaseNoise(tail)) {
            return { year: match[1], index: match.index };
        }
    }
    return null;
}

/**
 * Telegram uploaders often prepend channel handles to filenames
 * ("KnMoviez Gandhada Gudi", "THE DD MOVIEZ Rakshasa", "Sandalwood Ayogya 2").
 * Drop those leading tag words when they sit in front of the actual title.
 */
function stripLeadingChannelPrefix(title) {
    const words = title.split(/\s+/).filter(Boolean);
    if (words.length < 2) return title;
    const channelRe = /moviez|moviesz|sandalwood/i;
    let cutIndex = -1;
    const limit = Math.min(words.length - 1, 3);
    for (let i = 0; i < limit; i++) {
        if (channelRe.test(words[i])) cutIndex = i;
    }
    if (cutIndex < 0) return title;
    const rest = words.slice(cutIndex + 1).join(' ');
    return rest || title;
}

function toTitleCase(text) {
    const minor = new Set(['an', 'and', 'as', 'at', 'but', 'by', 'for', 'from', 'in', 'into', 'nor', 'of', 'on', 'or', 'over', 'per', 'the', 'to', 'up', 'via', 'with']);
    return text.split(' ').map((word, index) => {
        if (!word) return word;
        const lower = word.toLowerCase();
        if (index > 0 && minor.has(lower)) return lower;
        return lower.charAt(0).toUpperCase() + lower.slice(1);
    }).join(' ');
}

/**
 * Extract a clean movie title and optional release year from a Telegram file name.
 *
 * The key insight is that everything after the first technical release token
 * (1080p, WEB-DL, x264, …) is metadata noise, including channel-added suffixes.
 * Cleaning that consistently is what lets the same film uploaded to several
 * channels collapse to one entry and keeps title lookups accurate.
 */
function extractMovieTitle(filename) {
    const cacheKey = String(filename || '');
    return memoizeParse(titleParseCache, cacheKey, () => {
        let title = cacheKey;

        title = title.replace(MEDIA_EXT_RE, '');
        title = title.replace(EMOJI_RE, ' ');

        // URLs, Telegram handles and domains are always noise.
        title = title.replace(/(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/\S+/gi, ' ');
        title = title.replace(/(?:https?:\/\/|www\.)\S+/gi, ' ');
        title = title.replace(DOMAIN_TOKEN_RE, ' ');
        title = title.replace(/(^|\s)@[A-Za-z0-9_]{3,}/g, ' ');

        // Channel-style separators split the title from appended channel tags.
        title = title.replace(/[|+~].*$/, ' ');

        // Drop channel segments like "MoviezAddaKA - ..." or "720" between dashes.
        const segments = title.split(/\s+[-–]\s+/);
        if (segments.length > 1) {
            const kept = segments.filter(part => !looksLikeSiteSegment(part));
            title = kept.length ? kept.join(' ') : segments.join(' ');
        }

        // Normalize word separators before year detection and token matching.
        title = title.replace(/[._]+/g, ' ').replace(/#/g, ' ').replace(/,/g, ' ');

        // Year is extracted before bracketed noise groups disappear.
        const yearInfo = findReleaseYear(title);
        const year = yearInfo ? yearInfo.year : null;

        // Truncated Telegram filenames leave unclosed brackets at the end.
        title = title.replace(/[\[{][^\]}]*$/g, ' ');
        title = title.replace(/\([^)]*$/g, ' ');
        // Square/curly brackets are almost always channel or release tags.
        title = title.replace(/[\[{][^\]}]*[\]}]/g, ' ');
        title = title.replace(/[\[\]{}]/g, ' ');
        // Parentheses are kept only when they carry part of the title ("(500) Days").
        title = title.replace(/\(([^()]*)\)/g, (match, inner) => isNoiseGroup(inner) ? ' ' : ` ${inner} `);

        // Cut off release metadata and any channel suffix that follows it.
        const cutIndex = title.search(RELEASE_CUT_RE);
        if (cutIndex >= 0) title = title.slice(0, cutIndex);

        title = stripLeadingChannelPrefix(title);

        if (year) {
            title = title.replace(new RegExp(`(?<![A-Za-z0-9])${year}(?![A-Za-z0-9])`), ' ');
        }

        title = title.replace(SITE_GROUP_RE, ' ');
        title = title.replace(LANGUAGE_PHRASE_RE, ' ');
        title = title.replace(DUBBED_SUB_RE, ' ');
        title = title.replace(RELEASE_FLAGS_RE, ' ');
        title = title.replace(UPPER_RELEASE_FLAGS_RE, ' ');
        title = title.replace(TRAILING_PROMO_RE, ' ');

        // Trailing language tags (also when glued to the previous word, e.g.
        // "ImmortalKannada") and leftover season markers like "S01".
        let previous;
        do {
            previous = title;
            title = title.replace(new RegExp(`\\s*(?:${LANGUAGE_WORDS})\\s*$`, 'i'), '').trim();
            title = title.replace(/\s+[Ss]\d{1,2}\s*$/, '').trim();
        } while (title !== previous);

        title = title.replace(/[-_]+/g, ' ');
        title = title.replace(/\s+/g, ' ').trim();
        title = title.replace(/^[\s\-–:;,.!?()[\]{}#]+|[\s\-–:;,.!?()[\]{}#]+$/g, '').trim();

        const rawTitle = title;

        if (!title) {
            title = cacheKey.replace(MEDIA_EXT_RE, '').replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
        }
        title = toTitleCase(title);
        if (title.length > 80) title = title.substring(0, 80).trim();

        return { title, year, rawTitle: rawTitle || title };
    });
}

// ===========================================
// SERIES DETECTION & GROUPING
// ===========================================

/**
 * Detect if a filename is a TV series episode
 * Returns: { isSeries, showName, season, episode, title }
 */
function normalizeSeriesFilename(filename) {
    let name = String(filename || '').replace(MEDIA_EXT_RE, '').replace(EMOJI_RE, ' ');
    name = name.replace(/(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/\S+/gi, ' ');
    name = name.replace(/(^|\s)@[A-Za-z0-9_]{3,}\b/g, ' ');
    name = name.replace(/#/g, ' ');
    // Keep bracketed segments only when they carry an episode marker; drop
    // channel tags like [MoviesDrive] or (1080p) before parsing.
    name = name.replace(/[\[{]([^\]}]*)[\]}]/g, (match, inner) => SERIES_MARKER_RE.test(inner) ? ` ${inner} ` : ' ');
    name = name.replace(/\(([^()]*)\)/g, (match, inner) => SERIES_MARKER_RE.test(inner) ? ` ${inner} ` : ' ');
    name = name.split(/[|+~]/)[0].trim();
    return name.replace(/\s+/g, ' ').trim();
}

/**
 * Detect if a filename is a TV series episode.
 * Returns: { isSeries, showName, season, episode, endEpisode, originalName }
 */
function detectSeriesInfo(filename) {
    const cacheKey = String(filename || '');
    return memoizeParse(seriesParseCache, cacheKey, () => {
        const name = normalizeSeriesFilename(cacheKey);
        const patterns = [
            // S01E01, S01.E01, S01 E01, S01E01-E03
            {
                regex: /^(.*?)[\s._-]*\bS(\d{1,2})[\s._-]*E(\d{1,3})(?:[\s._-]*(?:-|–|to)[\s._-]*E?(\d{1,3}))?\b/i,
                handler: (match) => ({
                    showName: cleanShowName(match[1]),
                    season: parseInt(match[2], 10),
                    episode: parseInt(match[3], 10),
                    endEpisode: match[4] ? parseInt(match[4], 10) : null,
                })
            },
            // 1x01, 01x01
            {
                regex: /^(.*?)[\s._-]*\b(\d{1,2})\s*[xX]\s*(\d{1,3})\b/,
                handler: (match) => ({
                    showName: cleanShowName(match[1]),
                    season: parseInt(match[2], 10),
                    episode: parseInt(match[3], 10),
                })
            },
            // Season 1 Episode 01 / Season 1 - Ep 1
            {
                regex: /^(.*?)[\s._-]*\bSeason[\s._-]*(\d{1,2})[\s._-]*(?:Episode|Ep\.?|E)[\s._-]*(\d{1,3})\b/i,
                handler: (match) => ({
                    showName: cleanShowName(match[1]),
                    season: parseInt(match[2], 10),
                    episode: parseInt(match[3], 10),
                })
            },
            // Episode 01 / Ep01 / E01 (assume season 1)
            {
                regex: /^(.*?)[\s._-]+(?:Episode|Ep\.?|E)[\s._-]*(\d{1,3})\b/i,
                handler: (match) => ({
                    showName: cleanShowName(match[1]),
                    season: 1,
                    episode: parseInt(match[2], 10),
                })
            }
        ];

        for (const { regex, handler } of patterns) {
            const match = name.match(regex);
            if (!match) continue;
            const prefix = (match[1] || '').trim();
            // A real show name is required; bare "S01E01" is not a show.
            if (!prefix || !/[A-Za-z\u00C0-\uFFFF]/.test(prefix)) continue;
            const info = handler(match);
            if (!info.showName || info.showName.length < 2) continue;
            if (!Number.isFinite(info.season) || !Number.isFinite(info.episode)) continue;
            return {
                isSeries: true,
                ...info,
                endEpisode: info.endEpisode ?? null,
                originalName: cacheKey,
            };
        }

        return {
            isSeries: false,
            showName: null,
            season: null,
            episode: null,
        };
    });
}

/**
 * Loose anime-style episode pattern ("Show Name - 01"). Only promoted to a
 * series when the same show has at least two distinct episodes.
 */
function detectLooseEpisode(filename) {
    const cacheKey = String(filename || '');
    const name = normalizeSeriesFilename(cacheKey);
    const match = name.match(/^(.+?)\s+[-–]\s+(\d{2,3})(?=[\s._\-([{]|$)/);
    if (!match) return null;
    const showName = cleanShowName(match[1]);
    if (!showName || !/[A-Za-z\u00C0-\uFFFF]/.test(showName)) return null;
    const episode = parseInt(match[2], 10);
    if (!Number.isFinite(episode)) return null;
    return {
        isSeries: true,
        showName,
        season: 1,
        episode,
        endEpisode: null,
        originalName: cacheKey,
    };
}

/**
 * Clean show name using the same release-noise pipeline as movie titles so
 * channel suffixes, years and quality tags do not split one show into many.
 */
function cleanShowName(name) {
    if (!name) return '';
    const raw = String(name).replace(MEDIA_EXT_RE, '').trim();
    if (!raw) return '';
    const parsed = extractMovieTitle(`${raw}.mkv`);
    if (parsed.title) return parsed.title;
    return raw.replace(/[._-]/g, ' ').replace(/\s+/g, ' ').trim();
}

function addSeriesFile(seriesMap, file, seriesInfo) {
    const nameKey = normalizeTitleKey(seriesInfo.showName);
    if (!nameKey) return;

    if (!seriesMap.has(nameKey)) {
        seriesMap.set(nameKey, {
            name: seriesInfo.showName,
            nameKey,
            seasons: new Map(),
            totalEpisodes: 0,
            totalSeasons: 0,
            files: [],
            sources: new Set(),
            qualities: new Set(),
        });
    }

    const show = seriesMap.get(nameKey);
    if (!show.seasons.has(seriesInfo.season)) {
        show.seasons.set(seriesInfo.season, []);
    }
    const episodes = show.seasons.get(seriesInfo.season);
    const newEpisode = {
        ...file,
        episode: seriesInfo.episode,
        season: seriesInfo.season,
        endEpisode: seriesInfo.endEpisode ?? null,
        seriesInfo,
    };

    // Multiple sources can carry the same episode; keep the better copy.
    const existingIndex = episodes.findIndex(
        ep => ep.episode === newEpisode.episode && (ep.endEpisode ?? null) === (newEpisode.endEpisode ?? null)
    );
    if (existingIndex === -1) {
        episodes.push(newEpisode);
    } else if (compareFileQuality(file, episodes[existingIndex])) {
        episodes[existingIndex] = newEpisode;
    }
}

/**
 * Group media files into movies and series.
 * @param {Array} mediaFiles
 * @returns {{ movies: Array, series: Map<string, SeriesInfo> }}
 */
function groupMediaBySeries(mediaFiles) {
    const movies = [];
    const seriesMap = new Map();
    const looseCandidates = [];

    for (const file of mediaFiles) {
        const seriesInfo = detectSeriesInfo(file.file_name);
        if (seriesInfo.isSeries) {
            addSeriesFile(seriesMap, file, seriesInfo);
            continue;
        }

        const loose = detectLooseEpisode(file.file_name);
        if (loose) looseCandidates.push({ file, info: loose });
        else movies.push(file);
    }

    // Promote loose "Show - 01" files only when at least two episodes exist.
    const looseByShow = new Map();
    for (const candidate of looseCandidates) {
        const key = normalizeTitleKey(candidate.info.showName);
        if (!looseByShow.has(key)) looseByShow.set(key, []);
        looseByShow.get(key).push(candidate);
    }
    for (const list of looseByShow.values()) {
        const distinctEpisodes = new Set(list.map(item => item.info.episode));
        if (distinctEpisodes.size >= 2) {
            for (const item of list) addSeriesFile(seriesMap, item.file, item.info);
        } else {
            for (const item of list) movies.push(item.file);
        }
    }

    for (const show of seriesMap.values()) {
        show.seasonsArray = Array.from(show.seasons.keys()).sort((a, b) => a - b);
        let total = 0;
        for (const [, episodes] of show.seasons) {
            episodes.sort((a, b) => a.episode - b.episode);
            total += episodes.length;
        }
        show.totalSeasons = show.seasons.size;
        show.totalEpisodes = total;
        show.files = [...show.seasons.values()].flat();
        show.sources = new Set();
        show.qualities = new Set();
        for (const episode of show.files) {
            if (episode.sourceId) show.sources.add(episode.sourceId);
            detectQuality(episode.file_name, episode.height).forEach(q => show.qualities.add(q));
        }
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
    return (value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function titleMatchTokens(value) {
    return (value || '')
        .toLowerCase()
        .replace(/['\u2019]/g, '')
        .split(/[^a-z0-9\u00c0-\uffff]+/i)
        .filter(token => token && !TITLE_STOPWORDS.has(token));
}

/** Tokens match exactly, or when one is the other with a 1-2 char uploader prefix. */
function tokensEquivalent(a, b) {
    if (a === b) return true;
    const [longer, shorter] = a.length >= b.length ? [a, b] : [b, a];
    const extra = longer.length - shorter.length;
    return shorter.length >= 4 && extra >= 1 && extra <= 2 && longer.endsWith(shorter);
}

function durationsCompatible(fileA, fileB) {
    const a = fileA?.duration;
    const b = fileB?.duration;
    if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
    const tolerance = Math.max(90, Math.max(a, b) * 0.02);
    return Math.abs(a - b) <= tolerance;
}

/**
 * Decide whether two parsed titles describe the same content. Exact canonical
 * keys are handled by the caller; this catches re-uploads whose filename gained
 * an unknown channel word but whose runtime matches.
 */
function titlesLikelySame(entry, candidate) {
    const a = entry.tokens;
    const b = candidate.tokens;
    if (!a.length || !b.length) return false;
    if (entry.year && candidate.year && entry.year !== candidate.year) return false;

    const setA = new Set(a);
    const setB = new Set(b);
    let common = 0;
    for (const token of setA) {
        if (setB.has(token)) common++;
    }
    const unionSize = setA.size + setB.size - common;
    const jaccard = unionSize ? common / unionSize : 0;
    const containment = common / Math.min(setA.size, setB.size);

    if (jaccard === 1) return true;

    const durationCompatible = durationsCompatible(entry.file, candidate.file);
    if (durationCompatible === false) return false;
    if (durationCompatible === true) {
        if (jaccard >= 0.75) return true;
        if (containment >= 0.9 && Math.abs(setA.size - setB.size) <= 2) return true;
        return false;
    }
    // Without runtimes to anchor the match, only merge near-identical titles.
    return jaccard >= 0.9 && Math.abs(setA.size - setB.size) <= 1;
}

function deduplicateMediaFiles(files) {
    // key -> bucket of kept entries [{ index, year, file, tokens }]
    const buckets = new Map();
    const movies = [];
    const kept = [];

    for (const file of files) {
        const seriesInfo = detectSeriesInfo(file.file_name);

        if (seriesInfo.isSeries) {
            const key = `series:${normalizeTitleKey(seriesInfo.showName)}:s${seriesInfo.season}e${seriesInfo.episode}${seriesInfo.endEpisode ? `-${seriesInfo.endEpisode}` : ''}`;
            let bucket = buckets.get(key);
            if (!bucket) {
                bucket = [];
                buckets.set(key, bucket);
            }
            const match = bucket[0];
            if (!match) {
                const entry = { index: kept.length, file };
                bucket.push(entry);
                kept.push(file);
                continue;
            }
            if (compareFileQuality(file, match.file)) {
                kept[match.index] = file;
                match.file = file;
            }
            continue;
        }

        const parsed = extractMovieTitle(file.file_name);
        const titleKey = normalizeTitleKey(parsed.title);
        if (!titleKey) {
            kept.push(file);
            continue;
        }
        const year = parsed.year || null;
        const key = `movie:${titleKey}`;
        let bucket = buckets.get(key);

        // A missing year must not split a film into two entries. Two files that
        // BOTH name a year are only the same film when the years agree, so
        // remakes sharing a title (The Thing 1982 / 2011) stay separate.
        if (bucket) {
            const match = bucket.find(entry =>
                entry.year === null || year === null || entry.year === year);
            if (match) {
                if (compareFileQuality(file, match.file)) {
                    kept[match.index] = file;
                    match.file = file;
                    if (year !== null) match.year = year;
                }
                continue;
            }
        }

        // Fallback for names that differ by an unknown channel word: compare
        // meaningful tokens and require matching runtime when titles differ.
        const tokens = titleMatchTokens(parsed.title);
        const candidate = { tokens, year, file };
        const fuzzy = movies.find(entry => titlesLikelySame(entry, candidate));
        if (fuzzy) {
            if (compareFileQuality(file, fuzzy.file)) {
                kept[fuzzy.index] = file;
                fuzzy.file = file;
                if (year !== null) fuzzy.year = year;
            }
            continue;
        }

        const entry = { index: kept.length, file, year, tokens };
        kept.push(file);
        if (!bucket) {
            bucket = [];
            buckets.set(key, bucket);
        }
        bucket.push(entry);
        movies.push(entry);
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
const IMDB_CACHE_VERSION = 'v4';
const resolvedMovieInfo = new Map();

function resolvedInfoKey(title, year, hint = 'auto') {
    const kind = hint === 'tv' ? 'tv' : 'auto';
    return `${IMDB_CACHE_VERSION}_resolved_${kind}_${normalizeTitleKey(title)}_${year || ''}`;
}

function readResolvedInfo(key) {
    if (resolvedMovieInfo.has(key)) return resolvedMovieInfo.get(key);
    const cached = getCacheItem(key);
    if (cached) {
        resolvedMovieInfo.set(key, cached);
        return cached;
    }
    return null;
}

function storeResolvedInfo(key, data) {
    if (!data) return;
    resolvedMovieInfo.set(key, data);
    setCacheItem(key, data);
}

/**
 * Synchronous cache lookup used while rendering cards so already-resolved
 * titles do not flash placeholders on every re-render.
 */
function getCachedMovieInfo(filename, hint = 'auto') {
    const { title, year } = extractMovieTitle(filename);
    if (!title) return null;
    return readResolvedInfo(resolvedInfoKey(title, year, hint));
}

function getCachedSeriesInfo(showName) {
    const title = (showName || '').trim();
    if (!title) return null;
    return readResolvedInfo(resolvedInfoKey(title, null, 'tv'));
}

/**
 * Search IMDb via Rust backend - with TTL cache
 * Returns a normalized movieData object with the same shape used throughout the UI.
 */
async function searchIMDb(title, { year = null, kind = null } = {}) {
    if (!title) return null;

    const cacheKey = `${IMDB_CACHE_VERSION}_imdb_${kind || 'any'}_${normalizeTitleKey(title)}_${year || ''}`;

    const cached = getCacheItem(cacheKey);
    if (cached !== null) return cached;

    try {
        const params = {};
        if (year) params.year = String(year);
        if (kind === 'tv' || kind === 'movie') params.kind = kind;
        const response = await fetch(buildBackendUrl(`/movie/${encodeURIComponent(title)}`, params));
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
 * Check that an IMDb result actually corresponds to the parsed filename title,
 * so a noisy query cannot silently attach an unrelated movie's poster.
 */
function titleMatchStats(parsedTitle, resultTitle) {
    const a = titleMatchTokens(parsedTitle);
    const b = titleMatchTokens(resultTitle);
    const used = new Set();
    let matched = 0;
    for (const token of b) {
        const idx = a.findIndex((candidate, i) => !used.has(i) && tokensEquivalent(candidate, token));
        if (idx >= 0) {
            used.add(idx);
            matched++;
        }
    }
    const coverage = a.length ? matched / a.length : 0;
    const resultCoverage = b.length ? matched / b.length : 0;
    const union = a.length + b.length - matched;
    const jaccard = union ? matched / union : 0;
    return { a, b, matched, coverage, resultCoverage, jaccard };
}

function titlesMatchForMetadata(parsedTitle, resultTitle) {
    const { a, b, resultCoverage, coverage } = titleMatchStats(parsedTitle, resultTitle);
    if (!a.length || !b.length) return false;
    if (resultCoverage >= 0.85 && coverage >= 0.6) return true;
    return resultCoverage >= 0.66 && coverage >= 0.75;
}

function isReasonableMetadata(parsedTitle, parsedYear, result) {
    if (!result || !result.Title) return false;
    const stats = titleMatchStats(parsedTitle, result.Title);
    if (!stats.a.length || !stats.b.length) return false;

    let yearMismatch = false;
    if (parsedYear) {
        const resultYear = parseInt(String(result.Year || '').slice(0, 4), 10);
        if (Number.isFinite(resultYear) && resultYear > 1800) {
            if (Math.abs(resultYear - Number(parsedYear)) > 1) yearMismatch = true;
        }
    }

    // Multi-word titles whose words all appear in the parsed filename are a
    // solid match even if the filename carried a different release year.
    if (stats.resultCoverage >= 0.9) {
        if (stats.b.length >= 2) return true;
        return !yearMismatch;
    }
    // Shorter IMDb title inside a noisy parsed title ("Hitori No Shita" →
    // "Hitori no Shita: The Outcast"). Year must not contradict.
    if (stats.resultCoverage >= 0.66 && stats.coverage >= 0.75) {
        return !yearMismatch;
    }
    return false;
}

/**
 * Build query variants from the cleaned title. The full title is tried first;
 * shorter prefixes and de-noised variants are fallbacks, and every result is
 * validated against the full parsed title before being accepted.
 */
function buildTitleVariants(cleanedTitle, year, filename = '') {
    const variants = [];
    const seen = new Set();
    const add = (title, variantYear = year) => {
        const clean = (title || '').trim();
        if (clean.length < 2) return;
        const key = `${clean.toLowerCase()}|${variantYear || ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        variants.push({ key, title: clean, year: variantYear });
    };
    const addWithYearFallback = (title) => {
        add(title, year);
        // The filename year is sometimes off; retry without the hint.
        if (year) add(title, null);
    };

    const parsed = filename ? extractMovieTitle(filename) : null;
    const rawTitle = (parsed?.rawTitle || cleanedTitle || '').trim();

    // 1. Primary cleaned title.
    addWithYearFallback(cleanedTitle);

    if (rawTitle) {
        const words = rawTitle.split(/\s+/).filter(Boolean);
        if (words.length) {
            // 2. Telegram uploaders glue random 1-2 char prefixes onto titles
            // ("cUdta Teer", "5Dada", "TAHello Ghost", "RSpider-Man").
            const first = words[0];
            let trimmedFirst = null;
            if (/^\d{1,3}(?=[A-Za-z])/.test(first)) trimmedFirst = first.replace(/^\d{1,3}/, '');
            else if (/^[a-z](?=[A-Z])/.test(first)) trimmedFirst = first.slice(1);
            else if (/^[A-Z]{2}(?=[A-Z][a-z])/.test(first)) trimmedFirst = first.slice(2);
            else if (/^[A-Z](?=[A-Z][a-z])/.test(first)) trimmedFirst = first.slice(1);
            if (trimmedFirst && trimmedFirst.length >= 2) {
                addWithYearFallback([trimmedFirst, ...words.slice(1)].join(' '));
            }
        }
        if (words.length >= 3) {
            // 3. A short leading token is usually channel noise ("Dno Extreme Job").
            const first = words[0];
            if (first.length <= 3 && !TITLE_STOPWORDS.has(first.toLowerCase()) && !/^\d+$/.test(first)) {
                addWithYearFallback(words.slice(1).join(' '));
            }
        }
        if (words.length >= 2) {
            // 4. "Show Seasons"/"Webseries" style suffixes, also glued to the last word.
            const last = words[words.length - 1];
            if (/^seasons{1,2}$/i.test(last) || /^webseries$/i.test(last)) {
                addWithYearFallback(words.slice(0, -1).join(' '));
            } else {
                const glued = last.match(/^(.{3,}?)(?:seasons{1,2}|season|webseries)$/i);
                if (glued) {
                    addWithYearFallback([...words.slice(0, -1), glued[1]].join(' '));
                }
            }
        }
    }

    // 5. Last resort for long noisy titles: shrink from the end.
    const words = (cleanedTitle || '').trim().split(/\s+/).filter(Boolean);
    if (words.length > 5) {
        add(words.slice(0, 5).join(' '), null);
        add(words.slice(0, 4).join(' '), null);
    } else if (words.length > 4) {
        add(words.slice(0, 4).join(' '), null);
    } else if (words.length > 3) {
        add(words.slice(0, 3).join(' '), null);
    }
    return variants.slice(0, 8);
}

/**
 * Search movie info via IMDb Rust backend, with validation and request dedupe.
 * @param {string} filename
 * @param {'auto'|'movie'|'tv'} hint
 */
async function searchMovieInfo(filename, hint = 'auto') {
    const { title, year } = extractMovieTitle(filename);
    if (!title || title.length < 2) return null;

    const effectiveHint = hint === 'tv' ? 'tv' : 'auto';
    const resolvedKey = resolvedInfoKey(title, year, effectiveHint);
    const cachedResolved = readResolvedInfo(resolvedKey);
    if (cachedResolved) return cachedResolved;

    const dedupeKey = `movie_${effectiveHint}_${title.toLowerCase()}_${year || ''}`;
    if (pendingMovieRequests.has(dedupeKey)) {
        return pendingMovieRequests.get(dedupeKey);
    }

    const fetchPromise = (async () => {
        for (const variant of buildTitleVariants(title, year, filename)) {
            const result = await searchIMDb(variant.title, {
                year: variant.year,
                kind: effectiveHint === 'tv' ? 'tv' : null,
            });
            if (result && isReasonableMetadata(title, year, result)) {
                storeResolvedInfo(resolvedKey, result);
                return result;
            }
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

/**
 * Series names come from `groupMediaBySeries` already cleaned, so query them
 * directly instead of re-parsing them as filenames.
 */
async function searchSeriesInfo(showName) {
    const title = (showName || '').trim();
    if (!title || title.length < 2) return null;

    const resolvedKey = resolvedInfoKey(title, null, 'tv');
    const cachedResolved = readResolvedInfo(resolvedKey);
    if (cachedResolved) return cachedResolved;

    const dedupeKey = `series_${title.toLowerCase()}`;
    if (pendingMovieRequests.has(dedupeKey)) {
        return pendingMovieRequests.get(dedupeKey);
    }

    const fetchPromise = (async () => {
        const result = await searchIMDb(title, { kind: 'tv' });
        if (result && isReasonableMetadata(title, null, result)) {
            storeResolvedInfo(resolvedKey, result);
            return result;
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
    if (!postersEnabled) return null;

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
    if (!postersEnabled) return null;
    if (file?.has_thumb) {
        return buildBackendUrl(`/thumb/${file.message_id}`, {
            source: file.sourceId && file.sourceId !== 'me' ? file.sourceId : null
        });
    }
    return null;
}

// ===========================================
// METADATA HYDRATION QUEUE
// ===========================================
// Runs independently of grid re-renders so indexing another page never cancels
// in-flight poster lookups. Results patch any rendered card for that movie.

const metadataQueue = [];
const queuedMetadataJobs = new Set();
const failedMetadataUntil = new Map();
let metadataActive = 0;
const MAX_METADATA_ACTIVE = 6;
const METADATA_RETRY_MS = 10 * 60 * 1000;
let currentSeriesMap = new Map();

function movieCardSelector(file) {
    const source = file.sourceId && file.sourceId !== 'me' ? file.sourceId : '';
    return `.movie-card[data-message-id="${file.message_id}"][data-open-source-id="${source}"]`;
}

function movieRenderKey(data) {
    return `${postersEnabled ? 'p1' : 'p0'}|${JSON.stringify(data || {})}`;
}

function applyMovieMetadata(file, data) {
    const cards = document.querySelectorAll(movieCardSelector(file));
    if (!cards.length) return;
    const title = data?.Title || extractMovieTitle(file.file_name).title;
    const inner = movieCardContents(file, data);
    for (const card of cards) {
        card.dataset.omdb = JSON.stringify(data);
        card.dataset.renderKey = movieRenderKey(data);
        card.setAttribute('aria-label', `View ${title}`);
        card.classList.remove('poster-error');
        card.innerHTML = inner;
    }
}

function applySeriesMetadata(showKey, data) {
    const card = document.querySelector(`.series-card[data-show-name="${showKey}"]`);
    if (!card) return;
    card.dataset.omdb = JSON.stringify(data);
    const poster = postersEnabled && data?.Poster && data.Poster !== 'N/A' ? data.Poster : '';
    card.dataset.posterKey = poster;
    if (!poster) return;
    const artwork = card.querySelector('.series-card__artwork');
    if (!artwork) return;
    let img = artwork.querySelector('.series-card__poster');
    if (!img) {
        img = document.createElement('img');
        img.className = 'series-card__poster';
        img.alt = data?.Title || card.querySelector('.series-card__title')?.textContent || '';
        img.loading = 'lazy';
        img.decoding = 'async';
        artwork.appendChild(img);
    }
    if (img.getAttribute('src') !== poster) {
        img.dataset.fallbackUsed = '';
        img.src = poster;
        card.classList.remove('poster-error');
    }
}

function queueMovieMetadata(files) {
    let changed = false;
    for (const file of files) {
        if (!file?.file_name) continue;
        const parsed = extractMovieTitle(file.file_name);
        if (!parsed.title) continue;
        if (getCachedMovieInfo(file.file_name)) continue;
        const key = resolvedInfoKey(parsed.title, parsed.year, 'auto');
        const failedUntil = failedMetadataUntil.get(key);
        if (failedUntil && failedUntil > Date.now()) continue;
        if (queuedMetadataJobs.has(key)) continue;
        queuedMetadataJobs.add(key);
        metadataQueue.push({ type: 'movie', file, key });
        changed = true;
    }
    if (changed) pumpMetadataQueue();
}

function queueSeriesMetadata(series) {
    let changed = false;
    for (const show of series.values()) {
        if (getCachedSeriesInfo(show.name)) continue;
        const key = resolvedInfoKey(show.name, null, 'tv');
        const failedUntil = failedMetadataUntil.get(key);
        if (failedUntil && failedUntil > Date.now()) continue;
        if (queuedMetadataJobs.has(key)) continue;
        queuedMetadataJobs.add(key);
        metadataQueue.push({
            type: 'series',
            showName: show.name,
            showKey: show.nameKey,
            key,
        });
        changed = true;
    }
    if (changed) pumpMetadataQueue();
}

let metadataRetryTimer = null;

function scheduleMetadataRetry() {
    if (metadataRetryTimer) return;
    let earliest = Infinity;
    for (const until of failedMetadataUntil.values()) {
        if (until > Date.now() && until < earliest) earliest = until;
    }
    if (!Number.isFinite(earliest)) return;
    metadataRetryTimer = setTimeout(() => {
        metadataRetryTimer = null;
        const now = Date.now();
        for (const [key, until] of [...failedMetadataUntil.entries()]) {
            if (until <= now) failedMetadataUntil.delete(key);
        }
        if (!elements.authScreen || elements.authScreen.style.display !== 'none') return;
        if (currentView === 'home') {
            renderMovieGrid();
            renderHeroBanner();
        } else if (currentView === 'search') {
            renderSearchGrid(mediaFiles, 'In your library');
        }
    }, Math.max(1000, earliest - Date.now()));
}

function pumpMetadataQueue() {
    while (metadataActive < MAX_METADATA_ACTIVE && metadataQueue.length > 0) {
        const job = metadataQueue.shift();
        metadataActive++;
        const lookup = job.type === 'series'
            ? searchSeriesInfo(job.showName)
            : searchMovieInfo(job.file.file_name);
        Promise.resolve(lookup).then(data => {
            if (!data) {
                failedMetadataUntil.set(job.key, Date.now() + METADATA_RETRY_MS);
                scheduleMetadataRetry();
                return;
            }
            failedMetadataUntil.delete(job.key);
            if (job.type === 'series') applySeriesMetadata(job.showKey, data);
            else applyMovieMetadata(job.file, data);
        }).catch(() => {}).finally(() => {
            queuedMetadataJobs.delete(job.key);
            metadataActive--;
            pumpMetadataQueue();
        });
    }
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

    // 2. Render Main Grid with series and movies (synchronously from cache)
    if (elements.movieGrid) {
        // Reuse existing card nodes across re-renders; rebuilding every image on
        // each indexing page used to make background loading visibly janky.
        const existingNodes = new Map();
        for (const child of elements.movieGrid.children) {
            const key = child.dataset.cardKey;
            if (key) existingNodes.set(key, child);
        }
        const makeNode = (html) => {
            const template = document.createElement('template');
            template.innerHTML = html.trim();
            return template.content.firstElementChild;
        };

        const desired = [];
        for (const show of series.values()) {
            const key = `series:${show.nameKey}`;
            const latestId = Math.max(...[...show.seasons.values()].flat().map(file => file.message_id));
            const seriesData = getCachedSeriesInfo(show.name);
            const posterKey = postersEnabled && seriesData?.Poster && seriesData.Poster !== 'N/A' ? seriesData.Poster : '';
            let node = existingNodes.get(key);
            if (!node || (node.dataset.posterKey || '') !== posterKey) {
                node = makeNode(renderSeriesCard(show, seriesData));
                if (node) node.dataset.posterKey = posterKey;
            } else {
                node.dataset.added = String(latestId);
                const meta = node.querySelector('.series-card__meta');
                if (meta) {
                    meta.innerHTML = `<span>${show.totalSeasons} season${show.totalSeasons > 1 ? 's' : ''}</span><span>·</span><span>${show.totalEpisodes} episodes</span>`;
                }
            }
            if (node) desired.push(node);
        }

        for (const file of movies) {
            const key = `movie:${file.sourceId || 'me'}:${file.message_id}`;
            const data = getCachedMovieInfo(file.file_name);
            const renderKey = movieRenderKey(data);
            let node = existingNodes.get(key);
            if (!node || (node.dataset.renderKey || '') !== renderKey) {
                node = makeNode(renderMovieCardHTML(file, data));
            }
            if (node) desired.push(node);
        }

        // Ignore a slower partial render after a newer filter selection.
        if (renderGeneration !== movieGridRenderGeneration) return;
        desired.sort((a, b) => librarySort === 'title'
            ? (a.querySelector('h3')?.textContent || '').localeCompare(b.querySelector('h3')?.textContent || '')
            : Number(b.dataset.added) - Number(a.dataset.added));
        elements.movieGrid.replaceChildren(...desired);

        // Attach series card click listeners
        attachSeriesCardListeners(series);

        // Queue missing metadata; the shared queue patches cards as results land.
        if (libraryFilter !== 'series') queueMovieMetadata(movies);
        if (libraryFilter !== 'movies') queueSeriesMetadata(series);
    }
}

/**
 * Render a horizontal scrolling row of movies.
 */
function renderSectionRowOptimized(files, container) {
    if (!container) return;
    if (files.length === 0) { container.innerHTML = ''; return; }
    container.innerHTML = files.map(file => renderMovieCardHTML(file, getCachedMovieInfo(file.file_name))).join('');
    queueMovieMetadata(files);
}

/**
 * Render search page grid with movies
 */
async function renderSearchGrid(files, sectionTitle = 'In your library') {
    const grid = elements.searchResults;
    if (!grid) return;
    elements.searchSectionTitle.textContent = sectionTitle;
    const list = files || [];
    elements.searchEmpty.style.display = list.length ? 'none' : 'flex';
    grid.innerHTML = list.map(file => renderMovieCardHTML(file, getCachedMovieInfo(file.file_name))).join('');
    queueMovieMetadata(list);
}

// ===========================================
// SERIES UI RENDERING
// ===========================================

/**
 * Render series card (collapsed view)
 */
function renderSeriesCard(show, movieData = undefined) {
    const data = movieData === undefined ? getCachedSeriesInfo(show.name) : movieData;
    const posterUrl = postersEnabled && data?.Poster && data.Poster !== 'N/A'
        ? data.Poster
        : null;

    const totalSeasons = show.totalSeasons;
    const totalEpisodes = show.totalEpisodes;
    const posterKey = postersEnabled && data?.Poster && data.Poster !== 'N/A' ? data.Poster : '';
    return `
        <div class="series-card" role="button" tabindex="0" aria-label="Browse ${escapeAttr(show.name)} episodes" data-card-key="series:${escapeAttr(show.nameKey)}" data-poster-key="${escapeAttr(posterKey)}" data-added="${Math.max(...[...show.seasons.values()].flat().map(file => file.message_id))}" data-show-name="${escapeAttr(show.nameKey)}">
            <div class="series-card__artwork">
                <div class="series-card__placeholder" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="2" y="4" width="20" height="16" rx="2"/>
                        <path d="M2 8h20M2 12h20M7 4v16"/>
                    </svg>
                </div>
                ${posterUrl ? `<img class="series-card__poster" src="${escapeAttr(posterUrl)}" alt="${escapeAttr(show.name)}" loading="lazy" decoding="async">` : ''}
                <div class="series-card__badge">SERIES</div>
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
                             data-file-name="${escapeAttr(ep.file_name)}"
                             data-source-id="${escapeAttr(ep.sourceId || 'me')}">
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
            <div class="movie-card__placeholder" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4m-4 6h4m10-6h4m-4 6h4"/></svg>
                <span class="movie-card__placeholder-title">${escapeHtml(title)}</span>
            </div>
            ${posterUrl
                ? `<img class="movie-card__poster" src="${escapeAttr(posterUrl)}" alt="${escapeAttr(title)}" loading="lazy" decoding="async"${posterFallbackAttrs(getTelegramThumbUrl(file))}>`
                : ''}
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
    const data = movieData || getCachedMovieInfo(file.file_name);
    const title = data?.Title || extractMovieTitle(file.file_name).title;
    return `<div class="movie-card" role="button" tabindex="0" aria-label="View ${escapeAttr(title)}"
        data-card-key="movie:${escapeAttr((file.sourceId || 'me') + ':' + file.message_id)}"
        data-render-key="${escapeAttr(movieRenderKey(data))}"
        data-message-id="${file.message_id}"
        data-added="${file.message_id}"
        data-file-name="${escapeAttr(file.file_name)}"
        data-open-message-id="${file.message_id}"
        data-open-file-name="${escapeAttr(file.file_name)}"
        data-open-source-id="${file.sourceId && file.sourceId !== 'me' ? escapeAttr(file.sourceId) : ''}"
        data-omdb="${escapeAttr(JSON.stringify(data || {}))}">${movieCardContents(file, data)}</div>`;
}

/**
 * Attach click listeners to series cards
 */
function attachSeriesCardListeners(seriesMap) {
    currentSeriesMap = seriesMap;
    document.querySelectorAll('.series-card').forEach(card => {
        if (card.dataset.listenersBound === '1') return;
        card.dataset.listenersBound = '1';
        card.addEventListener('click', () => {
            expandSeries(card.dataset.showName, currentSeriesMap);
        });
    });
}

// ===========================================
// EVENT LISTENERS
// ============================================

function setupEventListeners() {
    // Live demo + repo/About links
    document.getElementById('try-demo-btn')?.addEventListener('click', () => openRepoLink('demo'));
    document.querySelectorAll('[data-repo-link]').forEach(button => {
        button.addEventListener('click', () => openRepoLink(button.dataset.repoLink));
    });

    for (const authForm of authForms) {
        authForm.form.addEventListener('submit', event => {
            event.preventDefault();
            submitAuthForm(authForm);
        });
        authForm.input.addEventListener('input', clearAuthError);
    }
    for (const button of elements.authMethodButtons) {
        button.addEventListener('click', () => {
            if (button.dataset.authStep === 'qr') {
                beginQrLogin({ focus: true, switchFromPhone: !elements.phoneStep.hidden });
            } else {
                showAuthStep(button.dataset.authStep);
            }
        });
    }
    elements.passwordVisibility.addEventListener('click', () => {
        setPasswordVisibility(elements.passwordInput.type === 'password');
    });
    const { signOutDialog } = elements;
    elements.logoutBtn.addEventListener('click', () => {
        signOutDialog.returnValue = '';
        signOutDialog.showModal();
    });
    signOutDialog.addEventListener('close', () => {
        if (signOutDialog.returnValue === 'sign-out') logout();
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

    document.getElementById('refresh-analytics-btn').addEventListener('click', () => refreshStorageAnalytics(true));
    document.getElementById('export-sources-btn').addEventListener('click', () => {
        exportSourcePack();
        setSettingsFeedback('source-pack-status', 'Source pack download started.');
    });
    const importInput = document.getElementById('import-sources-input');
    const importButton = document.getElementById('import-sources-btn');
    importButton.addEventListener('click', () => importInput.click());
    importInput.addEventListener('change', async () => {
        const file = importInput.files?.[0];
        if (!file) return;
        importButton.disabled = true;
        setSettingsFeedback('source-pack-status', 'Checking sources in the pack…');
        try {
            const added = await importSourcePack(file);
            setSettingsFeedback('source-pack-status', added
                ? `Imported ${added} ${added === 1 ? 'source' : 'sources'}.`
                : 'No new accessible sources in this pack.');
            if (added) refreshStorageAnalytics();
        } catch (error) {
            setSettingsFeedback('source-pack-status', errorMessage(error), true);
        } finally {
            importInput.value = '';
            importButton.disabled = false;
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

    elements.posterToggleCheckbox?.addEventListener('change', (e) => {
        setPosterPreference(e.target.checked);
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

    invoke('get_app_version').then(version => {
        if (!version) return;
        const label = document.getElementById('app-version-info');
        if (label) label.textContent = `Mirai Stream ${version}`;
    }).catch(() => {});

    // Trigger auth check
    checkAuthOnStart();
}

document.addEventListener('DOMContentLoaded', init);
