/**
 * TeleDrive - Frontend JavaScript
 * Movie streaming UI with OMDB integration for poster/metadata
 */

const { invoke } = window.__TAURI__.core;

// Configuration
const HARDCODED_API_ID = REDACTED_API_ID;
const HARDCODED_API_HASH = 'REDACTED_API_HASH';
const OMDB_API_KEY = 'e0fcddee';
const OMDB_BASE_URL = 'https://www.omdbapi.com/';

// State
let mediaFiles = [];
let movieCache = new Map(); // Cache OMDB results
let isLoading = false;
let lastMessageId = 0;
let hasMoreFiles = true;
let currentSort = 'date-desc';
let streamingPort = null;
let currentFileId = null;
let currentStreamUrl = null;
let hoverTimeout = null;

// DOM Elements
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

    // Player screen
    playerTitle: document.getElementById('player-title'),
    playerBack: document.getElementById('player-back'),
    videoPlayer: document.getElementById('video-player'),
    playVlc: document.getElementById('play-vlc'),
    playMpv: document.getElementById('play-mpv'),
    copyUrl: document.getElementById('copy-url'),
};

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
// OMDB API INTEGRATION
// ===========================================

/**
 * Extract movie title from filename
 * Removes common patterns like quality tags, year, etc.
 */
function extractMovieTitle(filename) {
    let title = filename;

    // Remove file extension
    title = title.replace(/\.(mp4|mkv|avi|mov|wmv|flv|webm|m4v)$/i, '');

    // Remove common patterns
    const patterns = [
        /\[.*?\]/g,           // [anything]
        /\(.*?\)/g,           // (anything)
        /\{.*?\}/g,           // {anything}
        /\b(1080p|720p|480p|2160p|4k|uhd|hdr|hdr10|dolby|atmos)\b/gi,
        /\b(bluray|brrip|bdrip|webrip|web-dl|webdl|hdtv|dvdrip|dvdscr)\b/gi,
        /\b(x264|x265|h264|h265|hevc|avc|xvid|divx)\b/gi,
        /\b(aac|ac3|dts|flac|mp3|eac3|truehd)\b/gi,
        /\b(yts|yify|rarbg|ettv|eztv|sparks|geckos|amzn|nf|hulu)\b/gi,
        /\b(extended|unrated|directors?\.?cut|theatrical|remastered)\b/gi,
        /\b(dual|multi|audio|subs?|subtitles?|english|hindi|tamil|telugu)\b/gi,
        /\b(proper|repack|real|internal)\b/gi,
        /\b(s\d{1,2}e\d{1,2}|season\s?\d+|episode\s?\d+)\b/gi, // TV show patterns
        /\b(19|20)\d{2}\b/g,  // Year
        /[-_.]+/g,            // Separators
        /\s+/g,               // Multiple spaces
    ];

    for (const pattern of patterns) {
        title = title.replace(pattern, ' ');
    }

    return title.trim().substring(0, 50); // Limit length for API search
}

/**
 * Search OMDB for movie info
 */
