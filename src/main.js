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

// ===========================================
// OPTIMIZED MOVIE CACHE WITH TTL
// ===========================================

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes TTL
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
 * Get from cache with TTL check
 */
function getCacheItem(key) {
    const item = movieCache.get(key);
    if (!item) return null;

    // Check if expired
    if (Date.now() - item.timestamp > CACHE_TTL_MS) {
        movieCache.delete(key);
        return null;
    }
    return item.data;
}

/**
 * Set cache item with timestamp
 */
function setCacheItem(key, data) {
    movieCache.set(key, {
        data,
        timestamp: Date.now()
    });
}

/**
 * Clear expired cache entries (called periodically)
 */
function cleanExpiredCache() {
    const now = Date.now();
    for (const [key, item] of movieCache.entries()) {
        if (now - item.timestamp > CACHE_TTL_MS) {
            movieCache.delete(key);
        }
    }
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
function buildStreamUrl(messageId, sourceId = null) {
    const quality = getNetworkQuality();
    const sourceParam = sourceId ? `&source=${sourceId}` : '';
    return `${BACKEND_URL}/stream/${messageId}?quality=${quality}${sourceParam}`;
}

let hasMoreFiles = true;
let currentSort = 'date-desc';
let currentMessageId = null;
let currentStreamUrl = null;

// Watch Progress State
let watchProgress = { version: 1, items: {} };
let progressSaveTimer = null;
let currentFileName = null;  // Track current playing file name

// Source Management State
let sourcesConfig = { version: 1, sources: [{ id: 'me', source_type: 'saved', name: 'Saved Messages', is_default: true }], active_source_id: 'me' };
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
    allMoviesSection: document.getElementById('all-movies-section'),

    // Sources Page
    sourcesView: document.getElementById('sources-view'),
    mySourcesGrid: document.getElementById('my-sources-grid'),
    sourcesEmpty: document.getElementById('sources-empty'),
    discoverSourcesBtn: document.getElementById('discover-sources-btn'),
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
const STREAM_BASE_URL = 'http://127.0.0.1:8765';
const { invoke } = window.__TAURI__.core;

// ===========================================
// EMBEDDED PLAYER API (libmpv via Rust)
// ===========================================

/**
 * EmbeddedPlayer - JavaScript wrapper for Rust libmpv player
 * Provides full codec support (HEVC, MKV, multi-audio, etc.)
 */
const EmbeddedPlayer = {
    isActive: false,
    pollTimer: null,
    stateUpdateCallback: null,

    /**
     * Initialize the embedded player
     */
    async init() {
        try {
            await invoke('player_init');
            console.log('[EmbeddedPlayer] Initialized');
            return true;
        } catch (e) {
            console.error('[EmbeddedPlayer] Init failed:', e);
            return false;
        }
    },

    /**
     * Play a URL in the embedded player
     */
    async play(url) {
        try {
            this.isActive = true;
            await invoke('player_play', { url });
            console.log('[EmbeddedPlayer] Playing:', url);
            this.startStatePolling();
            return true;
        } catch (e) {
            console.error('[EmbeddedPlayer] Play failed:', e);
            this.isActive = false;
            return false;
        }
    },

    /**
     * Toggle play/pause
     */
    async togglePause() {
        try {
            const isPaused = await invoke('player_toggle_pause');
            return isPaused;
        } catch (e) {
            console.error('[EmbeddedPlayer] Toggle pause failed:', e);
            return null;
        }
    },

    /**
     * Seek to absolute position (seconds)
     */
    async seek(position) {
        try {
            await invoke('player_seek', { position });
        } catch (e) {
            console.error('[EmbeddedPlayer] Seek failed:', e);
        }
    },

    /**
     * Seek relative (forward/backward by seconds)
     */
    async seekRelative(offset) {
        try {
            await invoke('player_seek_relative', { offset });
        } catch (e) {
            console.error('[EmbeddedPlayer] Seek relative failed:', e);
        }
    },

    /**
     * Set volume (0-100)
     */
    async setVolume(volume) {
        try {
            await invoke('player_set_volume', { volume });
        } catch (e) {
            console.error('[EmbeddedPlayer] Set volume failed:', e);
        }
    },

    /**
     * Toggle mute
     */
    async toggleMute() {
        try {
            const isMuted = await invoke('player_toggle_mute');
            return isMuted;
        } catch (e) {
            console.error('[EmbeddedPlayer] Toggle mute failed:', e);
            return null;
        }
    },

    /**
     * Set playback speed
     */
    async setSpeed(speed) {
        try {
            await invoke('player_set_speed', { speed });
        } catch (e) {
            console.error('[EmbeddedPlayer] Set speed failed:', e);
        }
    },

    /**
     * Get available audio tracks
     * Returns: Array of { id, title, lang, codec, selected }
     */
    async getAudioTracks() {
        try {
            return await invoke('player_get_audio_tracks');
        } catch (e) {
            console.error('[EmbeddedPlayer] Get audio tracks failed:', e);
            return [];
        }
    },

    /**
     * Set audio track by ID
     */
    async setAudioTrack(trackId) {
        try {
            await invoke('player_set_audio_track', { trackId });
            console.log('[EmbeddedPlayer] Set audio track:', trackId);
        } catch (e) {
            console.error('[EmbeddedPlayer] Set audio track failed:', e);
        }
    },

    /**
     * Get available subtitle tracks
     */
    async getSubtitleTracks() {
        try {
            return await invoke('player_get_subtitle_tracks');
        } catch (e) {
            console.error('[EmbeddedPlayer] Get subtitle tracks failed:', e);
            return [];
        }
    },

    /**
     * Set subtitle track (null to disable)
     */
    async setSubtitleTrack(trackId) {
        try {
            await invoke('player_set_subtitle_track', { trackId });
        } catch (e) {
            console.error('[EmbeddedPlayer] Set subtitle track failed:', e);
        }
    },

    /**
     * Get current player state
     */
    async getState() {
        try {
            return await invoke('player_get_state');
        } catch (e) {
            console.error('[EmbeddedPlayer] Get state failed:', e);
            return null;
        }
    },

    /**
     * Stop playback
     */
    async stop() {
        try {
            this.stopStatePolling();
            this.isActive = false;
            await invoke('player_stop');
            console.log('[EmbeddedPlayer] Stopped');
        } catch (e) {
            console.error('[EmbeddedPlayer] Stop failed:', e);
        }
    },

    /**
     * Start polling for player state updates
     */
    startStatePolling() {
        if (this.pollTimer) return;
        this.pollTimer = setInterval(async () => {
            if (!this.isActive) {
                this.stopStatePolling();
                return;
            }
            const state = await this.getState();
            if (state && this.stateUpdateCallback) {
                this.stateUpdateCallback(state);
            }
        }, 500);
    },

    /**
     * Stop state polling
     */
    stopStatePolling() {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    },

    /**
     * Set callback for state updates
     */
    onStateUpdate(callback) {
        this.stateUpdateCallback = callback;
    },

    /**
     * Check if file format is likely unsupported by browser
     */
    isLikelyUnsupportedByBrowser(filename) {
        if (!filename) return false;
        const lowerName = filename.toLowerCase();
        const unsupportedPatterns = [
            'h.265', 'h265', 'hevc', 'x265',
            'h.266', 'h266', 'vvc',
            '.mkv',
            'av1',
            '10bit', '10-bit',
            'dts', 'truehd', 'atmos'
        ];
        return unsupportedPatterns.some(pattern => lowerName.includes(pattern));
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
    if (elements.continueWatchingSection) elements.continueWatchingSection.style.display = 'none';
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
        const thumbUrl = file?.has_thumb ?
            `${BACKEND_URL}/thumb/${file.message_id}${file.sourceId && file.sourceId !== 'me' ? `?source=${file.sourceId}` : ''}`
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

        // Use new improved deduplication with series support and quality comparison
        const deduplicatedFiles = deduplicateMediaFiles(allFiles);

        mediaFiles = deduplicatedFiles;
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
                `${BACKEND_URL}/thumb/${file.message_id}${sourceId && sourceId !== 'me' ? `?source=${sourceId}` : ''}`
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
        `${BACKEND_URL}/thumb/${file.message_id}${file.sourceId && file.sourceId !== 'me' ? `?source=${file.sourceId}` : ''}`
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

    // Load sources from Telegram
    await loadSources();

    // Load watch progress from Telegram
    await loadWatchProgress();

    // Load media files from ALL sources combined
    await loadAllMedia();

    // Render Continue Watching
    renderContinueWatching();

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

    // Direct stream URL
    let streamUrl = `${STREAM_BASE_URL}/stream/${messageId}`;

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

    if (sourceIdOverride && sourceIdOverride !== 'me') {
        finalSourceId = sourceIdOverride;
        console.log('[Player] Using sourceIdOverride:', sourceIdOverride);
    } else if (activeSourceId && activeSourceId !== 'me') {
        finalSourceId = activeSourceId;
        console.log('[Player] Using activeSourceId:', activeSourceId);
    } else {
        // Try to find file to get sourceId
        const file = mediaFiles.find(f => f.message_id === messageId);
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

    if (finalSourceId) {
        streamUrl += `?source=${finalSourceId}`;
        console.log('[Player] Added source parameter:', finalSourceId);
    }

    currentStreamUrl = streamUrl;

    console.log('[Player] Final stream URL:', streamUrl);
    console.log('[Player] Opening in VLC:', fileName);

    try {
        await invoke('open_in_player', { player: 'vlc', url: streamUrl });
        console.log('[Player] VLC launched successfully');
    } catch (e) {
        console.error('[Player] Failed to open VLC:', e);
        alert('VLC Media Player is not installed.\n\nPlease install VLC from: https://www.videolan.org/vlc/\n\nVLC is required for video playback with full codec support (HEVC, MKV, multi-audio, etc.)');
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
 * Search TMDB API (primary) - with TTL cache
 */
async function searchTMDB(title, year = null) {
    if (!title) return null;

    const cacheKey = `tmdb_${title.toLowerCase()}_${year || ''}`;

    // Check TTL-based cache first
    const cached = getCacheItem(cacheKey);
    if (cached !== null) {
        return cached;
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
                Genre: '',
                source: 'tmdb'
            };
            setCacheItem(cacheKey, result);
            return result;
        }

        // Cache null results to avoid repeated API calls for unknown movies
        setCacheItem(cacheKey, null);
        return null;
    } catch (error) {
        console.error('TMDB API error:', error);
        return null;
    }
}

/**
 * Search OMDB API (fallback) - with TTL cache
 */
async function searchOMDB(title) {
    if (!title) return null;

    const cacheKey = `omdb_${title.toLowerCase()}`;

    // Check TTL-based cache first
    const cached = getCacheItem(cacheKey);
    if (cached !== null) {
        return cached;
    }

    try {
        const response = await fetch(
            `${OMDB_BASE_URL}?apikey=${OMDB_API_KEY}&t=${encodeURIComponent(title)}&type=movie`
        );
        const data = await response.json();

        if (data.Response === 'True') {
            data.source = 'omdb';
            setCacheItem(cacheKey, data);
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
                setCacheItem(cacheKey, detailData);
                return detailData;
            }
        }

        // Cache null to avoid repeated lookups for unknown titles
        setCacheItem(cacheKey, null);
        return null;
    } catch (error) {
        console.error('OMDB API error:', error);
        return null;
    }
}

/**
 * Search movie info - TMDB first, then OMDB fallback
 * Includes request deduplication to prevent duplicate API calls
 */
async function searchMovieInfo(filename) {
    const { title, year } = extractMovieTitle(filename);
    if (!title || title.length < 2) return null;

    const dedupeKey = `movie_${title.toLowerCase()}_${year || ''}`;

    // Check if there's already an in-flight request for this movie
    if (pendingMovieRequests.has(dedupeKey)) {
        return pendingMovieRequests.get(dedupeKey);
    }

    // Create the promise and store it for deduplication
    const fetchPromise = (async () => {
        // Try TMDB first
        let result = await searchTMDB(title, year);
        if (result) return result;

        // Fallback to OMDB
        result = await searchOMDB(title);
        return result;
    })();

    pendingMovieRequests.set(dedupeKey, fetchPromise);

    try {
        return await fetchPromise;
    } finally {
        // Clean up after request completes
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
        let url = `${BACKEND_URL}/thumb/${file.message_id}`;
        if (file.sourceId && file.sourceId !== 'me') {
            url += `?source=${file.sourceId}`;
        }
        return url;
    }

    return null;
}

/**
 * Get Telegram thumbnail URL for a file (for fallback use)
 */
function getTelegramThumbUrl(file) {
    if (file?.has_thumb) {
        let url = `${BACKEND_URL}/thumb/${file.message_id}`;
        if (file.sourceId && file.sourceId !== 'me') {
            url += `?source=${file.sourceId}`;
        }
        return url;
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
// MOVIE GRID RENDERING (OPTIMIZED)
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
            seriesCards.push(await renderSeriesCard(show));
        }

        // Render movie cards using existing function
        const movieCardsHTML = [];
        const movieInfoMap = await batchFetchMovieInfo(movies, 5);

        for (let i = 0; i < movies.length; i++) {
            const file = movies[i];
            const movieData = movieInfoMap.get(file.file_name) || null;
            movieCardsHTML.push(renderMovieCardHTML(file, movieData));

            // Yield to UI thread every 20 cards to keep UI responsive
            if (i % 20 === 0 && i > 0) {
                await new Promise(resolve => requestAnimationFrame(resolve));
            }
        }

        // Combine series + movies
        elements.movieGrid.innerHTML = seriesCards.join('') + movieCardsHTML.join('');

        // Attach series card click listeners
        attachSeriesCardListeners(series);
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
        card.dataset.thumbUrl = file?.has_thumb ? `${BACKEND_URL}/thumb/${file.message_id}` : '';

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
            openPlayerScreen(file.message_id, file.file_name);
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
    card.dataset.thumbUrl = file?.has_thumb ? `${BACKEND_URL}/thumb/${file.message_id}` : '';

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
    `;

    // Make entire card clickable
    card.onclick = () => {
        openPlayerScreen(file.message_id, file.file_name);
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
    // Fetch series info from API (use show name with "tv series" for better results)
    const movieData = await searchMovieInfo(show.name + ' tv series');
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
    const thumbUrl = file?.has_thumb ? `${BACKEND_URL}/thumb/${file.message_id}${file.sourceId && file.sourceId !== 'me' ? `?source=${file.sourceId}` : ''}` : '';

    return `
        <div class="movie-card" 
             data-message-id="${file.message_id}" 
             data-file-name="${escapeHtml(file.file_name)}"
             data-thumb-url="${thumbUrl}"
             onclick="openPlayerScreen(${file.message_id}, '${escapeHtml(file.file_name).replace(/'/g, "\\'")}')">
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

            // Hide all views first
            if (elements.searchView) elements.searchView.style.display = 'none';
            if (elements.sourcesView) elements.sourcesView.style.display = 'none';
            if (elements.settingsView) elements.settingsView.style.display = 'none';
            if (elements.heroBanner) elements.heroBanner.style.display = 'none';
            if (elements.continueWatchingSection) elements.continueWatchingSection.style.display = 'none';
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
                elements.allMoviesSection.style.display = 'block';
                if (latestSection) latestSection.style.display = 'block';
                renderContinueWatching();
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

    // Logout button in settings
    elements.logoutBtn?.addEventListener('click', async () => {
        try {
            await invoke('logout');
            // Reload the page to show auth screen
            window.location.reload();
        } catch (e) {
            console.error('Logout failed:', e);
        }
    });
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
