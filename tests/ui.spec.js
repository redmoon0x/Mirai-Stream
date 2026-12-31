import { test, expect } from '@playwright/test';

// The Tauri bridge and metadata API are mocked, never a real Telegram account.
const films = [
  ['Dune Part Two', 2024], ['Interstellar', 2014], ['The Batman', 2022],
  ['Arrival', 2016], ['Blade Runner 2049', 2017], ['Past Lives', 2023],
  ['Perfect Days', 2023], ['The Grand Budapest Hotel', 2014],
];

const MOCK_BACKEND_PORT = 41234;

async function boot(page, { authenticated = true, empty = false, missingArtwork = false, qrPassword = false } = {}) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/movie/**', route => {
    const title = decodeURIComponent(new URL(route.request().url()).pathname.split('/movie/')[1]).replace(/\s+\d{4}$/, '');
    const found = films.find(([name]) => title.toLowerCase().includes(name.toLowerCase()));
    return route.fulfill({ json: {
      title: found?.[0] || title,
      year: found?.[1] || 2024,
      plot: 'A journey beyond the familiar, where the choices we make change everything that comes after.',
      poster_url: missingArtwork ? `http://127.0.0.1:${MOCK_BACKEND_PORT}/missing-art` : `http://127.0.0.1:${MOCK_BACKEND_PORT}/test-art/${encodeURIComponent(title)}`,
      banner_url: missingArtwork ? null : `http://127.0.0.1:${MOCK_BACKEND_PORT}/test-backdrop`,
      genres: ['Drama', 'Science Fiction'], rating: 8.4, directors: ['Denis Villeneuve'],
    } });
  });
  await page.route('**/test-art/**', route => {
    const title = decodeURIComponent(new URL(route.request().url()).pathname.split('/test-art/')[1]);
    const index = films.findIndex(([name]) => title.toLowerCase().includes(name.toLowerCase()));
    const colors = ['#3f352b', '#172c37', '#302227', '#2a3636', '#3e302c', '#28352d', '#283949', '#42363e'];
    return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="400" height="600" fill="${colors[Math.max(0,index)]}"/><circle cx="250" cy="180" r="130" fill="#ffffff" opacity=".05"/><path d="M0 500 250 200 400 430V600H0Z" fill="#08090b" opacity=".45"/><text x="28" y="500" fill="#dcd8ce" font-size="23" font-family="sans-serif">${title.replaceAll('&', '&amp;')}</text></svg>` });
  });
  await page.route('**/test-backdrop', route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="700"><rect width="1400" height="700" fill="#4a4037"/><circle cx="1060" cy="160" r="120" fill="#b29a72"/><path d="M0 650 700 480 1000 300 1400 620V700H0Z" fill="#252526"/></svg>' }));
  await page.route('**/missing-art', route => route.fulfill({ status: 404, body: '' }));
  await page.addInitScript(({ films, authenticated, empty, qrPassword }) => {
    window.__testCalls = [];
    let passwordAttempts = 0;
    let awaitingCode = false;
    window.__approveQr = false;
    window.__expirePasswordChallenge = false;
    window.__offlineUnavailable = false;
    const files = empty ? [] : [
      ...films.map(([name, year], index) => ({
        message_id: 100 - index, file_name: `${name.replaceAll(' ', '.')}.${year}.1080p.mkv`,
        file_size: 2000000000, duration: 7200, height: 1080, has_thumb: false,
      })),
      { message_id: 50, file_name: 'Severance.S01E01.1080p.mkv', file_size: 400000000, has_thumb: false },
      { message_id: 49, file_name: 'Severance.S01E02.1080p.mkv', file_size: 400000000, has_thumb: false },
    ];
    window.__TAURI__ = {
      core: {
        convertFileSrc: path => path,
        invoke: async (command, args) => {
          window.__testCalls.push({ command, args });
          switch (command) {
            case 'get_backend_info': return { port: 41234, token: 'ui-test' };
            case 'wait_for_client_ready': return true;
            case 'check_auth_state': return { success: true, step: authenticated ? 'ready' : 'qr' };
            case 'send_phone':
              awaitingCode = true;
              return { success: true, step: 'code' };
            case 'send_code':
              return { success: true, step: 'password' };
            case 'start_qr_login':
              if (awaitingCode && !args?.switchFromPhone) throw { code: 'AUTH_REQUIRED', message: 'Phone login is in progress' };
              awaitingCode = false;
              if (qrPassword && window.__approveQr) return { success: true, step: 'password', error: 'Favorite film' };
              return { success: true, step: 'scan', token: 'ui-qr', expires: Math.floor(Date.now() / 1000) + 30, qr_svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M5 5h30v30H5zM65 5h30v30H65zM5 65h30v30H5zM45 45h10v10H45zM65 65h30v30H65z"/></svg>' };
            case 'send_password':
              if (window.__expirePasswordChallenge) {
                window.__approveQr = false;
                return { success: false, step: 'restart', error: 'Your Telegram sign-in expired. Scan the new QR code to try again.' };
              }
              if (++passwordAttempts === 1) return { success: false, step: 'password', error: 'Invalid password' };
              return { success: true, step: 'ready' };
            case 'get_sources': return { sources: [{ id: 'me', source_type: 'saved', name: 'Saved Messages', is_default: true }], active_source_id: 'me' };
            case 'list_media': return files;
            case 'search_all_media': return files.filter(file => file.file_name.toLowerCase().includes(args.query.toLowerCase()));
            case 'get_user_me': return { first_name: 'Alex', last_name: 'Morgan', username: 'alex' };
            case 'list_resume': return [];
            case 'get_resume_position': return null;
            case 'list_offline_files':
              if (window.__offlineUnavailable) throw new Error('Offline store unavailable');
              return [];
            case 'list_active_downloads': return [];
            case 'download_offline': return { source_id: args.sourceId || 'me', message_id: args.messageId, file_name: args.fileName, file_size: 2000000000, local_path: 'test-download.mkv' };
            case 'get_storage_analytics': return { library_files: files.length, library_size: 16000000000, offline_files: 0, offline_size: 0 };
            case 'search_chats': return [];
            case 'discover_media_sources': return [];
            default: return null;
          }
        },
      },
      event: { listen: async () => () => {} },
    };
  }, { films, authenticated, empty, qrPassword });
  await page.goto('/');
  if (authenticated) {
    await expect(page.locator('#auth-screen')).toBeHidden();
    await expect(page.locator('#app-loading-skeleton')).toBeHidden();
    if (!empty) await expect(page.locator('#movie-grid .movie-card')).toHaveCount(8);
  }
  return errors;
}

