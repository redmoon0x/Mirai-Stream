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
let isLoading = false;
let lastMessageId = 0;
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

// ===========================================
// LAZY LOADING WITH INTERSECTION OBSERVER
// ===========================================

const imageObserver = new IntersectionObserver((entries, observer) => {
    entries.forEach(entry => {
        if (entry.isIntersecting) {
            const img = entry.target;
            if (img.dataset.src) {
                img.src = img.dataset.src;
                img.removeAttribute('data-src');
            }
            observer.unobserve(img);
        }
    });
}, {
    rootMargin: '100px',
    threshold: 0.1
});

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

// ===========================================
// ADAPTIVE STREAMING - Network Quality Detection
// ===========================================

let estimatedNetworkQuality = 'auto'; // low, medium, high, auto
let lastDownloadSpeed = 0; // bytes per second

/**
 * Estimate network quality using Navigator.connection API or download speed tracking
 * Returns: 'low', 'medium', 'high'
 */
function getNetworkQuality() {
    // Try Navigator.connection API (available in some browsers)
    if (navigator.connection) {
        const conn = navigator.connection;
        const effectiveType = conn.effectiveType; // '4g', '3g', '2g', 'slow-2g'
        const downlink = conn.downlink; // Mbps estimate

        if (effectiveType === '4g' && downlink >= 5) {
            return 'high';  // Fast connection: 1MB chunks
        } else if (effectiveType === '4g' || effectiveType === '3g') {
            return 'medium'; // Moderate connection: 512KB chunks
        } else {
            return 'low';  // Slow connection: 256KB chunks
        }
    }

    // Fallback: use tracked download speed if available
    if (lastDownloadSpeed > 0) {
        const mbps = (lastDownloadSpeed * 8) / (1024 * 1024);
        if (mbps >= 10) return 'high';
        if (mbps >= 2) return 'medium';
        return 'low';
    }

    // Default to medium (balanced)
    return 'medium';
}

/**
 * Build stream URL with quality parameter
 */
function buildBackendUrl(path, params = {}) {
    const url = new URL(path, BACKEND_URL);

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
    const quality = getNetworkQuality();
    const file = mediaFiles.find(item => item.message_id === messageId);
    return buildBackendUrl(`/stream/${messageId}`, {
        quality,
        source: sourceId,
        filename: file?.file_name || currentFileName,
    });
}

function buildDownloadUrl(messageId, sourceId = null, fileName = null) {
    const params = { source: sourceId };
    if (fileName) params.filename = fileName;
    return buildBackendUrl(`/download/${messageId}`, params);
}

async function downloadFile(messageId, fileName, sourceId = null) {
    const button = document.querySelector(`[data-message-id="${messageId}"] [data-download]`);
    if (button) button.disabled = true;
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
        showError(`Download failed: ${error}`);
    } finally {
        if (button) button.disabled = false;
    }
}

let hasMoreFiles = true;
let currentSort = 'date-desc';
let currentMessageId = null;
let currentStreamUrl = null;
let currentPlayerFile = null;
const offlineFiles = new Map();
let liveSyncTimer = null;

// Watch Progress State
let watchProgress = { version: 1, items: {} };
let progressSaveTimer = null;
let currentFileName = null;  // Track current playing file name

// Source Management State
let sourcesConfig = { version: 1, sources: [{ id: 'me', source_type: 'saved', name: 'Saved Messages', is_default: true }], active_source_id: 'me' };
let activeSourceId = 'me';
let heroRotationInterval = null;
const HERO_ROTATION_DELAY = 8000;
let movieGridRenderGeneration = 0;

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

    // Auth UI
    authTitle: document.getElementById('auth-title'),
    authSubtitle: document.getElementById('auth-subtitle'),
    authError: document.getElementById('auth-error'),
    authLoading: document.getElementById('auth-loading'),

    // Buttons
    phoneBtn: document.getElementById('phone-btn'),
    useQrBtn: document.getElementById('use-qr-btn'),
    usePhoneBtn: document.getElementById('use-phone-btn'),
    codeBtn: document.getElementById('code-btn'),
    passwordBtn: document.getElementById('password-btn'),

    // Main
    searchInput: document.getElementById('search-input'),
    sortSelect: document.getElementById('sort-select'),
    movieGrid: document.getElementById('movie-grid'),
    loadingMore: document.getElementById('loading-more'),
    emptyState: document.getElementById('empty-state'),

    // Player
    videoPlayer: document.getElementById('video-player'),
    playerScreen: document.getElementById('player-screen'),
    playerBackBtn: document.getElementById('player-back-btn'),
    playerTitle: document.getElementById('player-title'),
    playerLoading: document.getElementById('player-loading'),
    playerError: document.getElementById('player-error'),
    playerErrorMessage: document.getElementById('player-error-message'),
    playerExternalBtn: document.getElementById('player-external-btn'),
    playerDownloadBtn: document.getElementById('player-download-btn'),
    playerErrorExternalBtn: document.getElementById('player-error-external-btn'),
    playerRetryBtn: document.getElementById('player-retry-btn'),
    audioTrackSelector: document.getElementById('audio-track-selector'),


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
const { invoke, convertFileSrc } = window.__TAURI__.core;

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
 * Throttle function - limits function calls to once per interval
 * @param {Function} func - Function to throttle
 * @param {number} limit - Limit in ms
 * @returns {Function} Throttled function
 */
