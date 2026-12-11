const { test, expect } = require('@playwright/test');
const { readFixtures } = require('../lib/fixtures.cjs');
const { mockJourney } = require('../lib/mock-journey.cjs');
const { login, logout, loginButton, logoutButton, openAccountMenu, submitCredentials } = require('../lib/pages/auth.cjs');

const fixtures = readFixtures();
test.describe.configure({ mode: 'serial' });
mockJourney(test, 'theme');
const storageKey = 'vpsadmin.webui.theme';
const radio = (page, mode) => page.locator(`#theme-controls input[value="${mode}"]`);
const palette = {
  light: { page: 'rgb(205, 205, 190)', text: 'rgb(0, 0, 0)', surface: 'rgb(255, 255, 255)' },
  dark: { page: 'rgb(16, 20, 25)', text: 'rgb(230, 237, 243)', surface: 'rgb(27, 34, 43)' },
};

async function expectTheme(page, mode, system = 'light') {
  await expect(page.locator('#theme-controls')).toBeVisible();
  await expect(radio(page, mode)).toBeChecked();
  if (mode === 'auto') await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  else await expect(page.locator('html')).toHaveAttribute('data-theme', mode);
  const resolved = mode === 'auto' ? system : mode;
  const colors = palette[resolved];
  await expect(page.locator('body')).toHaveCSS('background-color', colors.page);
  await expect(page.locator('body')).toHaveCSS('color', colors.text);
  await expect(page.locator(resolved === 'dark' ? '#content' : '#cols .main')).toHaveCSS('background-color', colors.surface);
  if (resolved === 'dark') await expect(page.locator('#cols .main')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
}

async function choose(page, mode) {
  await page.mouse.move(0, 0);
  await radio(page, mode).check();
  // Keep the pointer off content rows so hover colors do not mask state fills.
  await page.mouse.move(0, 0);
}

async function switchLanguage(page, locale) {
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.locator(`#langbox a[href*="newlang=${locale}"]`).click(),
  ]);
}