test('library, filtering, sorting, keyboard search, and one detail request per click', async ({ page }) => {
  const errors = await boot(page);
  await expect(page.locator('#library-summary')).toContainText('8 movies · 1 show');
  await expect(page.locator('#sidebar-user-name')).toHaveText('Alex Morgan');
  await page.screenshot({ path: test.info().outputPath('library-dark.png') });
  await page.locator('[data-library-filter="series"]').click();
  await expect(page.locator('#movie-grid .series-card')).toHaveCount(1);
  await expect(page.locator('#movie-grid .movie-card')).toHaveCount(0);
  await page.locator('[data-library-filter="movies"]').click();
  await expect(page.locator('#movie-grid .movie-card')).toHaveCount(8);
  await expect(page.locator('#movie-grid .series-card')).toHaveCount(0);
  await page.selectOption('#sort-select', 'title');
  await expect(page.locator('#movie-grid h3').first()).toHaveText('Arrival');
  await page.locator('#movie-grid .movie-card').first().click();
  await expect(page.locator('#detail-modal')).toBeVisible();
  await expect(page.locator('#detail-modal-close')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('#detail-download-btn')).toBeFocused();
  expect(await page.evaluate(() => window.__testCalls.filter(call => call.command === 'get_resume_position').length)).toBe(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('#detail-modal')).toBeHidden();
  await page.keyboard.press('Control+k');
  await expect(page.locator('#search-input')).toBeFocused();
  await page.locator('#search-input').fill('Arrival');
  await expect(page.locator('#search-results .movie-card')).toHaveCount(1);
  await expect(page.locator('#hero-banner')).toBeHidden();
  expect(errors).toEqual([]);
});