function throttle(func, limit) {
    let inThrottle;
    return function (...args) {
        if (!inThrottle) {
            func.apply(this, args);
            inThrottle = true;
            setTimeout(() => inThrottle = false, limit);
        }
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
const activeEventListeners = [];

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

    // Update settings checkbox if it exists
    if (elements.themeToggleCheckbox) {
        elements.themeToggleCheckbox.checked = (theme === 'dark');
    }
}

function toggleTheme() {
    const currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    setTheme(newTheme);
}

function switchToSettingsView() {
    // Remove active from all sidebar items
    elements.sidebarItems.forEach(i => i.classList.remove('active'));

    // Hide all views
    if (elements.searchView) elements.searchView.style.display = 'none';
    if (elements.sourcesView) elements.sourcesView.style.display = 'none';
    if (elements.heroBanner) elements.heroBanner.style.display = 'none';
    if (elements.allMoviesSection) elements.allMoviesSection.style.display = 'none';
    const latestSection = document.getElementById('latest-releases-section');
    if (latestSection) latestSection.style.display = 'none';

    // Show settings view
    if (elements.settingsView) elements.settingsView.style.display = 'block';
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

    // Periodic auto-save every 30 seconds to prevent data loss on crash
    progressSaveTimer = setInterval(() => {
        if (currentMessageId && video.currentTime > 0 && video.duration > 0) {
            updateVideoProgress(currentMessageId, video.currentTime, video.duration, currentFileName);
            saveWatchProgress();
        }
    }, 30000);
    registerInterval(progressSaveTimer);
}

/**
 * Stop tracking playback progress
 */
function stopProgressTracking() {
    const video = elements.videoPlayer;
    video.removeEventListener('timeupdate', onTimeUpdate);
    video.removeEventListener('pause', onVideoPause);

    if (progressSaveTimer) {
        clearTrackedInterval(progressSaveTimer);
        progressSaveTimer = null;
    }

    // Final save on stop
    if (currentMessageId && video.currentTime > 0) {
        saveWatchProgress();
    }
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
        const thumbUrl = file?.has_thumb ?
            buildBackendUrl(`/thumb/${file.message_id}`, { source: file.sourceId && file.sourceId !== 'me' ? file.sourceId : null })
            : null;

        if (posterUrl) {
            const placeholder = card.querySelector('.continue-card__placeholder');
            if (placeholder) {
                const img = document.createElement('img');
                img.className = 'continue-card__poster';
                img.src = posterUrl;
                img.alt = movieData?.Title || item.file_name;
                img.loading = 'lazy';
                img.onerror = () => {
                    img.onerror = null;
                    // Fallback to Telegram thumbnail
                    if (thumbUrl && img.src !== thumbUrl) {
                        img.src = thumbUrl;
                    } else {
                        img.style.display = 'none';
                    }
                };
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

    // Cancel any in-progress background crawl before reloading
    backgroundLoadAbort = true;

    // Reset media and reload
    mediaFiles = [];
    lastMessageId = 0;
    hasMoreFiles = true;

    await loadAllMedia();
    saveSources();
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
                    <strong>Add more sources!</strong>
                    <span>Search for Telegram groups, channels, or contacts with movies below to add them as media sources.</span>
                </div>
            </div>
        `;
    }

    // Show all sources
    html += sources.map(source => `
        <div class="source-card" data-source-id="${source.id}" data-source-name="${escapeHtml(source.name)}">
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
                    `<img class="movie-poster-card__image" src="${posterUrl}" alt="${escapeHtml(title)}" loading="lazy" onerror="this.onerror=null; var t=this.parentElement.dataset.thumbUrl; if(t&&this.src!==t){this.src=t;}else{this.parentElement.classList.add('poster-error');}">` :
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

    const { title } = extractMovieTitle(featuredFile.file_name);

    // Update hero content
    if (elements.heroTitle) elements.heroTitle.textContent = title;
    if (elements.heroDescription) elements.heroDescription.textContent = 'Loading movie info...';
    if (elements.heroGenres) elements.heroGenres.innerHTML = '';

    // Fetch movie data via IMDb Rust backend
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
 * Start/Reset hero auto-rotation (with cleanup tracking)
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

    detailModalFile = { messageId, fileName, sourceIdOverride };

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

    // Fetch movie data
    const file = mediaFiles.find(f => f.message_id === messageId);
    const movieData = await searchMovieInfo(fileName);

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
                    ? `<img class="cast-card__img" src="${actor.headshot_url}" alt="${escapeHtml(actor.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';">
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

function closeDetailModal() {
    const modal = document.getElementById('detail-modal');
    if (!modal) return;
    modal.style.display = 'none';
    document.body.style.overflow = '';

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

function stopQrLogin() {
    qrLoginGeneration++;
    if (qrLoginTimer) {
        clearTimeout(qrLoginTimer);
        qrLoginTimer = null;
    }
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
    updateSourceDropdown();
    await loadAllMedia();
    return added;
}

function startLiveLibrarySync() {
    if (liveSyncTimer) clearInterval(liveSyncTimer);
    liveSyncTimer = setInterval(async () => {
        if (document.hidden || isLoading || !sourcesConfig.sources?.length) return;
        const updates = await Promise.allSettled(sourcesConfig.sources.map(async source => {
            const files = await fetchSourcePage(source.id, 0, PAGE_SIZE);
            files.forEach(file => file.sourceId = source.id);
            return files;
        }));
        const fresh = updates.filter(result => result.status === 'fulfilled').flatMap(result => result.value);
        const before = mediaFiles.length;
        scheduleGridUpdate(fresh);
        if (mediaFiles.length > before) renderHeroBanner();
    }, 20000);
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
    elements.qrStatus.textContent = 'Creating a secure QR code...';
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
            if (result.qr_svg) {
                elements.qrCode.innerHTML = result.qr_svg;
                elements.qrStatus.textContent = 'Waiting for you to scan and approve...';
            }
            qrLoginTimer = setTimeout(poll, 2000);
        } catch (error) {
            setLoading(false);
            showError(error || 'Connection error');
            elements.qrStatus.textContent = 'Could not connect. Try again or use your phone number.';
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
    try {
        await invoke('logout');
        mediaFiles = [];
        lastMessageId = 0;
        hasMoreFiles = true;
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
        showError(error || 'Logout failed');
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

    // Load media files from ALL sources combined
    await loadAllMedia();

    // Reveal the real UI and hide skeleton
    if (appSkeleton) {
        appSkeleton.style.opacity = '0';
        appSkeleton.style.transition = 'opacity 0.3s ease';
        setTimeout(() => { appSkeleton.style.display = 'none'; appSkeleton.style.opacity = ''; }, 320);
    }
    elements.mainScreen.style.display = 'flex';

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

async function openPlayerScreen(messageId, fileName, sourceIdOverride = null) {
    currentMessageId = messageId;
    currentFileName = fileName;

    const mediaFile = mediaFiles.find(file => file.message_id === messageId);
    const sourceId = sourceIdOverride && sourceIdOverride !== 'me'
        ? sourceIdOverride
        : (activeSourceId && activeSourceId !== 'me'
            ? activeSourceId
            : (mediaFile?.sourceId && mediaFile.sourceId !== 'me' ? mediaFile.sourceId : null));
    currentStreamUrl = buildStreamUrl(messageId, sourceId);
    currentPlayerFile = { messageId, fileName, sourceId, streamUrl: currentStreamUrl };

    try {
        await invoke('vlc_ensure_installed');
        await invoke('open_in_player', { player: 'vlc', url: currentStreamUrl });
    } catch (error) {
        console.error('[Player] Could not launch VLC:', error);
        alert(`VLC could not be opened.\n\n${error}`);
    }
    return;

    // Debug: Log what we're working with
    console.log('[Player] Opening file:', {
        messageId,
        fileName,
        sourceIdOverride,
        activeSourceId,
        mediaFilesCount: mediaFiles.length
    });

    // Add source param if we know the source
    // Priority: sourceIdOverride > activeSourceId > file.sourceId
    let finalSourceId = null;
    let file = null;

    if (sourceIdOverride && sourceIdOverride !== 'me') {
        finalSourceId = sourceIdOverride;
        console.log('[Player] Using sourceIdOverride:', sourceIdOverride);
    } else if (activeSourceId && activeSourceId !== 'me') {
        finalSourceId = activeSourceId;
        console.log('[Player] Using activeSourceId:', activeSourceId);
    } else {
        // Try to find file to get sourceId
        file = mediaFiles.find(f => f.message_id === messageId);
        console.log('[Player] Found file in mediaFiles:', file);

        if (file && file.sourceId && file.sourceId !== 'me') {
            finalSourceId = file.sourceId;
            console.log('[Player] Using file.sourceId:', file.sourceId);
        } else if (file) {
            console.log('[Player] File found but no sourceId or sourceId is "me"');
        } else {
            console.warn('[Player] File not found in mediaFiles array! Message ID:', messageId);
        }
    }

    file = file || mediaFiles.find(f => f.message_id === messageId) || { message_id: messageId, file_name: fileName };
    const offlineKey = `${finalSourceId || 'me'}:${messageId}`;
    const offlineItem = offlineFiles.get(offlineKey);
    const streamUrl = offlineItem?.local_path || buildStreamUrl(messageId, finalSourceId);
    currentStreamUrl = streamUrl;
    currentPlayerFile = { messageId, fileName, sourceId: finalSourceId, streamUrl, file, isOffline: Boolean(offlineItem) };

    console.log('[Player] Final stream URL:', streamUrl);

    const decision = offlineItem
        ? { inApp: false, reason: 'Playing the downloaded copy with the local media engine.' }
        : getPlaybackDecision(fileName, file?.mime_type);
    if (decision.inApp) {
        await playInApp(currentPlayerFile);
    } else {
        await openCurrentInExternalPlayer(decision.reason);
    }
}

function getPlaybackDecision(fileName, mimeType = '') {
    const lowerName = (fileName || '').toLowerCase();
    const extension = lowerName.split('.').pop() || '';
    const video = elements.videoPlayer;
    if (!video) {
        return { inApp: false, reason: 'In-app player is unavailable.' };
    }

    // Try in-app player for all common formats.
    // WebView2 (Windows/Chromium) supports many codecs including HEVC (with HEVC extension).
    // Multi-audio is handled by our custom audio track picker.
    // MKV can often play natively in WebView2.
    const unsupportedExtensions = new Set(['avi', 'wmv', 'flv', 'rmvb', 'rm', 'vob']);

    if (unsupportedExtensions.has(extension)) {
        return { inApp: false, reason: 'This format cannot be played in-app. Please use VLC.' };
    }

    // For MP4, M4V, MOV, WebM, MKV, TS — try in-app with fallback
    return { inApp: true, reason: 'Attempt in-app playback.' };
}

function getPlayableMimeCandidates(extension, mimeType = '') {
    const candidates = [];
    if (mimeType) candidates.push(mimeType);

    switch (extension) {
        case 'mp4':
        case 'm4v':
            candidates.push('video/mp4; codecs="avc1.42E01E, mp4a.40.2"', 'video/mp4');
            break;
        case 'mov':
            candidates.push('video/quicktime', 'video/mp4');
            break;
        case 'webm':
            candidates.push('video/webm; codecs="vp9, opus"', 'video/webm');
            break;
        case 'mp3':
            candidates.push('audio/mpeg');
            break;
        case 'm4a':
        case 'aac':
            candidates.push('audio/mp4');
            break;
        case 'ogg':
        case 'oga':
            candidates.push('audio/ogg');
            break;
    }

    return [...new Set(candidates.filter(Boolean))];
}

async function playInApp(playerFile) {
    const video = elements.videoPlayer;
    if (!video) {
        await openCurrentInExternalPlayer('In-app player is unavailable.');
        return;
    }

    // Show player screen
    if (elements.mainScreen) elements.mainScreen.style.display = 'none';
    if (elements.authScreen) elements.authScreen.style.display = 'none';
    if (elements.playerScreen) elements.playerScreen.style.display = 'flex';
    if (elements.playerTitle) elements.playerTitle.textContent = playerFile.fileName;
    if (elements.playerError) elements.playerError.style.display = 'none';
    if (elements.playerLoading) elements.playerLoading.classList.add('is-visible');

    // Reset player UI
    updatePlayPauseIcon(false);
    playerState.isPlaying = false;
    playerState.currentTime = 0;
    playerState.duration = 0;
    playerState.buffered = 0;
    playerState.volume = parseFloat(localStorage.getItem('mirai_volume') || '1');
    playerState.muted = localStorage.getItem('mirai_muted') === 'true';
    playerState.playbackRate = 1;
    updatePlayerUI();

    stopProgressTracking();
    video.pause();
    video.removeAttribute('src');
    video.load();

    // Cleanup old HLS instance if any
    if (playerState.hls) {
        playerState.hls.destroy();
        playerState.hls = null;
    }

    // Remove old cues/subtitle tracks
    clearAllTracks(video);
    playerState.loadAbort?.abort();
    playerState.loadAbort = new AbortController();
    const loadSignal = playerState.loadAbort.signal;

    if (await startEmbeddedVlc(playerFile)) {
        return;
    }

    // Apply saved volume
    video.volume = playerState.volume;
    video.muted = playerState.muted;
    updateVolumeIcon();

    // Set playback rate
    video.playbackRate = playerState.playbackRate;

    startProgressTracking();

    const savedPosition = getSavedPosition(playerFile.messageId);
    const onLoadedMetadata = () => {
        if (savedPosition > 5 && savedPosition < video.duration - 5) {
            video.currentTime = savedPosition;
        }
        setupInAppAudioTracks(video);
        setupSubtitleMenu();
    };
    const onCanPlay = () => {
        elements.playerLoading?.classList.remove('is-visible');
        video.play().catch(error => {
            console.warn('[Player] Autoplay failed:', error);
        });
    };
    const onError = () => {
        elements.playerLoading?.classList.remove('is-visible');
        const detail = video.error?.message ? ` (${video.error.message})` : '';
        showPlayerFallback(`This file could not be decoded by the built-in player${detail}. Try again or open it in VLC.`);
    };

    video.addEventListener('loadedmetadata', onLoadedMetadata, { once: true, signal: loadSignal });
    video.addEventListener('canplay', onCanPlay, { once: true, signal: loadSignal });
    video.addEventListener('error', onError, { once: true, signal: loadSignal });
    const isHls = /\.m3u8(?:$|[?#])/i.test(playerFile.streamUrl)
        || /\.m3u8$/i.test(playerFile.fileName || '');
    if (isHls && window.Hls?.isSupported()) {
        const hls = new Hls({
            enableWorker: true,
            startLevel: -1,
            capLevelToPlayerSize: true,
            maxBufferLength: 60,
            backBufferLength: 30,
        });
        playerState.hls = hls;
        hls.attachMedia(video);
        hls.on(Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(playerFile.streamUrl));
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
            setupHlsAudioTracks(hls);
            video.play().catch(() => {});
        });
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => setupHlsAudioTracks(hls));
        hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!data.fatal) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                hls.startLoad();
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                hls.recoverMediaError();
            } else {
                hls.destroy();
                playerState.hls = null;
                onError();
            }
        });
    } else {
        video.src = playerFile.streamUrl;
        video.load();
    }
}

function getVlcSurfaceRect() {
    const scale = window.devicePixelRatio || 1;
    const topBar = document.querySelector('.player-top-bar');
    const bottomBar = document.querySelector('.player-bottom-bar');
    const top = Math.ceil(topBar?.getBoundingClientRect().bottom || 72);
    const bottomTop = Math.floor(bottomBar?.getBoundingClientRect().top || (window.innerHeight - 112));
    return [
        0,
        Math.round(top * scale),
        Math.round(window.innerWidth * scale),
        Math.max(1, Math.round((bottomTop - top) * scale)),
    ];
}

async function startEmbeddedVlc(playerFile) {
    try {
        elements.playerLoading?.classList.add('is-visible');
        const loadingText = elements.playerLoading?.querySelector('.player-loading__text');
        if (loadingText) loadingText.textContent = 'Preparing VLC media engine...';
        await invoke('vlc_ensure_installed');
        if (loadingText) loadingText.textContent = 'Loading...';
        await invoke('vlc_start', { url: playerFile.streamUrl, rect: getVlcSurfaceRect() });
        playerState.engine = 'vlc';
        elements.playerScreen?.classList.add('player-screen--vlc');
        elements.videoPlayer.style.visibility = 'hidden';
        await invoke('vlc_volume', { volume: Math.round(playerState.volume * 100) });
        await invoke('vlc_mute', { muted: playerState.muted });

        const savedPosition = getSavedPosition(playerFile.messageId);
        if (savedPosition > 5) {
            await invoke('vlc_seek', { milliseconds: Math.round(savedPosition * 1000) });
        }

        clearInterval(playerState.vlcPoll);
        playerState.vlcPoll = setInterval(pollVlcStatus, 350);
        window.addEventListener('resize', resizeEmbeddedVlc);
        await pollVlcStatus();
        return true;
    } catch (error) {
        console.warn('[Player] Embedded VLC unavailable, using WebView player:', error);
        const loadingText = elements.playerLoading?.querySelector('.player-loading__text');
        if (loadingText) loadingText.textContent = 'Loading...';
        await invoke('vlc_stop').catch(() => {});
        playerState.engine = 'web';
        elements.playerScreen?.classList.remove('player-screen--vlc');
        elements.videoPlayer.style.visibility = '';
        return false;
    }
}

async function pollVlcStatus() {
    if (playerState.engine !== 'vlc') return;
    try {
        const status = await invoke('vlc_status');
        playerState.isPlaying = status.playing;
        playerState.currentTime = status.time / 1000;
        playerState.duration = status.duration / 1000;
        playerState.volume = status.volume / 100;
        playerState.buffered = playerState.currentTime;
        updatePlayPauseIcon(status.playing);
        updateProgressBar();
        updateBufferedBar();
        updateTimeDisplay();
        updateVlcAudioTracks(status.audioTracks, status.audioTrack);
        elements.playerLoading?.classList.toggle('is-visible', status.duration <= 0);
    } catch (error) {
        console.warn('[Player] VLC status failed:', error);
    }
}

function updateVlcAudioTracks(tracks, activeId) {
    const signature = JSON.stringify(tracks);
    if (signature === playerState.vlcTrackSignature && activeId === playerState.vlcAudioTrack) return;
    playerState.vlcTrackSignature = signature;
    playerState.vlcAudioTrack = activeId;
    const list = document.getElementById('audio-track-list');
    if (!list || !elements.audioTrackSelector) return;
    list.innerHTML = '';
    tracks.forEach((track, index) => {
        const button = document.createElement('button');
        button.className = 'player-menu__item' + (track.id === activeId ? ' active' : '');
        button.textContent = track.name || `Track ${index + 1}`;
        button.onclick = async () => {
            await invoke('vlc_audio_track', { id: track.id });
            playerState.vlcTrackSignature = '';
            closeAllMenus();
        };
        list.appendChild(button);
    });
    elements.audioTrackSelector.style.display = tracks.length > 1 ? 'block' : 'none';
}

function resizeEmbeddedVlc() {
    if (playerState.engine === 'vlc') {
        invoke('vlc_resize', { rect: getVlcSurfaceRect() }).catch(() => {});
    }
}

function setupHlsAudioTracks(hls) {
    const audioTracks = hls.audioTracks;
    const trackList = document.getElementById('audio-track-list');
    const selector = elements.audioTrackSelector;

    if (!audioTracks || audioTracks.length <= 1 || !trackList || !selector) {
        if (selector) selector.style.display = 'none';
        return;
    }

    trackList.innerHTML = '';
    audioTracks.forEach((track, i) => {
        const btn = document.createElement('button');
        btn.className = 'player-menu__item' + (i === hls.audioTrack || (hls.audioTrack < 0 && track.default) ? ' active' : '');
        btn.textContent = track.name || track.lang || `Track ${i + 1}`;
        btn.onclick = () => {
            hls.audioTrack = i;
            trackList.querySelectorAll('.player-menu__item').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            closeAllMenus();
        };
        trackList.appendChild(btn);
    });

    selector.style.display = 'block';
}

function setupInAppAudioTracks(video) {
    const tracks = video?.audioTracks;
    const trackList = document.getElementById('audio-track-list');
    const selector = elements.audioTrackSelector;

    if (!tracks || !trackList || !selector || tracks.length <= 1) {
        if (selector) selector.style.display = 'none';
        return;
    }

    // WebView2/Chromium exposes multiple audioTracks for MKV files but does
    // not actually switch decoded audio when `enabled` is toggled, so a
    // per-track picker here would look functional without working. Point
    // people at VLC instead, which has its own demuxer and really does it.
    trackList.innerHTML = '';
    const notice = document.createElement('div');
    notice.className = 'player-menu__item player-menu__item--notice';
    notice.textContent = `This file has ${tracks.length} audio tracks. In-app switching isn't supported yet — open in VLC for full track support.`;
    trackList.appendChild(notice);

    const vlcBtn = document.createElement('button');
    vlcBtn.className = 'player-menu__item';
    vlcBtn.textContent = 'Open in VLC';
    vlcBtn.onclick = () => openCurrentInExternalPlayer('Multiple audio tracks require VLC.');
    trackList.appendChild(vlcBtn);

    selector.style.display = 'block';
}

function clearAllTracks(video) {
    // Remove subtitle tracks
    const existingCues = video.querySelectorAll('track');
    existingCues.forEach(t => t.remove());
    // Clear HLS subtitle tracks from menu
    const subtitleList = document.getElementById('subtitle-track-list');
    if (subtitleList) subtitleList.innerHTML = '';
}

function showPlayerFallback(message) {
    if (elements.playerErrorMessage) elements.playerErrorMessage.textContent = message;
    if (elements.playerError) elements.playerError.style.display = 'flex';
}

async function openCurrentInExternalPlayer(reason = '') {
    if (!currentStreamUrl) return;

    try {
        console.log('[Player] Opening in VLC:', currentFileName, reason);
        await invoke('open_in_player', { player: 'vlc', url: currentStreamUrl });
        console.log('[Player] VLC launched successfully');
    } catch (e) {
        console.error('[Player] Failed to open VLC:', e);
        alert('VLC Media Player is not installed.\n\nPlease install VLC from: https://www.videolan.org/vlc/\n\nVLC is required for video playback with full codec support (HEVC, MKV, multi-audio, etc.)');
    }
}

function closePlayerScreen() {
    const video = elements.videoPlayer;
    stopProgressTracking();
    clearInterval(playerState.vlcPoll);
    playerState.vlcPoll = null;
    window.removeEventListener('resize', resizeEmbeddedVlc);
    if (playerState.engine === 'vlc') invoke('vlc_stop').catch(() => {});
    playerState.engine = 'web';
    elements.playerScreen?.classList.remove('player-screen--vlc');

    // Cleanup HLS instance
    if (playerState.hls) {
        playerState.hls.destroy();
        playerState.hls = null;
    }

    if (video) {
        playerState.loadAbort?.abort();
        playerState.loadAbort = null;
        video.pause();
        video.style.visibility = '';
        video.removeAttribute('src');
        video.load();
    }
    if (elements.playerScreen) elements.playerScreen.style.display = 'none';
    if (elements.mainScreen) elements.mainScreen.style.display = 'flex';
    if (elements.playerLoading) elements.playerLoading.classList.remove('is-visible');
    if (elements.playerError) elements.playerError.style.display = 'none';
    if (elements.audioTrackSelector) elements.audioTrackSelector.style.display = 'none';

    // Exit fullscreen if active
    if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
    }
}

// ===========================================
// IN-APP VIDEO PLAYER CONTROLLER
// ===========================================

const playerState = {
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    buffered: 0,
    volume: 1,
    muted: false,
    playbackRate: 1,
    hls: null,
    controlsTimeout: null,
    controlsVisible: true,
    isSeeking: false,
    isFullscreen: false,
    subtitleMenuOpen: false,
    audioMenuOpen: false,
    speedMenuOpen: false,
    externalSubtitles: [],
    controlsInitialized: false,
    loadAbort: null,
    engine: 'web',
    vlcPoll: null,
    vlcTrackSignature: '',
    vlcAudioTrack: -1,
};

function startPlayerControls() {
    const video = elements.videoPlayer;
    if (!video || playerState.controlsInitialized) return;
    playerState.controlsInitialized = true;

    // Video events
    video.addEventListener('play', onPlayerPlay);
    video.addEventListener('pause', onPlayerPause);
    video.addEventListener('timeupdate', onPlayerTimeUpdate);
    video.addEventListener('loadedmetadata', onPlayerMetadataLoaded);
    video.addEventListener('durationchange', onPlayerDurationChange);
    video.addEventListener('progress', onPlayerProgress);
    video.addEventListener('volumechange', onPlayerVolumeChange);
    video.addEventListener('waiting', onPlayerWaiting);
    video.addEventListener('playing', onPlayerPlaying);
    video.addEventListener('ended', onPlayerEnded);

    // Click on video to toggle play/pause
    video.addEventListener('click', togglePlayPause);
    video.addEventListener('dblclick', toggleFullscreen);

    // Controls visibility
    const playerScreen = elements.playerScreen;
    if (playerScreen) {
        playerScreen.addEventListener('mousemove', showControls);
        playerScreen.addEventListener('mouseleave', scheduleHideControls);
        playerScreen.addEventListener('touchstart', showControls, { passive: true });
    }

    // Control buttons
    document.getElementById('player-play-btn')?.addEventListener('click', togglePlayPause);
    document.getElementById('player-back-btn')?.addEventListener('click', closePlayerScreen);
    document.getElementById('player-skip-back')?.addEventListener('click', () => skip(-10));
    document.getElementById('player-skip-forward')?.addEventListener('click', () => skip(10));
    document.getElementById('player-volume-btn')?.addEventListener('click', toggleMute);
    document.getElementById('player-volume-slider')?.addEventListener('input', onVolumeChange);
    document.getElementById('player-fullscreen-btn')?.addEventListener('click', toggleFullscreen);
    document.getElementById('player-pip-btn')?.addEventListener('click', togglePiP);
    document.getElementById('player-external-btn')?.addEventListener('click', () => openCurrentInExternalPlayer('User requested external playback.'));
    document.getElementById('player-retry-btn')?.addEventListener('click', () => {
        if (currentPlayerFile) playInApp(currentPlayerFile);
    });
    document.getElementById('player-error-external-btn')?.addEventListener('click', () => openCurrentInExternalPlayer('In-app fallback selected.'));

    // Progress bar
    const progressContainer = document.getElementById('player-progress-container');
    if (progressContainer) {
        progressContainer.addEventListener('click', onProgressClick);
        progressContainer.addEventListener('mousemove', onProgressHover);
        progressContainer.addEventListener('mouseleave', onProgressLeave);
        progressContainer.addEventListener('mousedown', onProgressMouseDown);
    }

    // Volume slider
    const volumeSlider = document.getElementById('player-volume-slider');
    if (volumeSlider) {
        volumeSlider.value = playerState.volume;
    }

    // Menu toggles
    document.getElementById('audio-track-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleMenu('audio');
    });
    document.getElementById('subtitle-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleMenu('subtitle');
    });
    document.getElementById('speed-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleMenu('speed');
    });

    // Speed menu items
    document.querySelectorAll('#speed-track-list .player-menu__item').forEach(btn => {
        btn.addEventListener('click', () => {
            const speed = parseFloat(btn.dataset.speed);
            setPlaybackRate(speed);
            closeAllMenus();
        });
    });

    // Close menus on outside click
    document.addEventListener('click', onDocumentClick);

    // Keyboard shortcuts
    document.addEventListener('keydown', onPlayerKeydown);

    // Fullscreen change
    document.addEventListener('fullscreenchange', onFullscreenChange);

    // Center play button
    document.getElementById('player-center-play')?.addEventListener('click', togglePlayPause);
}