async function expectHeaderFit(page, role) {
  await expect(page.locator('#langbox a')).toHaveCount(2);
  await expect(role === 'guest' ? loginButton(page) : logoutButton(page)).toBeVisible();
  if (role === 'admin') await expect(page.locator('#jumpto input[name="search"]')).toBeVisible();
  if (role !== 'guest') await expect(page.locator('#session-countdown')).not.toBeEmpty();
  const result = await page.evaluate(() => {
    const controls = document.querySelector('#theme-controls');
    const box = controls.getBoundingClientRect();
    const header = document.querySelector('#header').getBoundingClientRect();
    const main = document.querySelector('#header .main').getBoundingClientRect();
    const overlap = (other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top;
    const obstructions = Array.from(document.querySelectorAll('#langbox a, #logbox input:not([type="hidden"]), #session-countdown, #logo img'))
      .filter((element) => { const r = element.getBoundingClientRect(); return r.width && r.height && overlap(r); })
      .map((element) => element.id || element.tagName);
    const targets = Array.from(controls.querySelectorAll('.theme-icon')).map((element) => {
      const r = element.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return { width: r.width, height: r.height, reachable: !!hit && controls.contains(hit) };
    });
    return { contained: box.left >= main.left && box.right <= main.right && box.top >= header.top && box.bottom <= header.bottom,
      obstructions, targets };
  });
  expect(result.contained).toBe(true);
  expect(result.obstructions).toEqual([]);
  for (const target of result.targets) {
    expect(target.reachable).toBe(true);
    expect(target.width).toBeGreaterThanOrEqual(28);
    expect(target.height).toBeGreaterThanOrEqual(28);
  }
}

function contrastRatio(text, background) {
  const luminance = (css) => css.match(/[\d.]+/g).slice(0, 3).map(Number).map((value) => {
    const s = value / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const a = luminance(text), b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// Measure actual cascaded text and its nearest opaque backing, including inline
// PHP heading cells. Keep light's existing palette; dark must meet normal AA.
async function expectReadable(locator) {
  const pairs = await locator.evaluateAll((elements) => elements.map((element) => {
    let backing = element;
    while (backing && getComputedStyle(backing).backgroundColor === 'rgba(0, 0, 0, 0)') backing = backing.parentElement;
    return [getComputedStyle(element).color, backing ? getComputedStyle(backing).backgroundColor : 'rgb(255, 255, 255)'];
  }));
  expect(pairs.length).toBeGreaterThan(0);
  for (const [text, background] of pairs) {
    expect(contrastRatio(text, background), `${text} on ${background}`).toBeGreaterThanOrEqual(4.5);
  }
}

// One real editable control covers its boundary/focus, not decorative grids.
async function expectControlBoundary(input) {
  const colors = await input.evaluate((element) => {
    const background = (start) => {
      while (start && getComputedStyle(start).backgroundColor === 'rgba(0, 0, 0, 0)') start = start.parentElement;
      if (!start) throw new Error('Control backing unavailable');
      return getComputedStyle(start).backgroundColor;
    };
    const style = getComputedStyle(element);
    return { border: style.borderTopColor, borderStyle: style.borderTopStyle, borderWidth: parseFloat(style.borderTopWidth),
      fill: background(element), exterior: background(element.parentElement),
      outline: style.outlineColor, outlineStyle: style.outlineStyle, outlineWidth: parseFloat(style.outlineWidth),
      focusVisible: element.matches(':focus-visible') };
  });
  expect(colors.borderStyle).not.toBe('none');
  expect(colors.borderWidth).toBeGreaterThan(0);
  for (const backing of [colors.fill, colors.exterior]) {
    expect(contrastRatio(colors.border, backing), `${colors.border} on ${backing}`).toBeGreaterThanOrEqual(3);
  }
  expect(colors.focusVisible).toBe(true);
  expect(colors.outlineStyle).not.toBe('none');
  expect(colors.outlineWidth).toBeGreaterThan(0);
  expect(contrastRatio(colors.outline, colors.exterior), `${colors.outline} on ${colors.exterior}`).toBeGreaterThanOrEqual(3);
}

async function capture(page, testInfo, name, keepPointer = false) {
  if (!keepPointer) await page.mouse.move(0, 0);
  await page.screenshot({ path: testInfo.outputPath(`theme-visual-${name}.png`), fullPage: true });
}

for (const system of ['light', 'dark']) {
  test(`fresh guest Auto follows ${system} OS and live changes; explicit choices override`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: system });
    await page.goto('/');
    await expectTheme(page, 'auto', system);
    expect(await page.evaluate((key) => localStorage.getItem(key), storageKey)).toBeNull();
    const opposite = system === 'light' ? 'dark' : 'light';
    await page.emulateMedia({ colorScheme: opposite });
    await expectTheme(page, 'auto', opposite);
    await page.goto('/?page=login');
    await expect(loginButton(page)).toHaveValue('Log in');
    await expectTheme(page, 'auto', opposite);
    await choose(page, system);
    await expectTheme(page, system);
    await page.reload();
    await expectTheme(page, system);
    expect(await page.evaluate((key) => localStorage.getItem(key), storageKey)).toBe(system);
    await choose(page, 'auto');
    await expectTheme(page, 'auto', opposite);
    expect(await page.evaluate((key) => localStorage.getItem(key), storageKey)).toBeNull();
  });
}

test('invalid and inaccessible storage fall back to Auto without disabling current-page choices', async ({ browser }) => {
  for (const blocked of [false, true]) {
    const context = await browser.newContext({ colorScheme: 'dark', baseURL: test.info().project.use.baseURL || process.env.WEBUI_BASE_URL || 'http://webui.vpsadmin.test' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await context.addInitScript(({ key, deny }) => {
      if (location.hostname !== 'webui.vpsadmin.test') return;
      if (deny) Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Denied', 'SecurityError'); } });
      else localStorage.setItem(key, 'invalid-theme');
    }, { key: storageKey, deny: blocked });
    try {
      await page.goto('/?page=about');
      await expectTheme(page, 'auto', 'dark');
      await choose(page, 'light');
      await expectTheme(page, 'light');
      await choose(page, 'dark');
      await expectTheme(page, 'dark');
      await choose(page, 'auto');
      await expectTheme(page, 'auto', 'dark');
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }
});

test('same-origin tabs follow preference changes and storage clearing', async ({ page, context }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/?page=about');
  const second = await context.newPage();
  try {
    await second.emulateMedia({ colorScheme: 'dark' });
    await second.goto('/?page=about');
    await choose(page, 'light');
    await expectTheme(second, 'light');
    await choose(second, 'dark');
    await expectTheme(page, 'dark');
    await second.evaluate(() => localStorage.clear());
    await expectTheme(page, 'auto', 'dark');
  } finally { await second.close(); }
});

test('native keyboard, selected state and forced colors retain visible cues', async ({ page }) => {
  await page.goto('/?page=about');
  await expect(page.getByRole('group', { name: 'Theme', exact: true })).toBeVisible();
  for (const name of ['Automatic theme', 'Light theme', 'Dark theme']) await expect(page.getByRole('radio', { name, exact: true })).toHaveCount(1);
  await radio(page, 'auto').focus();
  await page.keyboard.press('ArrowRight');
  await expect(radio(page, 'light')).toBeFocused();
  await expectTheme(page, 'light');
  const tile = page.locator('#webui-theme-light + .theme-icon');
  await expect(tile).toHaveCSS('outline-style', 'solid');
  await expect(tile).toHaveCSS('outline-width', '2px');
  await expect(tile).not.toHaveCSS('box-shadow', 'none');
  await page.emulateMedia({ forcedColors: 'active' });
  await expect(tile).toHaveCSS('border-top-style', 'double');
  await expect(tile).toHaveCSS('border-top-width', '3px');
  await expect(tile).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('ArrowRight');
  await expect(radio(page, 'dark')).toBeFocused();
  await expect(radio(page, 'dark')).toBeChecked();
  await expect(page.locator('#webui-theme-dark + .theme-icon')).toHaveCSS('border-top-style', 'double');
});

test('guest English and Czech controls fit in both themes', async ({ page }, testInfo) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  for (const [locale, code, label] of [['en_US.utf8', 'en', 'Theme'], ['cs_CZ.utf8', 'cs', 'Vzhled']]) {
    if (code === 'cs') await switchLanguage(page, locale);
    await expect(page.locator('#content-in')).toContainText(fixtures.node.name);
    await expect(page.getByRole('group', { name: label, exact: true })).toBeVisible();
    await expect(page.getByRole('radio', { name: code === 'cs' ? 'Automatický vzhled' : 'Automatic theme', exact: true })).toHaveCount(1);
    for (const mode of ['light', 'dark']) {
      await choose(page, mode);
      await expectTheme(page, mode);
      await expectHeaderFit(page, 'guest');
      await capture(page, testInfo, `guest-${code}-${mode}-os-dark`);
    }
  }
});

test('preference survives PHP OAuth, member language and logout; real surfaces remain readable', async ({ page }, testInfo) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/?page=about');
  await choose(page, 'dark');
  await expect(page.locator('#login-theme')).toHaveValue('dark');
  await loginButton(page).click({ noWaitAfter: true });
  await expect(page).toHaveURL(/auth\.vpsadmin\.test/);
  const authorization = new URL(page.url());
  expect(authorization.searchParams.get('theme')).toBe('dark');
  expect(authorization.searchParams.get('theme_return')).toBe('1');
  await submitCredentials(page, fixtures.user.username, fixtures.user.password);
  await expect(logoutButton(page)).toBeVisible();
  // This fixture omits the extension response, as a released older provider can.
  await expectTheme(page, 'dark');
  await page.reload();
  await expectTheme(page, 'dark');
  await expectHeaderFit(page, 'member');
  await openAccountMenu(page);
  await expectReadable(page.locator('#logout .account-menu a'));
  await page.mouse.move(0, 0);
  for (const [locale, code] of [['cs_CZ.utf8', 'cs'], ['en_US.utf8', 'en']]) {
    await switchLanguage(page, locale);
    await expect(page.locator('html')).toHaveAttribute('lang', code);
    await expectTheme(page, 'dark');
  }
  for (const mode of ['light', 'dark']) {
    await choose(page, mode);
    await page.goto('/');
    await expectTheme(page, mode);
    await expect(page.locator('#content-in')).toContainText(fixtures.node.name);
    await expect(page.locator('#content-in table')).not.toHaveCount(0);
    if (mode === 'dark') await expectReadable(page.locator('#content-in th, #content-in td, #content-in td a'));
    await capture(page, testInfo, `member-overview-en-${mode}-os-light`);
    await page.goto('/?page=history');
    const form = page.locator('form[name="user-session-filter"]');
    await expect(form.locator('input[name="object"]')).toBeVisible();
    await form.locator('input[name="object"]').fill('User');
    await expect(form.locator('input[name="object"]')).toHaveValue('User');
    await expect(form.locator('input[name="details"]')).toHaveAttribute('type', 'checkbox');
    if (mode === 'dark') {
      await expectReadable(form.locator('td, input[type="text"]'));
      await page.keyboard.press('Shift+Tab');
      await expect(form.locator('input[name="user_session"]')).toBeFocused();
      await page.keyboard.press('Tab');
      const object = form.locator('input[name="object"]');
      await expect(object).toBeFocused();
      await expectControlBoundary(object);
    }
    await capture(page, testInfo, `member-form-en-${mode}-os-light`);
  }
  await logout(page, fixtures.user.username);
  await expectTheme(page, 'dark');
  for (const mode of ['light', 'dark']) {
    await choose(page, mode);
    await page.goto('/?page=login&action=callback&error=access_denied&error_description=Theme+fixture+denied&theme=auto');
    await expect(page.locator('#perex')).toContainText('Theme fixture denied');
    await expectTheme(page, mode);
    if (mode === 'dark') await expectReadable(page.locator('#perex h1, #perex p'));
  }
});

test('admin header search, session countdown and account menu fit both themes', async ({ page }, testInfo) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await login(page, fixtures.admin);
  await page.goto('/');
  await expect(page.locator('#content-in')).toContainText(fixtures.node.name);
  for (const mode of ['light', 'dark']) {
    await choose(page, mode);
    await expectTheme(page, mode);
    await expectHeaderFit(page, 'admin');
    await openAccountMenu(page);
    if (mode === 'dark') await expectReadable(page.locator('#logout .account-menu a'));
    await page.mouse.move(0, 0);
    await expect(page.locator('#logout .account-menu')).toBeHidden();
    await capture(page, testInfo, `admin-header-en-${mode}-os-light`);
  }
  await page.mouse.move(0, 0);
  await logout(page, fixtures.admin.username);
});

test('no-JS Auto uses dark OS while print of explicit Dark remains light', async ({ browser, page }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, colorScheme: 'dark', baseURL: process.env.WEBUI_BASE_URL || 'http://webui.vpsadmin.test' });
  try {
    const noJs = await context.newPage();
    await noJs.goto('/?page=about');
    await expect(noJs.locator('body')).toHaveCSS('background-color', palette.dark.page);
    await expect(noJs.locator('#theme-controls')).toBeHidden();
    await expect(noJs.locator('#login-theme')).toHaveValue('auto');
    await expect(loginButton(noJs)).toBeVisible();
    await expect(noJs.locator('#langbox a')).toHaveCount(2);
  } finally { await context.close(); }
  await page.goto('/?page=about');
  await choose(page, 'dark');
  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('#theme-controls')).toBeHidden();
  await expect(page.locator('body')).toHaveCSS('color', 'rgb(0, 0, 0)');
  expect(await page.locator('html').evaluate((element) => getComputedStyle(element).getPropertyValue('--vpsadmin-surface'))).toBe('');
});