test('sources, settings, light mode and small windows', async ({ page }) => {
  const errors = await boot(page);
  await page.locator('[data-view="sources"]').click();
  await expect(page.locator('#my-sources-grid .source-card')).toHaveCount(1);
  await page.locator('#add-source-btn').click();
  await expect(page.getByRole('dialog', { name: 'Connect a source' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#add-source-btn')).toBeFocused();
  await page.locator('#settings-btn').click();
  await expect(page.locator('#settings-btn')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeFocused();
  await expect(page.locator('#settings-user-label')).toHaveText('@alex');
  await page.screenshot({ path: test.info().outputPath('settings-dark.png') });
  await page.getByText('Use a dark interface across the app.').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.screenshot({ path: test.info().outputPath('settings-light.png') });
  for (const width of [800, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator('[data-view="home"]').click();
    const main = page.locator('#main-content');
    expect(await main.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(false);
    await page.screenshot({ path: test.info().outputPath(`library-${width}.png`) });
    await page.locator('#settings-btn').click();
    expect(await main.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(false);
    await expect(page.getByRole('heading', { name: 'About Mirai Stream' })).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test('settings distinguish unavailable storage and confirm sign-out', async ({ page }) => {
  const errors = await boot(page);
  await page.locator('#settings-btn').click();
  await expect(page.locator('#downloads-empty')).toHaveText('No active or saved downloads.');
  await page.evaluate(() => { window.__offlineUnavailable = true; });
  await page.getByRole('button', { name: 'Refresh storage' }).click();
  await expect(page.locator('#analytics-offline-files')).toHaveText('—');
  await expect(page.locator('#storage-status')).toContainText('Offline storage is unavailable');
  await page.evaluate(() => { window.__offlineUnavailable = false; });
  await page.getByRole('button', { name: 'Refresh storage' }).click();
  await expect(page.locator('#storage-status')).toHaveText('Storage updated.');
  await expect(page.locator('#analytics-offline-files')).toHaveText('0');

  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Sign out of Mirai Stream?' });
  await signOut.click();
  await expect(dialog.getByRole('button', { name: 'Stay signed in' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(signOut).toBeFocused();
  await expect(page.locator('#auth-screen')).toBeHidden();
  await signOut.click();
  await dialog.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('#qr-code svg')).toBeVisible();
  expect(errors).toEqual([]);
});

test('empty library offers a real source action', async ({ page }) => {
  const errors = await boot(page, { empty: true });
  await expect(page.locator('#empty-state')).toBeVisible();
  await expect(page.locator('#hero-banner')).toBeHidden();
  await expect(page.locator('#latest-releases-section')).toBeHidden();
  await page.locator('#empty-add-source-btn').click();
  await expect(page.getByRole('dialog', { name: 'Connect a source' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('authentication fits desktop and compact screens', async ({ page }) => {
  const errors = await boot(page, { authenticated: false });
  const screen = page.locator('#auth-screen');
  await expect(screen).toBeVisible();
  await expect(page.locator('#qr-code svg')).toBeVisible();
  const { width, height } = await page.locator('.qr-frame').boundingBox();
  expect(Math.abs(width - height)).toBeLessThan(1);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Use phone number' })).toBeFocused();
  await page.screenshot({ path: test.info().outputPath('sign-in.png') });
  await page.setViewportSize({ width: 390, height: 640 });
  expect(await screen.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(false);
  await page.screenshot({ path: test.info().outputPath('sign-in-compact.png') });
  await page.locator('#use-phone-btn').click();
  await expect(page.locator('#phone-input')).toBeFocused();
  await expect(page.locator('#phone-btn')).toBeInViewport();
  expect(errors).toEqual([]);
});

test('approving a QR scan requests the Telegram password and permits a retry', async ({ page }) => {
  const errors = await boot(page, { authenticated: false, qrPassword: true });
  await expect(page.locator('#qr-code svg')).toBeVisible();
  await page.evaluate(() => { window.__approveQr = true; });
  const password = page.locator('#password-input');
  await expect(password).toBeVisible();
  await expect(password).toBeFocused();
  await expect(page.locator('#password-hint')).toHaveText('Hint: Favorite film');
  await expect(page.locator('#qr-step')).toBeHidden();
  await page.screenshot({ path: test.info().outputPath('sign-in-password.png') });
  await password.fill('incorrect-test-password');
  await page.getByRole('button', { name: 'Show password' }).click();
  await expect(password).toHaveAttribute('type', 'text');
  await password.press('Enter');
  await expect(password).toHaveAttribute('type', 'password');
  await expect(page.getByRole('alert')).toContainText('Invalid password');
  await password.fill('correct-test-password');
  await password.press('Enter');
  await expect(page.locator('#movie-grid .movie-card')).toHaveCount(8);
  await expect(password).toHaveValue('');
  expect(errors).toEqual([]);
});

test('an expired password challenge returns to a fresh QR code', async ({ page }) => {
  await boot(page, { authenticated: false, qrPassword: true });
  await expect(page.locator('#qr-code svg')).toBeVisible();
  await page.evaluate(() => {
    window.__approveQr = true;
    window.__expirePasswordChallenge = true;
  });
  const password = page.getByLabel('Telegram two-step verification password');
  await password.fill('test-password');
  await password.press('Enter');
  await expect(page.locator('#qr-code svg')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('sign-in expired');
  await expect(password).toBeHidden();
});

test('phone verification can switch back to QR or request a password', async ({ page }) => {
  const errors = await boot(page, { authenticated: false });
  await expect(page.locator('#qr-code svg')).toBeVisible();
  await page.getByRole('button', { name: 'Use phone number' }).click();
  const phone = page.getByRole('textbox', { name: 'Phone number' });
  await phone.fill('+12345678900');
  await phone.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Verification code' })).toBeFocused();
  await page.getByRole('button', { name: 'Change phone number' }).click();
  await page.getByRole('button', { name: 'Back to QR code' }).click();
  await expect(page.locator('#qr-code svg')).toBeVisible();
  await page.getByRole('button', { name: 'Use phone number' }).click();
  await phone.press('Enter');
  const code = page.getByRole('textbox', { name: 'Verification code' });
  await code.fill('12345');
  await code.press('Enter');
  await expect(page.getByLabel('Telegram two-step verification password')).toBeFocused();
  await expect(page.locator('#password-hint')).toBeHidden();
  expect(errors).toEqual([]);
});

test('downloads do not open a detail sheet or invoke twice', async ({ page }) => {
  const errors = await boot(page);
  const card = page.locator('#movie-grid .movie-card').first();
  await card.hover();
  await card.locator('[data-download]').click();
  await expect(page.locator('#detail-modal')).toBeHidden();
  expect(await page.evaluate(() => window.__testCalls.filter(call => call.command === 'download_offline').length)).toBe(1);
  expect(errors).toEqual([]);
});

test('series sheet supports keyboard dismissal and focus restoration', async ({ page }) => {
  const errors = await boot(page);
  const series = page.locator('#movie-grid .series-card');
  await series.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.series-detail-modal')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.series-detail-modal')).toHaveCount(0);
  await expect(series).toBeFocused();
  expect(errors).toEqual([]);
});

test('missing artwork keeps titles and usable cards', async ({ page }) => {
  const errors = await boot(page, { missingArtwork: true });
  await expect(page.locator('#movie-grid .movie-card.poster-error').first()).toBeVisible();
  await expect(page.locator('#movie-grid h3').first()).not.toBeEmpty();
  await page.locator('#movie-grid .movie-card').first().focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#detail-modal')).toBeVisible();
  expect(errors).toEqual([]);
});