function stopPlayerControls() {
    const video = elements.videoPlayer;
    if (video) {
        video.removeEventListener('play', onPlayerPlay);
        video.removeEventListener('pause', onPlayerPause);
        video.removeEventListener('timeupdate', onPlayerTimeUpdate);
        video.removeEventListener('loadedmetadata', onPlayerMetadataLoaded);
        video.removeEventListener('durationchange', onPlayerDurationChange);
        video.removeEventListener('progress', onPlayerProgress);
        video.removeEventListener('volumechange', onPlayerVolumeChange);
        video.removeEventListener('waiting', onPlayerWaiting);
        video.removeEventListener('playing', onPlayerPlaying);
        video.removeEventListener('ended', onPlayerEnded);
        video.removeEventListener('click', togglePlayPause);
        video.removeEventListener('dblclick', toggleFullscreen);
    }

    const playerScreen = elements.playerScreen;
    if (playerScreen) {
        playerScreen.removeEventListener('mousemove', showControls);
        playerScreen.removeEventListener('mouseleave', scheduleHideControls);
        playerScreen.removeEventListener('touchstart', showControls);
    }

    clearTimeout(playerState.controlsTimeout);
    document.removeEventListener('click', onDocumentClick);
    document.removeEventListener('keydown', onPlayerKeydown);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
}

