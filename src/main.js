/**
 * TeleDrive - Frontend JavaScript
 * Movie streaming UI with Pyrogram backend
 * Uses HTTP API instead of Tauri invoke for backend communication
 */

// ===========================================
// CONFIGURATION
// ===========================================

const BACKEND_URL = 'http://127.0.0.1:8765';
const OMDB_API_KEY = 'e0fcddee';
const OMDB_BASE_URL = 'https://www.omdbapi.com/';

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
};

// ===========================================
// API CLIENT (HTTP to Python Backend)
// ===========================================

async function api(endpoint, options = {}) {
    const url = `${BACKEND_URL}${endpoint}`;
    const config = {
        headers: {
            'Content-Type': 'application/json',
        },
        ...options,
    };

    try {
        const response = await fetch(url, config);

        // Handle rate limiting
        if (response.status === 429) {
            const retryAfter = response.headers.get('Retry-After') || '30';
            throw new Error(`Rate limited. Please wait ${retryAfter} seconds.`);
        }

        const data = await response.json();
        return data;
    } catch (error) {
        console.error(`API error (${endpoint}):`, error);
        throw error;
    }
}

async function apiGet(endpoint) {
    return api(endpoint, { method: 'GET' });
}

async function apiPost(endpoint, body) {
    return api(endpoint, {
        method: 'POST',
        body: JSON.stringify(body),
    });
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
// OMDB API INTEGRATION
// ===========================================

function extractMovieTitle(filename) {
    let title = filename;
    title = title.replace(/\.(mp4|mkv|avi|mov|wmv|flv|webm|m4v)$/i, '');

    const patterns = [
        /\[.*?\]/g,
        /\(.*?\)/g,
        /\{.*?\}/g,
        /\b(1080p|720p|480p|2160p|4k|uhd|hdr|hdr10|dolby|atmos)\b/gi,
        /\b(bluray|brrip|bdrip|webrip|web-dl|webdl|hdtv|dvdrip|dvdscr)\b/gi,
        /\b(x264|x265|h264|h265|hevc|avc|xvid|divx)\b/gi,
        /\b(aac|ac3|dts|flac|mp3|eac3|truehd)\b/gi,
        /\b(yts|yify|rarbg|ettv|eztv|sparks|geckos|amzn|nf|hulu)\b/gi,
        /\b(extended|unrated|directors?\.?cut|theatrical|remastered)\b/gi,
        /\b(dual|multi|audio|subs?|subtitles?|english|hindi|tamil|telugu)\b/gi,
        /\b(proper|repack|real|internal)\b/gi,
        /\b(s\d{1,2}e\d{1,2}|season\s?\d+|episode\s?\d+)\b/gi,
        /\b(19|20)\d{2}\b/g,
        /[-_.]+/g,
        /\s+/g,
    ];

    for (const pattern of patterns) {
        title = title.replace(pattern, ' ');
    }

    return title.trim().substring(0, 50);
}

async function searchOMDB(title) {
    if (!title) return null;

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

function getPosterUrl(omdbData, file = null) {
    // Priority 1: Telegram's own thumbnail (if available)
    if (file?.thumb_file_id) {
        return `${BACKEND_URL}/thumb/${file.message_id}`;
    }

    // Priority 2: OMDB poster
    if (omdbData?.Poster && omdbData.Poster !== 'N/A') {
        return omdbData.Poster;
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

async function submitPhoneNumber() {
    const phone = elements.phoneInput.value.trim();
    if (!phone) {
        showError('Please enter your phone number');
        return;
    }

    setLoading(true);
    try {
        const result = await apiPost('/auth/phone', { phone });
        if (result.success) {
            // Poll for state change
            pollAuthState();
        } else {
            showError(result.error || 'Failed to send phone number');
        }
    } catch (error) {
        showError(error.message || 'Connection error');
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
        const result = await apiPost('/auth/code', { code });
        if (result.success) {
            if (result.data?.needs_password) {
                // 2FA required
                if (result.data.hint) {
                    elements.passwordHint.textContent = `Hint: ${result.data.hint}`;
                }
                showAuthStep('password');
            } else {
                // Success - check state
                pollAuthState();
            }
        } else {
            showError(result.error || 'Invalid code');
        }
    } catch (error) {
        showError(error.message || 'Connection error');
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
        const result = await apiPost('/auth/password', { password });
        if (result.success) {
            pollAuthState();
        } else {
            showError(result.error || 'Invalid password');
        }
    } catch (error) {
        showError(error.message || 'Connection error');
    }
    setLoading(false);
}

async function logout() {
    try {
        const result = await apiPost('/auth/logout', {});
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
            const result = await apiGet('/auth/state');
            if (result.success) {
                handleAuthState(result.data);
            }
        } catch (error) {
            console.error('Poll error:', error);
        }
    }, 2000);  // Poll every 2 seconds instead of 500ms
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
        case 'Initial':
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

    loadMediaFiles();
    loadUserProfile();
}

async function loadUserProfile() {
    try {
        // Get Basic Info
        const infoResult = await apiGet('/user/me');
        if (infoResult.success) {
            const user = infoResult.data;
            const displayName = user.first_name + (user.last_name ? ' ' + user.last_name : '');
            elements.userName.textContent = displayName || user.username || 'User';
            elements.userProfile.style.display = 'flex';

            // Get Photo if available
            if (user.has_photo) {
                const photoUrl = `${BACKEND_URL}/user/photo`;
                elements.userPhoto.src = photoUrl;
            } else {
                // Default avatar or initial
                elements.userPhoto.src = 'avatar_placeholder.png'; // Need to handle this or just hide img
                elements.userPhoto.style.display = 'none'; // simplified for now
            }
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

    const BATCH_SIZE = 24; // Load 24 at a time for faster initial load

    try {
        const offsetId = append ? lastMessageId : 0;
        const result = await apiGet(`/media/list?offset_id=${offsetId}&limit=${BATCH_SIZE}`);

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

            if (files.length < BATCH_SIZE) {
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
        const result = await apiGet(`/media/search?query=${encodeURIComponent(query)}&limit=100`);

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

    elements.movieGrid.innerHTML = sorted.map((file, index) => `
        <div class="movie-card movie-card--skeleton" 
             data-message-id="${file.message_id}" 
             data-file-name="${escapeHtml(file.file_name)}"
             data-index="${index}">
        </div>
    `).join('');

    for (let i = 0; i < sorted.length; i++) {
        const file = sorted[i];
        const title = extractMovieTitle(file.file_name);
        const omdbData = await searchOMDB(title);

        updateMovieCard(file, omdbData, i);

        if (i % 5 === 0) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }
}

function updateMovieCard(file, omdbData, index) {
    const card = elements.movieGrid.querySelector(`[data-index="${index}"]`);
    if (!card) return;

    // Prioritize Telegram thumbnail, fallback to OMDB
    const posterUrl = getPosterUrl(omdbData, file);
    const title = omdbData?.Title || extractMovieTitle(file.file_name);
    const year = omdbData?.Year || '';
    const rating = omdbData?.imdbRating || '';
    const duration = omdbData?.Runtime || formatDuration(file.duration);
    const genre = omdbData?.Genre || '';

    card.className = 'movie-card';
    card.innerHTML = `
        ${posterUrl
            ? `<img class="movie-card__poster" src="${posterUrl}" alt="${escapeHtml(title)}" loading="lazy" onerror="this.onerror=null; this.parentElement.classList.add('poster-error');">`
            : `<div class="movie-card__placeholder">
                 <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="48" height="48">
                   <path d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z"/>
                   <path d="M10 12l4 2.5-4 2.5v-5z"/>
                 </svg>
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

    card.dataset.omdb = JSON.stringify(omdbData || {});
}

// ===========================================
// PLAYER SCREEN
// ===========================================

async function openPlayerScreen(messageId, fileName) {
    currentMessageId = messageId;

    // Build streaming URL - direct to Python backend
    currentStreamUrl = `${BACKEND_URL}/stream/${messageId}`;

    elements.playerTitle.textContent = fileName;
    elements.videoPlayer.src = currentStreamUrl;

    // Hide main, show player
    elements.mainScreen.style.display = 'none';
    elements.playerScreen.style.display = 'flex';

    // Setup audio track detection
    setupAudioTrackDetection();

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
    elements.videoPlayer.pause();
    elements.videoPlayer.src = '';
    elements.playerScreen.style.display = 'none';
    elements.mainScreen.style.display = 'flex';
    currentMessageId = null;
    currentStreamUrl = null;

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

    // Movie grid click handling
    elements.movieGrid.addEventListener('click', (e) => {
        const card = e.target.closest('.movie-card');
        if (card && !card.classList.contains('movie-card--skeleton')) {
            const messageId = parseInt(card.dataset.messageId);
            const fileName = card.dataset.fileName;
            openPlayerScreen(messageId, fileName);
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
    // Initialize theme first (before any content renders)
    initTheme();

    setupEventListeners();

    // Check if backend is running
    try {
        const health = await apiGet('/health');
        console.log('Backend status:', health);
    } catch (error) {
        console.error('Backend not running:', error);
        showError('Backend not running. Please ensure the Python server is started.');
        updateStatus('offline', 'Backend Offline');
        return;
    }

    // Check auth state
    try {
        const result = await apiGet('/auth/state');

        if (result.success) {
            if (result.data.type === 'Ready') {
                onAuthReady();
            } else if (result.data.type === 'Initial' || result.data.type === 'LoggedOut') {
                showAuthStep('phone');
            } else {
                handleAuthState(result.data);
            }
        } else {
            showAuthStep('phone');
        }
    } catch (error) {
        console.log('Auth check error:', error);
        showAuthStep('phone');
    }
}

document.addEventListener('DOMContentLoaded', init);