async function searchOMDB(title) {
    if (!title) return null;

    // Check cache first
    const cacheKey = title.toLowerCase();
    if (movieCache.has(cacheKey)) {
        return movieCache.get(cacheKey);
    }

    try {
        const response = await fetch(
            `${OMDB_BASE_URL}?apikey=${OMDB_API_KEY}&t=${encodeURIComponent(title)}&type=movie`
        );
        const data = await response.json();

        if (data.Response === 'True') {
            movieCache.set(cacheKey, data);
            return data;
        }

        // Try search if exact match fails
        const searchResponse = await fetch(
            `${OMDB_BASE_URL}?apikey=${OMDB_API_KEY}&s=${encodeURIComponent(title)}&type=movie`
        );
        const searchData = await searchResponse.json();

        if (searchData.Response === 'True' && searchData.Search?.length > 0) {
            // Get full details of first result
            const firstResult = searchData.Search[0];
            const detailResponse = await fetch(
                `${OMDB_BASE_URL}?apikey=${OMDB_API_KEY}&i=${firstResult.imdbID}`
            );
            const detailData = await detailResponse.json();

            if (detailData.Response === 'True') {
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
 * Get poster URL with fallback
 */
function getPosterUrl(omdbData) {
    if (omdbData?.Poster && omdbData.Poster !== 'N/A') {
        return omdbData.Poster;
    }
    // Fallback gradient poster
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

async function initTdlib() {
    setLoading(true);
    try {
        const result = await invoke('init_tdlib', {
            apiId: HARDCODED_API_ID,
            apiHash: HARDCODED_API_HASH
        });
        if (result.success) {
            updateStatus('connecting', 'Connecting...');
            pollAuthState();
        } else {
            showError(result.error || 'Failed to initialize');
        }
    } catch (error) {
        showError(error.toString());
    }
    setLoading(false);
}

async function submitPhoneNumber() {
    const phone = elements.phoneInput.value.trim();
    if (!phone) {
        showError('Please enter your phone number');
        return;
    }
    setLoading(true);
    try {
        const result = await invoke('submit_phone_number', { phone });
        if (!result.success) {
            showError(result.error || 'Failed to send phone number');
        }
    } catch (error) {
        showError(error.toString());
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
        const result = await invoke('submit_auth_code', { code });
        if (!result.success) {
            showError(result.error || 'Invalid code');
        }
    } catch (error) {
        showError(error.toString());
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
        const result = await invoke('submit_password', { password });
        if (!result.success) {
            showError(result.error || 'Invalid password');
        }
    } catch (error) {
        showError(error.toString());
    }
    setLoading(false);
}

async function logout() {
    try {
        const result = await invoke('logout');
        if (result.success) {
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
    } catch (error) {
        console.error('Logout error:', error);
    }
}

let pollInterval = null;

async function pollAuthState() {
    if (pollInterval) return;
    pollInterval = setInterval(async () => {
        try {
            const result = await invoke('get_auth_state');
            if (result.success) {
                handleAuthState(result.data);
            }
        } catch (error) {
            console.error('Poll error:', error);
        }
    }, 500);
}

function handleAuthState(state) {
    console.log('Auth state:', state);
    switch (state.type) {
        case 'WaitPhoneNumber':
            showAuthStep('phone');
            break;
        case 'WaitCode':
            showAuthStep('code');
            break;
        case 'WaitPassword':
            showAuthStep('password');
            if (state.hint) {
                elements.passwordHint.textContent = `Hint: ${state.hint}`;
            }
            break;
        case 'Ready':
            clearInterval(pollInterval);
            pollInterval = null;
            onAuthReady();
            break;
        case 'LoggedOut':
            clearInterval(pollInterval);
            pollInterval = null;
            elements.mainScreen.style.display = 'none';
            elements.authScreen.style.display = 'block';
            showAuthStep('phone');
            updateStatus('offline', 'Disconnected');
            break;
    }
}

async function onAuthReady() {
    updateStatus('online', 'Connected');
    elements.authScreen.style.display = 'none';
    elements.mainScreen.style.display = 'flex';
    elements.logoutBtn.style.display = 'block';

    try {
        const portResult = await invoke('get_streaming_port');
        if (portResult.success) {
            streamingPort = portResult.data;
        }
    } catch (error) {
        console.error('Failed to get streaming port:', error);
    }

    loadMediaFiles();
}

// ===========================================
// MEDIA FILES
// ===========================================

async function loadMediaFiles(append = false) {
    if (isLoading) return;
    if (append && !hasMoreFiles) return;

    isLoading = true;
    elements.loadingMore.style.display = 'flex';

    try {
        const result = await invoke('get_media_files', {
            offsetMessageId: append ? lastMessageId : 0,
            limit: 50
        });

        if (result.success) {
            const files = result.data;

            if (append) {
                mediaFiles = [...mediaFiles, ...files];
            } else {
                mediaFiles = files;
                hasMoreFiles = true;
            }

            if (files.length > 0) {
                lastMessageId = files[files.length - 1].message_id;
            }

            if (files.length < 50) {
                hasMoreFiles = false;
            }

            renderMovieGrid();
        } else {
            console.error('Failed to load files:', result.error);
        }
    } catch (error) {
        console.error('Load error:', error);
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
        const result = await invoke('search_files', {
            query: query.trim(),
            limit: 100
        });

        if (result.success) {
            mediaFiles = result.data;
            renderMovieGrid();
        }
    } catch (error) {
        console.error('Search error:', error);
    }

    isLoading = false;
    elements.loadingMore.style.display = 'none';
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
// MOVIE GRID RENDERING
// ===========================================

async function renderMovieGrid() {
    const sorted = sortFiles(mediaFiles, currentSort);

    if (sorted.length === 0) {
        elements.movieGrid.innerHTML = '';
        elements.emptyState.style.display = 'flex';
        return;
    }

    elements.emptyState.style.display = 'none';

    // Render skeleton cards first for fast initial paint
    elements.movieGrid.innerHTML = sorted.map((file, index) => `
        <div class="movie-card movie-card--skeleton" 
             data-file-id="${file.file_id}" 
             data-file-name="${escapeHtml(file.file_name)}"
             data-index="${index}">
        </div>
    `).join('');

    // Fetch OMDB data and update cards
    for (let i = 0; i < sorted.length; i++) {
        const file = sorted[i];
        const title = extractMovieTitle(file.file_name);
        const omdbData = await searchOMDB(title);

        updateMovieCard(file, omdbData, i);

        // Small delay to avoid overwhelming OMDB API
        if (i % 5 === 0) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }
}

function updateMovieCard(file, omdbData, index) {
    const card = elements.movieGrid.querySelector(`[data-index="${index}"]`);
    if (!card) return;

    const posterUrl = getPosterUrl(omdbData);
    const title = omdbData?.Title || extractMovieTitle(file.file_name);
    const year = omdbData?.Year || '';
    const rating = omdbData?.imdbRating || '';
    const duration = omdbData?.Runtime || formatDuration(file.duration);
    const genre = omdbData?.Genre || '';
    const plot = omdbData?.Plot || '';

    card.className = 'movie-card';
    card.innerHTML = `
        ${posterUrl
            ? `<img class="movie-card__poster" src="${posterUrl}" alt="${escapeHtml(title)}" loading="lazy">`
            : `<div class="movie-card__poster" style="background: linear-gradient(135deg, #1a1a1a 0%, #0a0a0a 100%); display: flex; align-items: center; justify-content: center; padding: 20px;">
                <span style="text-align: center; font-weight: 600; font-size: 14px; color: #fff;">${escapeHtml(title)}</span>
               </div>`
        }
        <div class="movie-card__overlay">
            <h3 class="movie-card__title">${escapeHtml(title)}</h3>
            <div class="movie-card__meta">
                ${year ? `<span>${year}</span>` : ''}
                ${rating && rating !== 'N/A' ? `<span>⭐ ${rating}</span>` : ''}
                ${duration && duration !== 'N/A' ? `<span>${duration}</span>` : ''}
            </div>
            ${genre ? `
                <div class="movie-card__genres">
                    ${genre.split(',').slice(0, 3).map(g => `<span class="genre-tag">${g.trim()}</span>`).join('')}
                </div>
            ` : ''}
            ${plot && plot !== 'N/A' ? `<p class="movie-card__description">${escapeHtml(plot)}</p>` : ''}
            <div class="movie-card__actions">
                <button class="btn btn-watch btn-play-movie" data-file-id="${file.file_id}" data-file-name="${escapeHtml(file.file_name)}">
                    <svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16">
                        <path d="M8 5v14l11-7z"/>
                    </svg>
                    Watch Now
                </button>
            </div>
        </div>
    `;

    // Store OMDB data on the element for hover panel
    card.dataset.omdb = JSON.stringify(omdbData || {});
}

// ===========================================
// PLAYER SCREEN
// ===========================================

async function openPlayerScreen(fileId, fileName) {
    currentFileId = fileId;

    try {
        const result = await invoke('get_stream_url', { fileId });

        if (result.success) {
            currentStreamUrl = result.data;
            elements.playerTitle.textContent = fileName;
            elements.videoPlayer.src = currentStreamUrl;

            // Hide main, show player
            elements.mainScreen.style.display = 'none';
            elements.playerScreen.style.display = 'flex';

            // Auto play
            elements.videoPlayer.play().catch(() => { });
        } else {
            alert('Failed to get stream URL: ' + result.error);
        }
    } catch (error) {
        console.error('Player error:', error);
        alert('Failed to open player');
    }
}

function closePlayerScreen() {
    elements.videoPlayer.pause();
    elements.videoPlayer.src = '';
    elements.playerScreen.style.display = 'none';
    elements.mainScreen.style.display = 'flex';
    currentFileId = null;
    currentStreamUrl = null;
}

async function openInVlc() {
    if (!currentFileId) return;
    elements.videoPlayer.pause();
    try {
        const result = await invoke('open_in_vlc', { fileId: currentFileId });
        if (!result.success) {
            alert('Failed to open VLC: ' + result.error);
        }
    } catch (error) {
        console.error('VLC error:', error);
        alert('Failed to open VLC. Make sure VLC is installed.');
    }
}

async function openInMpv() {
    if (!currentFileId) return;
    elements.videoPlayer.pause();
    try {
        const result = await invoke('open_in_mpv', { fileId: currentFileId });
        if (!result.success) {
            alert('Failed to open mpv: ' + result.error);
        }
    } catch (error) {
        console.error('mpv error:', error);
        alert('Failed to open mpv. Make sure mpv is installed.');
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
    elements.searchInput.addEventListener('input', (e) => {
        clearTimeout(searchTimeout);
        searchTimeout = setTimeout(() => {
            searchFiles(e.target.value);
        }, 300);
    });

    // Sort
    elements.sortSelect.addEventListener('change', (e) => {
        currentSort = e.target.value;
        renderMovieGrid();
    });

    // Movie grid click handling (event delegation)
    elements.movieGrid.addEventListener('click', (e) => {
        // Handle Card Click - Direct Play
        const card = e.target.closest('.movie-card');
        if (card && !card.classList.contains('movie-card--skeleton')) {
            const fileId = parseInt(card.dataset.fileId);
            const fileName = card.dataset.fileName;
            openPlayerScreen(fileId, fileName);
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
}

// ===========================================
// INITIALIZE
// ===========================================

async function init() {
    setupEventListeners();

    try {
        const result = await invoke('get_auth_state');

        if (result.success) {
            if (result.data.type === 'Initial' || result.data.type === 'LoggedOut') {
                console.log('Auto-initializing TDLib...');
                initTdlib();
            } else {
                handleAuthState(result.data);
                if (result.data.type === 'Ready') {
                    onAuthReady();
                }
            }
        } else {
            initTdlib();
        }
    } catch (error) {
        console.log('App not initialized, starting flow...');
        initTdlib();
    }
}

document.addEventListener('DOMContentLoaded', init);