// ---- Playback Controls ----

function togglePlayPause() {
    if (playerState.engine === 'vlc') {
        invoke(playerState.isPlaying ? 'vlc_pause' : 'vlc_play').catch(console.error);
        return;
    }
    const video = elements.videoPlayer;
    if (!video) return;
    if (video.paused || video.ended) {
        video.play().catch(() => {});
    } else {
        video.pause();
    }
}

function onPlayerPlay() {
    playerState.isPlaying = true;
    updatePlayPauseIcon(true);
    showControls();
    scheduleHideControls();
}

function onPlayerPause() {
    playerState.isPlaying = false;
    updatePlayPauseIcon(false);
    showControls();
}

function onPlayerEnded() {
    playerState.isPlaying = false;
    updatePlayPauseIcon(false);
    showControls();
}

function updatePlayPauseIcon(playing) {
    const playBtn = document.getElementById('player-play-btn');
    const centerPlay = document.getElementById('player-center-play');
    if (playBtn) {
        playBtn.querySelector('.icon-play').style.display = playing ? 'none' : 'block';
        playBtn.querySelector('.icon-pause').style.display = playing ? 'block' : 'none';
    }
    if (centerPlay) {
        centerPlay.classList.toggle('visible', !playing);
    }
}

function skip(seconds) {
    if (playerState.engine === 'vlc') {
        const target = Math.max(0, Math.min(playerState.duration, playerState.currentTime + seconds));
        invoke('vlc_seek', { milliseconds: Math.round(target * 1000) }).catch(console.error);
        showSkipIndicator(seconds > 0 ? `+${seconds}s` : `${seconds}s`);
        return;
    }
    const video = elements.videoPlayer;
    if (!video || !isFinite(video.duration)) return;
    video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + seconds));
    showSkipIndicator(seconds > 0 ? `+${seconds}s` : `${seconds}s`);
}

function showSkipIndicator(text) {
    let indicator = document.getElementById('player-skip-indicator');
    if (!indicator) {
        indicator = document.createElement('div');
        indicator.id = 'player-skip-indicator';
        indicator.className = 'player-skip-indicator';
        elements.playerScreen?.appendChild(indicator);
    }
    indicator.textContent = text;
    indicator.classList.add('visible');
    setTimeout(() => indicator.classList.remove('visible'), 600);
}

