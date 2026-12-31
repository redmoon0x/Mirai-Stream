/*
 * Mirai Stream — GitHub Pages demo shim.
 *
 * This script replaces the Tauri bridge with an in-memory sample library so the
 * real frontend (src/main.js) can run in a normal browser with no backend,
 * Telegram account, or network requests. It is only included in the generated
 * docs/demo build, never in the desktop app.
 */
(function () {
  'use strict';

  const BACKEND = 'http://127.0.0.1:41234';
  const REPO = 'https://github.com/redmoon0x/Mirai-Stream';

  const MOVIES = [
    {
      id: 'glass-harbor',
      title: 'Glass Harbor',
      year: 2024,
      rating: '8.2',
      genres: ['Mystery', 'Drama'],
      director: 'Mara Ellison',
      cast: ['Iris Calder', 'Theo Vance', 'Nadia Poem'],
      plot: 'A harbor pilot finds a message in a bottle that predicts the next storm — and the next disappearance.',
      c1: '#0f766e', c2: '#082f49', accent: '#5eead4',
    },
    {
      id: 'paper-satellites',
      title: 'Paper Satellites',
      year: 2023,
      rating: '7.8',
      genres: ['Science Fiction', 'Adventure'],
      director: 'Owen Sato',
      cast: ['June Park', 'Elias Mercer', 'Mina Shah'],
      plot: 'Two amateur astronomers build a homemade probe to chase a signal only they can hear.',
      c1: '#1d4ed8', c2: '#1e1b4b', accent: '#93c5fd',
    },
    {
      id: 'night-circuit',
      title: 'Night Circuit',
      year: 2023,
      rating: '7.4',
      genres: ['Thriller', 'Crime'],
      director: 'Lena Varga',
      cast: ['Cole Rensen', 'Ava Lind', 'Dario Quinn'],
      plot: 'A late-shift courier becomes the only witness to a citywide blackout and the secrets it hides.',
      c1: '#9a3412', c2: '#1c1917', accent: '#fdba74',
    },
    {
      id: 'salt-and-static',
      title: 'Salt and Static',
      year: 2022,
      rating: '7.9',
      genres: ['Drama'],
      director: 'Tomas Reeve',
      cast: ['Mira Sol', 'Jonas Weller'],
      plot: 'A coastal radio host keeps a small town connected through a long winter of storms.',
      c1: '#334155', c2: '#0f172a', accent: '#cbd5e1',
    },
    {
      id: 'low-tide-radio',
      title: 'Low Tide Radio',
      year: 2021,
      rating: '7.1',
      genres: ['Comedy', 'Drama'],
      director: 'Priya Nair',
      cast: ['Dane Hollis', 'Rhea Moss', 'Cal Porter'],
      plot: 'A washed-up DJ inherits a beachside station and a schedule full of impossible requests.',
      c1: '#0e7490', c2: '#164e63', accent: '#67e8f9',
    },
    {
      id: 'the-quiet-orbit',
      title: 'The Quiet Orbit',
      year: 2020,
      rating: '8.0',
      genres: ['Documentary'],
      director: 'Hana Lindholm',
      cast: ['Narrated by Samuel Reed'],
      plot: 'A year in the life of the engineers keeping an aging weather satellite alive.',
      c1: '#4c1d95', c2: '#111827', accent: '#c4b5fd',
    },
    {
      id: 'velvet-frequency',
      title: 'Velvet Frequency',
      year: 2024,
      rating: '7.6',
      genres: ['Music', 'Documentary'],
      director: 'Rico Alvarez',
      cast: ['The Velvet Ensemble'],
      plot: 'A recording studio on the edge of town captures a generation of local music before it fades.',
      c1: '#831843', c2: '#1f2937', accent: '#f9a8d4',
    },
    {
      id: 'analog-bloom',
      title: 'Analog Bloom',
      year: 2022,
      rating: '8.4',
      genres: ['Ambient', 'Electronic'],
      director: 'Nils Ahlberg',
      cast: ['Nils Ahlberg'],
      plot: 'Warm tape loops and slow synth textures for focused work, late nights, and long reads.',
      c1: '#166534', c2: '#052e16', accent: '#86efac',
    },
  ];

  const SERIES = {
    id: 'signal-drift',
    title: 'Signal Drift',
    year: 2023,
    rating: '8.6',
    genres: ['Science Fiction', 'Mystery'],
    director: 'Sora Bennett',
    cast: ['Kai Mercer', 'Ivy Chen', 'Noah Vale'],
    plot: 'A relay technician starts receiving transmissions from a town that vanished thirty years ago.',
    c1: '#0f172a', c2: '#312e81', accent: '#818cf8',
  };

  function esc(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function dataUrl(svg) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)
      .replace(/'/g, '%27')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')}`;
  }

  function makePoster(entry) {
    const words = entry.title.split(' ');
    const lines = [];
    let line = '';
    for (const word of words) {
      if ((line + ' ' + word).trim().length > 16) {
        if (line) lines.push(line);
        line = word;
      } else {
        line = (line + ' ' + word).trim();
      }
    }
    if (line) lines.push(line);
    const text = lines.map((l, i) => `<text x="48" y="${700 + i * 62}" fill="#f8fafc" font-family="Inter, Segoe UI, sans-serif" font-size="52" font-weight="800">${esc(l)}</text>`).join('');
    const isSeries = entry === SERIES;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${entry.c1}"/>
          <stop offset="100%" stop-color="${entry.c2}"/>
        </linearGradient>
        <radialGradient id="glow" cx="72%" cy="24%" r="55%">
          <stop offset="0%" stop-color="${entry.accent}" stop-opacity="0.65"/>
          <stop offset="100%" stop-color="${entry.accent}" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="600" height="900" fill="url(#bg)"/>
      <rect width="600" height="900" fill="url(#glow)"/>
      <circle cx="430" cy="250" r="170" fill="${entry.accent}" opacity="0.12"/>
      <circle cx="430" cy="250" r="110" fill="${entry.accent}" opacity="0.18"/>
      <path d="M0 520 C150 430 330 560 600 400 L600 900 L0 900 Z" fill="#020617" opacity="0.35"/>
      <rect x="48" y="52" width="${isSeries ? 156 : 108}" height="38" rx="19" fill="#020617" opacity="0.55"/>
      <text x="72" y="78" fill="${entry.accent}" font-family="Inter, Segoe UI, sans-serif" font-size="19" font-weight="700" letter-spacing="2">${isSeries ? 'SERIES' : 'FILM'}</text>
      <text x="48" y="${isSeries ? 630 : 640}" fill="${entry.accent}" font-family="Inter, Segoe UI, sans-serif" font-size="26" font-weight="700">${esc(entry.year)}</text>
      ${text}
    </svg>`;
    return dataUrl(svg);
  }

  function makeBackdrop(entry) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900">
      <defs>
        <linearGradient id="b" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${entry.c2}"/>
          <stop offset="70%" stop-color="${entry.c1}"/>
        </linearGradient>
        <radialGradient id="g" cx="78%" cy="28%" r="50%">
          <stop offset="0%" stop-color="${entry.accent}" stop-opacity="0.55"/>
          <stop offset="100%" stop-color="${entry.accent}" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="1600" height="900" fill="url(#b)"/>
      <rect width="1600" height="900" fill="url(#g)"/>
      <circle cx="1250" cy="240" r="210" fill="${entry.accent}" opacity="0.15"/>
      <circle cx="1250" cy="240" r="120" fill="${entry.accent}" opacity="0.22"/>
      <path d="M0 760 C420 600 820 820 1600 560 L1600 900 L0 900 Z" fill="#020617" opacity="0.45"/>
    </svg>`;
    return dataUrl(svg);
  }

  const META = {};
  for (const movie of MOVIES) META[movie.id] = movie;

  function metaJson(entry, kind) {
    return {
      title: entry.title,
      year: entry.year,
      plot: entry.plot,
      poster_url: makePoster(entry),
      banner_url: makeBackdrop(entry),
      genres: entry.genres,
      rating: Number(entry.rating),
      directors: [entry.director],
      cast: entry.cast.join(', '),
      full_cast: entry.cast.map(name => ({ name, role: 'Cast', headshot_url: null })),
      trailer_streams: [],
      imdb_id: `demo-${entry.id}`,
      kind,
    };
  }

  const SOURCES = [
    { id: 'me', source_type: 'saved', name: 'Saved Messages', is_default: true },
    { id: '-1001234567890', source_type: 'channel', name: 'Studio Archive', is_default: false },
  ];

  function file(messageId, sourceId, fileName, size, duration, height, mime = 'video/x-matroska') {
    return {
      message_id: messageId,
      file_name: fileName,
      file_size: size,
      mime_type: mime,
      duration,
      height,
      has_thumb: false,
      sourceId,
    };
  }

  const FILES = [
    file(9001, 'me', 'Glass.Harbor.2024.1080p.mkv', 4682000000, 7920, 1080),
    file(9002, 'me', 'Paper.Satellites.2023.1080p.mkv', 3920000000, 7080, 1080),
    file(9003, '-1001234567890', 'Night.Circuit.2023.720p.mkv', 2140000000, 6360, 720),
    file(9004, 'me', 'Salt.and.Static.2022.1080p.mkv', 4210000000, 6240, 1080),
    file(9005, '-1001234567890', 'Low.Tide.Radio.2021.1080p.mkv', 3380000000, 5460, 1080),
    file(9006, 'me', 'The.Quiet.Orbit.2020.1080p.mkv', 3760000000, 5940, 1080),
    file(9007, '-1001234567890', 'Velvet.Frequency.2024.1080p.mkv', 2810000000, 4980, 1080),
    file(9008, 'me', 'Analog.Bloom.2022.mp3', 184000000, 2880, null, 'audio/mpeg'),
    file(9011, 'me', 'Signal.Drift.S01E01.1080p.mkv', 1420000000, 2760, 1080),
    file(9012, 'me', 'Signal.Drift.S01E02.1080p.mkv', 1480000000, 2820, 1080),
    file(9013, '-1001234567890', 'Signal.Drift.S01E03.1080p.mkv', 1510000000, 2880, 1080),
  ];

  const RESUME = [
    {
      message_id: 9001,
      source_id: 'me',
      position_bytes: 0,
      file_size: 4682000000,
      duration: 7920,
      source: 'player',
      updated_at: Math.floor(Date.now() / 1000) - 5400,
      position_secs: 2640,
    },
    {
      message_id: 9002,
      source_id: 'me',
      position_bytes: 0,
      file_size: 3920000000,
      duration: 7080,
      source: 'player',
      updated_at: Math.floor(Date.now() / 1000) - 86400,
      position_secs: 1860,
    },
  ];

  const offline = [];

  function normalize(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function findEntry(title, kind) {
    const q = normalize(title);
    if (!q) return null;
    if (kind === 'tv' || q.includes('signal drift')) {
      if (normalize(SERIES.title).includes(q) || q.includes(normalize(SERIES.title))) return SERIES;
    }
    for (const movie of MOVIES) {
      const key = normalize(movie.title);
      if (key === q || key.includes(q) || q.includes(key)) return movie;
    }
    return null;
  }

  function demoToast(message) {
    let toast = document.getElementById('demo-shim-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'demo-shim-toast';
      toast.style.cssText = 'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:99999;background:#0f172a;color:#f8fafc;padding:12px 18px;border-radius:12px;border:1px solid rgba(148,163,184,.35);box-shadow:0 16px 40px rgba(0,0,0,.4);font:500 13px/1.4 Inter,Segoe UI,sans-serif;max-width:440px;text-align:center;';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.style.display = 'block';
    clearTimeout(demoToast._timer);
    demoToast._timer = setTimeout(() => { toast.style.display = 'none'; }, 3800);
  }

  if (window.__DEMO_SHIM_INSTALLED__) return;
  window.__DEMO_SHIM_INSTALLED__ = true;

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url.startsWith(`${BACKEND}/movie/`)) {
      const parsed = new URL(url);
      const query = decodeURIComponent(parsed.pathname.split('/movie/')[1] || '');
      const kind = parsed.searchParams.get('kind');
      const wantedYear = parsed.searchParams.get('year');
      const entry = findEntry(query, kind);
      if (!entry) {
        return new Response(JSON.stringify({ error: 'No results found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      const payload = metaJson(entry, kind || 'movie');
      if (wantedYear && Number(wantedYear) > 0) payload.year = Number(wantedYear);
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return nativeFetch(input, init);
  };

  function copyFile(file) {
    return { ...file };
  }

  function bySource(sourceId) {
    if (!sourceId || sourceId === 'me') return FILES.filter(f => f.sourceId === 'me');
    return FILES.filter(f => f.sourceId === sourceId);
  }

  async function invoke(command, args = {}) {
    switch (command) {
      case 'get_backend_info':
        return { port: 41234, token: 'demo-token' };
      case 'wait_for_client_ready':
      case 'check_auth_state':
        return command === 'check_auth_state'
          ? { success: true, step: 'ready', error: null }
          : true;
      case 'get_user_me':
        return { username: 'demo', first_name: 'Demo', last_name: 'Library' };
      case 'get_sources':
        return { version: 1, sources: SOURCES.map(s => ({ ...s })), active_source_id: 'me' };
      case 'save_sources':
        return true;
      case 'list_media':
        return bySource('me').map(copyFile);
      case 'list_media_from_source':
        return bySource(args.sourceId).map(copyFile);
      case 'search_media': {
        const q = String(args.query || '').toLowerCase();
        return bySource(args.sourceId)
          .filter(f => f.file_name.toLowerCase().includes(q))
          .map(copyFile);
      }
      case 'search_all_media': {
        const q = String(args.query || '').toLowerCase();
        return FILES
          .filter(f => f.file_name.toLowerCase().includes(q))
          .map(f => ({ ...copyFile(f), source_id: f.sourceId }));
      }
      case 'search_chats':
      case 'get_dialogs_with_media':
        return [];
      case 'list_resume':
        return RESUME.map(item => ({ ...item }));
      case 'get_resume_position':
        return RESUME.find(item => item.message_id === args.messageId) || null;
      case 'clear_resume':
        return null;
      case 'list_offline_files':
        return offline.map(item => ({ ...item }));
      case 'list_active_downloads':
        return [];
      case 'download_offline': {
        const file = FILES.find(f => f.message_id === args.messageId) || FILES[0];
        const item = {
          message_id: file.message_id,
          source_id: args.sourceId || file.sourceId || 'me',
          file_name: args.fileName || file.file_name,
          file_size: file.file_size,
          local_path: `demo://${file.file_name}`,
        };
        offline.push(item);
        demoToast('Demo mode: the desktop app would download this file to your computer.');
        return item;
      }
      case 'open_in_player':
        demoToast('Demo mode: playback opens in VLC or mpv in the desktop app.');
        return null;
      case 'get_app_version':
        return '0.3.2-demo';
      case 'open_repo_link': {
        const urls = {
          star: REPO,
          repo: REPO,
          releases: `${REPO}/releases/latest`,
          issues: `${REPO}/issues/new/choose`,
          demo: `${REPO}#live-demo`,
        };
        const url = urls[args.kind] || REPO;
        window.open(url, '_blank', 'noopener,noreferrer');
        return null;
      }
      case 'logout':
        demoToast('Demo mode cannot sign out. Reload the page to reset the sample library.');
        return null;
      default:
        return null;
    }
  }

  window.__TAURI__ = {
    core: {
      convertFileSrc: path => path,
      invoke,
    },
    event: {
      listen: async () => () => {},
    },
  };
})();