function setPlaybackRate(rate) {
    const video = elements.videoPlayer;
    if (!video) return;
    playerState.playbackRate = rate;
    if (playerState.engine === 'vlc') {
        invoke('vlc_rate', { rate }).catch(console.error);
    } else {
        video.playbackRate = rate;
    }

    // Update speed menu active state
    document.querySelectorAll('#speed-track-list .player-menu__item').forEach(btn => {
        btn.classList.toggle('active', parseFloat(btn.dataset.speed) === rate);
    });
}

// ---- Volume ----

function toggleMute() {
    const video = elements.videoPlayer;
    if (!video) return;
    if (playerState.engine === 'vlc') {
        playerState.muted = !playerState.muted;
        invoke('vlc_mute', { muted: playerState.muted }).catch(console.error);
        updateVolumeIcon();
        updateVolumeSlider();
        return;
    }
    video.muted = !video.muted;
    if (video.muted) {
        playerState.muted = true;
    } else {
        playerState.muted = false;
        if (video.volume === 0) {
            video.volume = 0.5;
            playerState.volume = 0.5;
        }
    }
    updateVolumeIcon();
    updateVolumeSlider();
}

function onVolumeChange(e) {
    const video = elements.videoPlayer;
    if (!video) return;
    const vol = parseFloat(e.target.value);
    if (playerState.engine === 'vlc') {
        playerState.volume = vol;
        playerState.muted = vol === 0;
        invoke('vlc_volume', { volume: Math.round(vol * 100) }).catch(console.error);
        invoke('vlc_mute', { muted: playerState.muted }).catch(console.error);
        updateVolumeIcon();
        localStorage.setItem('mirai_volume', vol.toString());
        localStorage.setItem('mirai_muted', playerState.muted.toString());
        return;
    }
    video.volume = vol;
    playerState.volume = vol;
    video.muted = vol === 0;
    playerState.muted = vol === 0;
    updateVolumeIcon();
    localStorage.setItem('mirai_volume', vol.toString());
    localStorage.setItem('mirai_muted', video.muted.toString());
}

function onPlayerVolumeChange() {
    const video = elements.videoPlayer;
    if (!video) return;
    playerState.volume = video.volume;
    playerState.muted = video.muted;
    updateVolumeIcon();
    updateVolumeSlider();
    localStorage.setItem('mirai_volume', video.volume.toString());
    localStorage.setItem('mirai_muted', video.muted.toString());
}

function updateVolumeIcon() {
    const btn = document.getElementById('player-volume-btn');
    if (!btn) return;
    const high = btn.querySelector('.icon-volume-high');
    const low = btn.querySelector('.icon-volume-low');
    const mute = btn.querySelector('.icon-volume-mute');
    if (high) high.style.display = 'none';
    if (low) low.style.display = 'none';
    if (mute) mute.style.display = 'none';

    const video = elements.videoPlayer;
    const muted = playerState.engine === 'vlc' ? playerState.muted : (!video || video.muted);
    const volume = playerState.engine === 'vlc' ? playerState.volume : (video?.volume || 0);
    if (muted || volume === 0) {
        if (mute) mute.style.display = 'block';
    } else if (volume < 0.5) {
        if (low) low.style.display = 'block';
    } else {
        if (high) high.style.display = 'block';
    }
}

function updateVolumeSlider() {
    const slider = document.getElementById('player-volume-slider');
    const video = elements.videoPlayer;
    if (slider && video) {
        slider.value = playerState.engine === 'vlc'
            ? (playerState.muted ? 0 : playerState.volume)
            : (video.muted ? 0 : video.volume);
    }
}

// ---- Progress Bar ----

function onPlayerTimeUpdate() {
    const video = elements.videoPlayer;
    if (!video || playerState.isSeeking) return;

    playerState.currentTime = video.currentTime;
    playerState.duration = video.duration || 0;
    updateProgressBar();
    updateTimeDisplay();
}

function onPlayerMetadataLoaded() {
    const video = elements.videoPlayer;
    if (video) {
        playerState.duration = video.duration;
        updateTimeDisplay();
    }
}

function onPlayerDurationChange() {
    const video = elements.videoPlayer;
    if (video && isFinite(video.duration)) {
        playerState.duration = video.duration;
        updateTimeDisplay();
    }
}

function onPlayerProgress() {
    const video = elements.videoPlayer;
    if (!video || !video.buffered.length) return;
    playerState.buffered = video.buffered.end(video.buffered.length - 1);
    updateBufferedBar();
}

function onPlayerWaiting() {
    if (elements.playerLoading) elements.playerLoading.classList.add('is-visible');
}

function onPlayerPlaying() {
    if (elements.playerLoading) elements.playerLoading.classList.remove('is-visible');
}

function updateProgressBar() {
    const played = document.getElementById('player-progress-played');
    if (played && playerState.duration > 0) {
        const pct = (playerState.currentTime / playerState.duration) * 100;
        played.style.width = pct + '%';
    }
}

function updateBufferedBar() {
    const buffered = document.getElementById('player-progress-buffered');
    if (buffered && playerState.duration > 0) {
        const pct = (playerState.buffered / playerState.duration) * 100;
        buffered.style.width = pct + '%';
    }
}

function updateTimeDisplay() {
    const curr = document.getElementById('player-current-time');
    const dur = document.getElementById('player-duration');
    if (curr) curr.textContent = formatPlayerTime(playerState.currentTime);
    if (dur) dur.textContent = formatPlayerTime(playerState.duration);
}

function formatPlayerTime(seconds) {
    if (!isFinite(seconds) || isNaN(seconds)) return '0:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    return `${m}:${s.toString().padStart(2, '0')}`;
}

function onProgressClick(e) {
    const bar = document.getElementById('player-progress-bar');
    const video = elements.videoPlayer;
    const duration = playerState.engine === 'vlc' ? playerState.duration : video?.duration;
    if (!bar || !isFinite(duration)) return;

    const rect = bar.getBoundingClientRect();
    const pos = (e.clientX - rect.left) / rect.width;
    if (playerState.engine === 'vlc') {
        invoke('vlc_seek', { milliseconds: Math.round(pos * duration * 1000) }).catch(console.error);
    } else {
        video.currentTime = pos * duration;
    }
}

function onProgressHover(e) {
    const bar = document.getElementById('player-progress-bar');
    const tooltip = document.getElementById('player-progress-tooltip');
    const video = elements.videoPlayer;
    const duration = playerState.engine === 'vlc' ? playerState.duration : video?.duration;
    if (!bar || !tooltip || !isFinite(duration)) return;

    const rect = bar.getBoundingClientRect();
    const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    tooltip.textContent = formatPlayerTime(pos * duration);
    tooltip.style.left = (pos * 100) + '%';
}

function onProgressLeave() {
    // tooltip hides via CSS hover
}

function onProgressMouseDown(e) {
    const bar = document.getElementById('player-progress-bar');
    const video = elements.videoPlayer;
    const duration = playerState.engine === 'vlc' ? playerState.duration : video?.duration;
    if (!bar || !isFinite(duration)) return;

    playerState.isSeeking = true;

    const seek = (evt) => {
        const rect = bar.getBoundingClientRect();
        const pos = Math.max(0, Math.min(1, (evt.clientX - rect.left) / rect.width));
        const played = document.getElementById('player-progress-played');
        if (played) played.style.width = (pos * 100) + '%';
        updateTimeDisplayAt(pos * duration);
    };

    const release = () => {
        playerState.isSeeking = false;
        document.removeEventListener('mousemove', seek);
        document.removeEventListener('mouseup', release);

        // Set final time
        const rect = bar.getBoundingClientRect();
        // Read current position from played bar width
        const played = document.getElementById('player-progress-played');
        if (played) {
            const pct = parseFloat(played.style.width) / 100;
            if (playerState.engine === 'vlc') {
                invoke('vlc_seek', { milliseconds: Math.round(pct * duration * 1000) }).catch(console.error);
            } else {
                video.currentTime = pct * duration;
            }
        }
    };

    seek(e);
    document.addEventListener('mousemove', seek);
    document.addEventListener('mouseup', release);
}

function updateTimeDisplayAt(seconds) {
    const curr = document.getElementById('player-current-time');
    if (curr) curr.textContent = formatPlayerTime(seconds);
}

// ---- Controls Visibility ----

function showControls() {
    const overlay = document.getElementById('player-controls');
    if (overlay) overlay.classList.add('visible');
    const centerPlay = document.getElementById('player-center-play');
    if (centerPlay && !playerState.isPlaying) centerPlay.classList.add('visible');
    playerState.controlsVisible = true;
    document.body.style.cursor = 'default';
    scheduleHideControls();
}

function scheduleHideControls() {
    clearTimeout(playerState.controlsTimeout);
    if (playerState.engine === 'vlc') return;
    if (!playerState.isPlaying) return; // Keep visible when paused
    playerState.controlsTimeout = setTimeout(hideControls, 3000);
}

function hideControls() {
    const overlay = document.getElementById('player-controls');
    const centerPlay = document.getElementById('player-center-play');
    if (overlay) overlay.classList.remove('visible');
    if (centerPlay) centerPlay.classList.remove('visible');
    playerState.controlsVisible = false;
    document.body.style.cursor = 'none';
    closeAllMenus();
}

// ---- Fullscreen ----

function toggleFullscreen() {
    const container = elements.playerScreen;
    if (!container) return;
    if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
    } else {
        container.requestFullscreen().catch(() => {});
    }
}

function onFullscreenChange() {
    const btn = document.getElementById('player-fullscreen-btn');
    playerState.isFullscreen = !!document.fullscreenElement;
    if (btn) {
        btn.querySelector('.icon-enter-fs').style.display = playerState.isFullscreen ? 'none' : 'block';
        btn.querySelector('.icon-exit-fs').style.display = playerState.isFullscreen ? 'block' : 'none';
    }
    setTimeout(resizeEmbeddedVlc, 50);
}

// ---- PiP ----

function togglePiP() {
    const video = elements.videoPlayer;
    if (!video) return;
    if (document.pictureInPictureElement) {
        document.exitPictureInPicture().catch(() => {});
    } else if (video.requestPictureInPicture) {
        video.requestPictureInPicture().catch(() => {});
    }
}

// ---- Menus (Audio / Subtitles / Speed) ----

function toggleMenu(type) {
    const wasOpen = type === 'audio' ? playerState.audioMenuOpen :
                   type === 'subtitle' ? playerState.subtitleMenuOpen :
                   playerState.speedMenuOpen;
    closeAllMenus();
    if (!wasOpen) {
        const menuId = type === 'audio' ? 'audio-track-menu' :
                       type === 'subtitle' ? 'subtitle-menu' : 'speed-menu';
        document.getElementById(menuId)?.classList.add('open');
        if (type === 'audio') playerState.audioMenuOpen = true;
        else if (type === 'subtitle') playerState.subtitleMenuOpen = true;
        else playerState.speedMenuOpen = true;
    }
    showControls();
    requestAnimationFrame(resizeEmbeddedVlc);
}

function closeAllMenus() {
    document.querySelectorAll('.player-menu').forEach(m => m.classList.remove('open'));
    playerState.audioMenuOpen = false;
    playerState.subtitleMenuOpen = false;
    playerState.speedMenuOpen = false;
    requestAnimationFrame(resizeEmbeddedVlc);
}

function onDocumentClick(e) {
    if (!e.target.closest('.player-menu-container') && !e.target.closest('.player-menu')) {
        closeAllMenus();
    }
}

// ---- Subtitle Support ----

function setupSubtitleMenu() {
    const trackList = document.getElementById('subtitle-track-list');
    if (!trackList) return;

    // Build subtitle track list
    // "Off" is always first
    trackList.innerHTML = '<button class="player-menu__item active" data-subtitle="off">Off</button>';

    // Check for video textTracks (native)
    const video = elements.videoPlayer;
    if (video) {
        const textTracks = video.textTracks;
        for (let i = 0; i < textTracks.length; i++) {
            const track = textTracks[i];
            const label = track.label || track.language || `Subtitle ${i + 1}`;
            const btn = document.createElement('button');
            btn.className = 'player-menu__item';
            btn.dataset.subtitle = 'native-' + i;
            btn.textContent = label;
            btn.onclick = () => setNativeSubtitle(i);
            trackList.appendChild(btn);
        }
    }

    // Add "Load SRT file..." option
    const loadBtn = document.createElement('button');
    loadBtn.className = 'player-menu__item';
    loadBtn.dataset.subtitle = 'load';
    loadBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" style="margin-right:6px;flex-shrink:0"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> Load Subtitle File...';
    loadBtn.onclick = loadSubtitleFile;
    trackList.appendChild(loadBtn);
}

function setNativeSubtitle(index) {
    const video = elements.videoPlayer;
    if (!video) return;

    for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = i === index ? 'showing' : 'hidden';
    }

    // Update active state in menu
    document.querySelectorAll('#subtitle-track-list .player-menu__item').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.subtitle === 'native-' + index);
    });
}

function setSubtitlesOff() {
    const video = elements.videoPlayer;
    if (!video) return;

    for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = 'hidden';
    }

    // Hide SRT overlay if any
    const overlay = document.querySelector('.player-subtitle-overlay');
    if (overlay) overlay.style.display = 'none';

    document.querySelectorAll('#subtitle-track-list .player-menu__item').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.subtitle === 'off');
    });
}

function loadSubtitleFile() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.srt,.vtt,.ass,.ssa';
    input.onchange = async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const text = await file.text();
        const name = file.name;

        if (name.endsWith('.vtt')) {
            addVttTrack(text, name);
        } else if (name.endsWith('.srt')) {
            const vtt = srtToVtt(text);
            addVttTrack(vtt, name);
        }
    };
    input.click();
}

function srtToVtt(srt) {
    let vtt = 'WEBVTT\n\n';
    const blocks = srt.trim().split(/\n\n+/);
    for (const block of blocks) {
        const lines = block.split('\n');
        // Skip sequence number if present
        let startIdx = 0;
        if (lines[0] && !lines[0].includes('-->')) startIdx = 1;
        if (lines[startIdx] && lines[startIdx].includes('-->')) {
            const timeLine = lines[startIdx]
                .replace(/,(\d{3})/, '.$1'); // Replace comma with dot in timestamps
            const text = lines.slice(startIdx + 1).join('\n');
            vtt += timeLine + '\n' + text + '\n\n';
        }
    }
    return vtt;
}

function addVttTrack(vttContent, label) {
    const video = elements.videoPlayer;
    if (!video) return;

    const blob = new Blob([vttContent], { type: 'text/vtt' });
    const url = URL.createObjectURL(blob);

    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = label;
    track.srclang = 'en';
    track.src = url;
    track.default = true;
    video.appendChild(track);

    // Activate after loaded
    track.addEventListener('load', () => {
        // Update subtitle menu
        const trackList = document.getElementById('subtitle-track-list');
        if (trackList) {
            const count = video.textTracks.length;
            const btn = document.createElement('button');
            btn.className = 'player-menu__item active';
            btn.dataset.subtitle = 'native-' + (count - 1);
            btn.textContent = label;
            btn.onclick = () => setNativeSubtitle(count - 1);
            // Insert before the "Load" button
            const loadBtn = trackList.querySelector('[data-subtitle="load"]');
            trackList.insertBefore(btn, loadBtn);
        }
        setNativeSubtitle(count - 1);
    });

    closeAllMenus();
}

// ---- Keyboard Shortcuts ----

function onPlayerKeydown(e) {
    // Only handle when player screen is visible
    if (!elements.playerScreen || elements.playerScreen.style.display === 'none') return;

    // Ignore if typing in an input
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

    switch (e.key) {
        case ' ':
        case 'k':
            e.preventDefault();
            togglePlayPause();
            break;
        case 'ArrowLeft':
            e.preventDefault();
            skip(-10);
            break;
        case 'ArrowRight':
            e.preventDefault();
            skip(10);
            break;
        case 'ArrowUp':
            e.preventDefault();
            adjustVolume(0.05);
            break;
        case 'ArrowDown':
            e.preventDefault();
            adjustVolume(-0.05);
            break;
        case 'f':
        case 'F':
            e.preventDefault();
            toggleFullscreen();
            break;
        case 'm':
        case 'M':
            e.preventDefault();
            toggleMute();
            break;
        case 'p':
        case 'P':
            e.preventDefault();
            togglePiP();
            break;
        case 'Escape':
            if (document.fullscreenElement) {
                document.exitFullscreen();
            } else {
                // Don't close player on Escape, just hide controls
            }
            break;
        case 'j':
        case 'J':
            e.preventDefault();
            skip(-10);
            break;
        case 'l':
        case 'L':
            e.preventDefault();
            skip(10);
            break;
        case ',':
            e.preventDefault();
            skip(-5);
            break;
        case '.':
            e.preventDefault();
            skip(5);
            break;
        case '1': case '2': case '3': case '4': case '5':
        case '6': case '7': case '8': case '9':
            e.preventDefault();
            seekToPercent(parseInt(e.key) * 10);
            break;
        case '0':
            e.preventDefault();
            seekToPercent(0);
            break;
    }
}

function adjustVolume(delta) {
    const video = elements.videoPlayer;
    if (!video) return;
    if (playerState.engine === 'vlc') {
        playerState.volume = Math.max(0, Math.min(1, playerState.volume + delta));
        playerState.muted = false;
        invoke('vlc_volume', { volume: Math.round(playerState.volume * 100) }).catch(console.error);
        invoke('vlc_mute', { muted: false }).catch(console.error);
        updateVolumeIcon();
        updateVolumeSlider();
        return;
    }
    video.volume = Math.max(0, Math.min(1, video.volume + delta));
    video.muted = false;
    playerState.volume = video.volume;
    playerState.muted = false;
    updateVolumeIcon();
    updateVolumeSlider();
}

function seekToPercent(pct) {
    const video = elements.videoPlayer;
    if (playerState.engine === 'vlc') {
        if (isFinite(playerState.duration)) {
            invoke('vlc_seek', { milliseconds: Math.round((pct / 100) * playerState.duration * 1000) }).catch(console.error);
        }
        return;
    }
    if (!video || !isFinite(video.duration)) return;
    video.currentTime = (pct / 100) * video.duration;
}

// ---- Overall Player UI Update ----

function updatePlayerUI() {
    updateTimeDisplay();
    updateProgressBar();
    updateBufferedBar();
    updateVolumeIcon();
    updateVolumeSlider();
    updatePlayPauseIcon(playerState.isPlaying);
    setupSubtitleMenu();

    // Update speed menu active state
    document.querySelectorAll('#speed-track-list .player-menu__item').forEach(btn => {
        btn.classList.toggle('active', parseFloat(btn.dataset.speed) === playerState.playbackRate);
    });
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

    // Remove release group suffixes at end (order matters — do this before general pattern stripping)
    title = title.replace(/[-.\s]+(YIFY|YTS(?:\.MX|\.AG)?|RARBG|SPARKS|GECKOS|FGT|EVO|NTb|NTG|CMRG|FLEET|BLOW|SiGMA|AGLET|Pahe|PSA|QxR|USURY|Yamraaj|XDMovi|MoviesMod|DesireMovies|9xMovies|HDHub4u|FilmyZilla|Vegamovies|TamilRockers|Tamilmv|MoviesDA|1TamilMV|Bolly4u|Khatrimaza|WorldFree4u|Filmywap|Mp4moviez|Coolmoviez|Rdxhd|Movierulz|Jalshamoviez|Downloadhub|Skymovieshd|Cinemavilla|Moviesda|Isaimini|Tamilyogi|Gomovies|SSR|GalaxyRG|MkvCage|MkvHub|MkvKing|Tigole|YIFY|FraMeSToR|LAZYCUNTS|TOMMY|HANDJOB)[-.\s].*$/gi, '');

    const patterns = [
        /\(\s*\)/g,                                                           // Empty parentheses
        /\([^)]*$/g,                                                          // Unclosed parentheses at end
        /\[.*?\]/g,                                                            // [anything]
        /\{.*?\}/g,                                                            // {anything}
        /\b(S\d{1,2}E\d{1,2}(?:-?E?\d{1,2})?|Season\s?\d+|Episode\s?\d+)\b/gi,  // Series patterns
        /\b(2160|1080|720|480|4K|UHD|HDR10\+?|HDR|SDR|DV|Dolby\.?Vision)\b/gi,  // Quality
        /\b(BluRay|BRRip|BDRip|WEBRip|WEB-DL|WEBDL|HDTV|DVDRip|DVDScr|HDRip|HQ|AMZN|NF|DSNP|HMAX|ATVP|PCOK|HULU|STV)\b/gi,  // Source
        /\b(x\.?264|x\.?265|H\.?264|H\.?265|HEVC|AVC|XviD|DivX|AV1|VP9|10bit|8bit|Hi10P)\b/gi,  // Codec
        /\b(AAC|AC3|DTS(?:-HD|-MA|-X)?|FLAC|MP3|EAC3|TrueHD|Atmos|DD\+?5\.?1|DDP?\d\.?\d?|MA\.\d\.\d)\b/gi,  // Audio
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
            const showName = seriesInfo.showName.toLowerCase();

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
            detectQuality(file.file_name).forEach(q => show.qualities.add(q));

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
function detectQuality(filename) {
    const qualities = [];
    const lower = filename.toLowerCase();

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
function findNextEpisode(show, currentSeason, currentEpisode) {
    const season = show.seasons.get(currentSeason);
    if (!season) return null;

    // Try next episode in same season
    const nextInSeason = season.find(ep => ep.episode === currentEpisode + 1);
    if (nextInSeason) return nextInSeason;

    // Try first episode of next season
    const nextSeasonNum = currentSeason + 1;
    const nextSeason = show.seasons.get(nextSeasonNum);
    if (nextSeason && nextSeason.length > 0) {
        return nextSeason[0]; // First episode of next season
    }

    return null; // No next episode (series finished)
}

/**
 * IMPROVED DEDUPLICATION with series support
 */
function deduplicateMediaFiles(files) {
    const seen = new Map();
    const deduplicated = [];

    for (const file of files) {
        const seriesInfo = detectSeriesInfo(file.file_name);

        let key;
        if (seriesInfo.isSeries) {
            // For series: use show name + season + episode
            const showKey = seriesInfo.showName.toLowerCase().replace(/\s+/g, '');
            key = `series_${showKey}_s${seriesInfo.season}e${seriesInfo.episode}`;
        } else {
            // For movies: use title + year
            const { title, year } = extractMovieTitle(file.file_name);
            const titleKey = title.toLowerCase().replace(/\s+/g, '');
            key = `movie_${titleKey}_${year || 'unknown'}`;
        }

        // If duplicate found, keep the best quality version
        if (seen.has(key)) {
            const existing = seen.get(key);
            const shouldReplace = compareFileQuality(file, existing);

            if (shouldReplace) {
                // Replace existing with better version
                const index = deduplicated.indexOf(existing);
                deduplicated[index] = file;
                seen.set(key, file);
            }
            // Otherwise keep existing, skip this one
        } else {
            // New file, add it
            seen.set(key, file);
            deduplicated.push(file);
        }
    }

    console.log(`Deduplication: ${files.length} files -> ${deduplicated.length} unique files`);
    return deduplicated;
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
    const qualities1 = detectQuality(file1.file_name);
    const qualities2 = detectQuality(file2.file_name);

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
 * Search IMDb via Rust backend - with TTL cache
 * Returns a normalized movieData object with the same shape used throughout the UI.
 */
async function searchIMDb(title) {
    if (!title) return null;

    const cacheKey = `imdb_${title.toLowerCase()}`;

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

/**
 * Handle image load error - fallback to Telegram thumbnail
 * @param {HTMLImageElement} img - The image element that failed to load
 */
function handlePosterError(img) {
    const card = img.closest('.movie-card, .continue-card, .movie-poster-card');
    if (!card) return;

    const thumbUrl = card.dataset.thumbUrl;

    // Try Telegram thumbnail as fallback
    if (thumbUrl && img.src !== thumbUrl) {
        img.src = thumbUrl;
        return;
    }

    // If no fallback or fallback also failed, show placeholder
    card.classList.add('poster-error');
    img.style.display = 'none';
}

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
// MOVIE GRID RENDERING (OPTIMIZED)
// ===========================================

async function renderMovieGrid() {
    const renderGeneration = ++movieGridRenderGeneration;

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

    // Group by series vs movies
    const { movies, series } = groupMediaBySeries(sorted);
    console.log(`Rendering: ${series.size} series, ${movies.length} movies`);

    // 1. Render Latest Releases (Top 15 movies only) to Horizontal Row
    if (elements.latestReleasesRow) {
        renderSectionRowOptimized(movies.slice(0, 15), elements.latestReleasesRow);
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

        // Combine series + movies
        elements.movieGrid.innerHTML = seriesCards.join('') + movieCardsHTML.join('');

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
    if (!container || files.length === 0) return;

    // Render Skeletons first for immediate feedback
    container.innerHTML = files.map((file, index) => `
        <div class="movie-card movie-card--skeleton" data-row-index="${index}"></div>
    `).join('');

    // Batch fetch all movie info at once
    const movieInfoMap = await batchFetchMovieInfo(files, 5);

    // Update all cards with fetched data
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const movieData = movieInfoMap.get(file.file_name) || null;
        updateMovieCard(file, movieData, i, container, 'row');
    }
}

/**
 * Legacy render function for backwards compatibility
 */
async function renderSectionRow(files, container) {
    return renderSectionRowOptimized(files, container);
}

/**
 * Render search page grid with movies
 */
async function renderSearchGrid(files, sectionTitle = 'Trending') {
    const grid = elements.searchResults;
    const emptyState = elements.searchEmpty;
    const titleEl = elements.searchSectionTitle;

    if (!grid) return;

    // Update section title
    if (titleEl) {
        titleEl.textContent = sectionTitle;
    }

    // Handle empty results
    if (!files || files.length === 0) {
        grid.innerHTML = '';
        if (emptyState) emptyState.style.display = 'flex';
        return;
    }

    if (emptyState) emptyState.style.display = 'none';

    // Render skeleton cards first
    grid.innerHTML = files.map((file, index) => `
        <div class="movie-card movie-card--skeleton" data-search-index="${index}"></div>
    `).join('');

    // Populate movie cards with data
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const movieData = await searchMovieInfo(file.file_name);

        const card = grid.querySelector(`[data-search-index="${i}"]`);
        if (!card) continue;

        const posterUrl = getPosterUrl(movieData, file);
        const { title: extractedTitle } = extractMovieTitle(file.file_name);
        const title = movieData?.Title || extractedTitle;
        const year = movieData?.Year || '';
        const rating = movieData?.imdbRating || '';

        card.className = 'movie-card';
        card.dataset.messageId = file.message_id;
        card.dataset.fileName = file.file_name;
        // Store file info for fallback
        card.dataset.hasThumb = file?.has_thumb ? 'true' : 'false';
        card.dataset.thumbUrl = file?.has_thumb ? buildBackendUrl(`/thumb/${file.message_id}`) : '';

        card.innerHTML = `
            ${posterUrl
                ? `<img class="movie-card__poster" src="${posterUrl}" alt="${escapeHtml(title)}" loading="lazy" onerror="this.onerror=null; var t=this.parentElement.dataset.thumbUrl; if(t&&this.src!==t){this.src=t;}else{this.parentElement.classList.add('poster-error');}">`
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
                </div>
            </div>
            <div class="movie-card__play-overlay">
                <div class="movie-card__play-icon">
                    <svg viewBox="0 0 24 24" fill="currentColor" width="32" height="32">
                        <path d="M8 5v14l11-7z"/>
                    </svg>
                </div>
            </div>
        `;

        // Click handler
        card.onclick = () => {
            showDetailModal(file.message_id, file.file_name);
        };

        // Batch rendering to prevent freeze
        if (i % 8 === 0) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }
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
    // Store file info for fallback
    card.dataset.hasThumb = file?.has_thumb ? 'true' : 'false';
    card.dataset.thumbUrl = file?.has_thumb ? buildBackendUrl(`/thumb/${file.message_id}`) : '';

    card.innerHTML = `
        ${posterUrl
            ? `<img class="movie-card__poster" src="${posterUrl}" alt="${escapeHtml(title)}" loading="lazy" onerror="this.onerror=null; var t=this.parentElement.dataset.thumbUrl; if(t&&this.src!==t){this.src=t;}else{this.parentElement.classList.add('poster-error');}">`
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
        <button class="movie-card__download-btn" title="Download" data-download="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="7 10 12 15 17 10"/>
                <line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
        </button>
    `;

    // Make card clickable — download button stops propagation
    card.onclick = (e) => {
        if (e.target.closest('[data-download]')) {
            downloadFile(file.message_id, file.file_name, file.sourceId);
            return;
        }
        showDetailModal(file.message_id, file.file_name);
    };

    card.dataset.omdb = JSON.stringify(movieData || {});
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
    const qualities = Array.from(show.qualities).join(', ');

    return `
        <div class="series-card" data-show-name="${escapeHtml(show.nameKey)}">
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
            <div class="series-card__gradient"></div>
            <div class="series-card__info">
                <h3 class="series-card__title">${escapeHtml(show.name)}</h3>
                <div class="series-card__meta">
                    <span>${totalSeasons} Season${totalSeasons > 1 ? 's' : ''}</span>
                    <span>•</span>
                    <span>${totalEpisodes} Episode${totalEpisodes > 1 ? 's' : ''}</span>
                    ${qualities ? `<span>•</span><span>${qualities}</span>` : ''}
                </div>
            </div>
            <div class="series-card__play-overlay">
                <div class="series-card__play-icon">
                    <svg viewBox="0 0 24 24" fill="currentColor" width="32" height="32">
                        <path d="M8 5v14l11-7z"/>
                    </svg>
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
        <div class="series-detail-modal__content">
            <button class="series-detail-modal__close">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
            </button>
            
            <div class="series-detail-header">
                <h2>${escapeHtml(show.name)}</h2>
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

    // Close handlers
    modal.querySelector('.series-detail-modal__close').addEventListener('click', () => {
        modal.remove();
    });
    modal.querySelector('.series-detail-modal__backdrop').addEventListener('click', () => {
        modal.remove();
    });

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
            modal.remove();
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
function renderMovieCardHTML(file, movieData) {
    const posterUrl = getPosterUrl(movieData, file);
    const { title: extractedTitle } = extractMovieTitle(file.file_name);
    const title = movieData?.Title || extractedTitle;
    const year = movieData?.Year || '';
    const rating = movieData?.imdbRating || '';
    const thumbUrl = file?.has_thumb
        ? buildBackendUrl(`/thumb/${file.message_id}`, { source: file.sourceId && file.sourceId !== 'me' ? file.sourceId : null })
        : '';

    return `
        <div class="movie-card" 
             data-message-id="${file.message_id}" 
             data-file-name="${escapeHtml(file.file_name)}"
             data-thumb-url="${thumbUrl}"
             onclick="showDetailModal(${file.message_id}, '${escapeHtml(file.file_name).replace(/'/g, "\\'")}')">
            ${posterUrl ?
            `<img class="movie-card__poster" src="${posterUrl}" alt="${escapeHtml(title)}" loading="lazy" onerror="this.onerror=null; var t=this.parentElement.dataset.thumbUrl; if(t&&this.src!==t){this.src=t;}else{this.parentElement.classList.add('poster-error');}">` :
            `<div class="movie-card__placeholder">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                        <rect x="2" y="4" width="20" height="16" rx="2"/>
                        <path d="M2 8h20M2 12h20M7 4v16"/>
                    </svg>
                </div>`
        }
            <div class="movie-card__gradient"></div>
            <div class="movie-card__info">
                <h3 class="movie-card__title">${escapeHtml(title)}</h3>
                <div class="movie-card__meta">
                    ${year ? `<span>${year}</span>` : ''}
                    ${rating && rating !== 'N/A' ? `<span>⭐ ${rating}</span>` : ''}
                </div>
            </div>
            <div class="movie-card__play-overlay">
                <div class="movie-card__play-icon">
                    <svg viewBox="0 0 24 24" fill="currentColor" width="32" height="32">
                        <path d="M8 5v14l11-7z"/>
                    </svg>
                </div>
            </div>
        </div>
    `;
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

    // Search is handled below in the search page section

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
            showDetailModal(messageId, fileName);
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

    // Hero Play button → open detail modal
    elements.heroPlayBtn?.addEventListener('click', () => {
        if (featuredMovieData?.file) {
            showDetailModal(featuredMovieData.file.message_id, featuredMovieData.file.file_name);
        }
    });

    // Detail modal close
    document.getElementById('detail-modal-close')?.addEventListener('click', closeDetailModal);
    document.getElementById('detail-modal-backdrop')?.addEventListener('click', closeDetailModal);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDetailModal(); });

    // Detail modal play button → launch VLC
    // Detail modal play button -> launch in-app player
    document.getElementById('detail-play-btn')?.addEventListener('click', () => {
        if (detailModalFile) {
            const { messageId, fileName, sourceIdOverride } = detailModalFile;
            closeDetailModal();
            openPlayerScreen(messageId, fileName, sourceIdOverride);
        }
    });

    // Detail modal download button
    document.getElementById('detail-download-btn')?.addEventListener('click', () => {
        if (detailModalFile) {
            const { messageId, fileName, sourceIdOverride } = detailModalFile;
            downloadFile(messageId, fileName, sourceIdOverride);
        }
    });

    elements.playerBackBtn?.addEventListener('click', closePlayerScreen);
    elements.playerExternalBtn?.addEventListener('click', () => openCurrentInExternalPlayer('User requested external playback.'));
    elements.playerDownloadBtn?.addEventListener('click', () => {
        if (currentPlayerFile) {
            downloadFile(currentPlayerFile.messageId, currentPlayerFile.fileName, currentPlayerFile.sourceId);
        }
    });
    elements.playerErrorExternalBtn?.addEventListener('click', () => openCurrentInExternalPlayer('In-app fallback selected.'));
    elements.playerRetryBtn?.addEventListener('click', () => {
        if (currentPlayerFile) playInApp(currentPlayerFile);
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
            showError(error.message || String(error));
        } finally {
            importInput.value = '';
        }
    });

    // Initialize the in-app player controller
    startPlayerControls();

    // Sidebar navigation
    elements.sidebarItems.forEach(item => {
        item.addEventListener('click', () => {
            const view = item.dataset.view;

            // Update active state
            elements.sidebarItems.forEach(i => i.classList.remove('active'));
            item.classList.add('active');

            // Hide all views first
            if (elements.searchView) elements.searchView.style.display = 'none';
            if (elements.sourcesView) elements.sourcesView.style.display = 'none';
            if (elements.settingsView) elements.settingsView.style.display = 'none';
            if (elements.heroBanner) elements.heroBanner.style.display = 'none';
            if (elements.allMoviesSection) elements.allMoviesSection.style.display = 'none';
            const latestSection = document.getElementById('latest-releases-section');
            if (latestSection) latestSection.style.display = 'none';

            // Show the selected view
            if (view === 'search') {
                elements.searchView.style.display = 'flex';
                elements.searchInput?.focus();
                renderSearchGrid(mediaFiles, 'Trending');
            } else if (view === 'sources') {
                elements.sourcesView.style.display = 'flex';
                renderSourcesPage();
            } else if (view === 'home') {
                elements.heroBanner.style.display = 'block';
                document.getElementById('all-movies-section').style.display = 'block';
                if (latestSection) latestSection.style.display = 'block';
            }
        });
    });

    // Search input with debounce
    let searchTimeout;
    elements.searchInput?.addEventListener('input', (e) => {
        clearTimeout(searchTimeout);
        const query = e.target.value.trim().toLowerCase();

        searchTimeout = setTimeout(() => {
            if (!query) {
                // Show trending when search is empty
                renderSearchGrid(mediaFiles, 'Trending');
            } else {
                // Filter movies by title
                const filtered = mediaFiles.filter(file => {
                    const { title } = extractMovieTitle(file.file_name);
                    return title.toLowerCase().includes(query) ||
                        file.file_name.toLowerCase().includes(query);
                });
                renderSearchGrid(filtered, `Results for "${e.target.value.trim()}"`);
            }
        }, 300);
    });

    // Discover Sources button
    elements.discoverSourcesBtn?.addEventListener('click', discoverSources);

    // Source Movies Back button
    elements.sourceMoviesBack?.addEventListener('click', goBackToSourcesList);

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

    try {
        backendToken = await invoke('get_backend_token');
    } catch (error) {
        console.error('Failed to get backend token:', error);
        showError('Backend security token unavailable');
        return;
    }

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
