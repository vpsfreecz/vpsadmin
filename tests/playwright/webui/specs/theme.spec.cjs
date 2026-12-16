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
  light: { page: 'rgb(205, 205, 190)', text: 'rgb(0, 0, 0)', surface: 'rgb(255, 255, 255)', link: 'rgb(41, 152, 255)' },
  dark: { page: 'rgb(10, 18, 32)', text: 'rgb(248, 250, 252)', surface: 'rgb(27, 50, 76)', muted: 'rgb(208, 219, 232)' },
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
  await expect(page.locator('#content')).toHaveCSS('background-color', colors.surface);
  await expect(page.locator('#content')).toHaveCSS('border-radius', '4px');
  await expect(page.locator('#cols .main')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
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
      obstructions, targets,
      flagCenters: Array.from(document.querySelectorAll('#langbox ul > li img')).map((image) => {
        const r = image.getBoundingClientRect();
        return Math.abs(r.top + r.height / 2 - (box.top + box.height / 2));
      }) };
  });
  expect(result.contained).toBe(true);
  expect(result.obstructions).toEqual([]);
  expect(result.flagCenters).toHaveLength(2);
  for (const offset of result.flagCenters) expect(offset).toBeLessThanOrEqual(1);
  for (const target of result.targets) {
    expect(target.reachable).toBe(true);
    expect(target.width).toBeGreaterThanOrEqual(32);
    expect(target.height).toBeGreaterThanOrEqual(32);
  }
}

async function expectActiveTab(page, dark) {
  const active = page.locator('#nav li#nav-active a');
  for (const hover of [false, true]) {
    if (hover) await active.hover();
    await expect(active).toHaveCSS('background-color', dark ? 'rgba(0, 0, 0, 0)' : 'rgb(150, 150, 120)');
    await expect(active).toHaveCSS('background-image', dark
      ? 'linear-gradient(rgba(0, 0, 0, 0) 1px, rgb(51, 84, 113) 1px)' : 'none');
    await expect(active).toHaveCSS('color', dark ? palette.dark.text : 'rgb(255, 255, 255)');
    await expect(active).toHaveCSS('box-shadow', dark ? 'rgb(255, 225, 154) 0px -3px 0px 0px inset' : 'none');
  }
  await page.mouse.move(0, 0);
}

async function expectChrome(page, dark) {
  const nav = page.locator('#nav'), footer = page.locator('#footer');
  await expect(footer).toHaveCSS('padding-top', '15px');
  await expect(footer).toHaveCSS('padding-bottom', '15px');
  await expect(page.locator('#header')).toHaveCSS('background-color', dark ? 'rgb(13, 25, 43)' : 'rgb(31, 31, 31)');
  await expect(nav).toHaveCSS('background-color', dark ? 'rgb(23, 42, 67)' : 'rgb(0, 76, 142)');
  await expect(footer).toHaveCSS('background-color', dark ? 'rgb(13, 25, 43)' : 'rgb(79, 79, 79)');
  const revision = page.locator('#slogan a');
  const link = page.locator('#nav li:not(#nav-active) a').first();
  if (!dark) {
    await expect(footer.locator('a').first()).toHaveCSS('color', 'rgb(191, 191, 191)');
    if (await revision.count()) {
      await expect(revision).toHaveCSS('color', palette.light.link);
      await revision.hover();
      await expect(revision).toHaveCSS('color', 'rgb(124, 124, 96)');
    }
    await link.hover();
    await expect(link).toHaveCSS('background-color', 'rgb(0, 138, 190)');
    await page.mouse.move(0, 0);
    return;
  }
  await expectReadable(footer.locator('a'));
  if (await revision.count()) {
    await expectReadable(revision);
    await revision.hover();
    await expectReadable(revision);
  } else {
    await expectReadable(page.locator('#slogan'));
  }
  await expect(page.locator('#logo')).toHaveCSS('border-bottom-color', 'rgba(0, 0, 0, 0)');
  await expect(page.locator('#logo')).toHaveCSS('border-bottom-width', '1px');
  const band = await nav.evaluate((element) => getComputedStyle(element).boxShadow);
  expect(band.match(/inset/g)).toHaveLength(2);
  expect(band).toContain('rgb(113, 134, 162)');
  await expect(link).toHaveCSS('border-left-color', 'rgba(0, 0, 0, 0)');
  await expect(link).toHaveCSS('text-decoration-line', 'none');
  await expect(link).toHaveCSS('color', palette.dark.muted);
  await expect(link).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(link).toHaveCSS('box-shadow', 'none');
  await link.hover();
  await expect(link).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(link).toHaveCSS('box-shadow', 'none');
  await expect(nav).toHaveCSS('box-shadow', band);
  await expect(link).toHaveCSS('color', palette.dark.text);
  await page.mouse.move(0, 0);
  await expect(footer.locator('a').first()).toHaveCSS('color', palette.dark.muted);
}

async function expectPerexOnly(page) {
  await expect(page.locator('#content')).toHaveClass('perex-only');
  await expect(page.locator('#content-in, #aside')).toHaveCount(0);
  await expect(page.locator('#perex > h1')).toBeVisible();
  await expect(page.locator('#perex > p')).toContainText('vpsAdminOS');
  await expect(page.locator('#perex')).toHaveCSS('margin-bottom', '0px');
  await expect(page.locator('#perex')).toHaveCSS('border-bottom-width', '0px');
  for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
    await expect(page.locator('#perex')).toHaveCSS(`border-${corner}-radius`, '3px');
  }
  const layout = await page.locator('#content').evaluate((element) => {
    const content = element.getBoundingClientRect();
    const perex = element.querySelector('#perex').getBoundingClientRect();
    return { width: content.width, closure: content.bottom - perex.bottom };
  });
  expect(Math.abs(layout.width - 838)).toBeLessThanOrEqual(1);
  expect(Math.abs(layout.closure)).toBeLessThanOrEqual(1);
}

// Exercise the actual logged-in PHP menu without activating any account action.
async function expectAccountMenu(page, username, dark, code = 'en') {
  const submit = logoutButton(page), menu = page.locator('#logout .account-menu');
  await expect(submit).toHaveValue(`${code === 'cs' ? 'Odhlásit' : 'Logout'} (${username})`);
  await expect(page.locator('#logout > input[name="csrf_token"]')).toHaveAttribute('type', 'hidden');
  const icon = page.locator('#logout > svg.logout-chevron');
  await expect(icon).toBeVisible();
  await expect(icon).toHaveAttribute('aria-hidden', 'true');
  await expect(icon).toHaveAttribute('focusable', 'false');
  await expect(icon).toHaveCSS('pointer-events', 'none');
  await page.mouse.move(0, 0);
  await submit.focus();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(menu.locator('a').first()).toBeFocused();
  await menu.locator('a').first().blur();
  await expect(menu).toBeHidden();
  await openAccountMenu(page);
  await expect(menu).toHaveCSS('list-style-type', 'none');
  await expect(menu).toHaveCSS('border-radius', '4px');
  if (dark) {
    await expectReadable(menu.locator('a'));
    await expectReadable(submit);
  } else {
    await expect(menu.locator('a').first()).toHaveCSS('color', palette.light.link);
  }
  await expect(menu.locator('li').last()).toHaveCSS('border-bottom-width', '0px');
  const geometry = await page.locator('#logout').evaluate((element) => {
    const input = element.querySelector('input[type="submit"]'), button = input.getBoundingClientRect();
    const menuBox = element.querySelector('.account-menu').getBoundingClientRect();
    const svg = element.querySelector('svg').getBoundingClientRect();
    return { width: menuBox.width, height: menuBox.height, inputWidth: button.width, inputHeight: button.height,
      iconWidth: svg.width, iconHeight: svg.height,
      iconContained: svg.left >= button.left && svg.right <= button.right && svg.top >= button.top && svg.bottom <= button.bottom,
      submitReachable: document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2) === input,
      links: [...element.querySelectorAll('.account-menu > li > a')].map((link) => {
        const r = link.getBoundingClientRect(), style = getComputedStyle(link);
        return { display: style.display, contained: r.left >= menuBox.left && r.right <= menuBox.right,
          reachable: link.contains(document.elementFromPoint(r.right - 2, r.top + r.height / 2)) };
      }) };
  });
  expect(geometry.iconWidth).toBe(12);
  expect(geometry.iconHeight).toBe(12);
  expect(geometry.iconContained).toBe(true);
  expect(geometry.submitReachable).toBe(true);
  expect(geometry.links.length).toBeGreaterThan(0);
  for (const link of geometry.links) expect(link).toEqual({ display: 'block', contained: true, reachable: true });
  await page.mouse.move(0, 0);
  await expect(menu).toBeHidden();
  return [geometry.width, geometry.height, geometry.inputWidth, geometry.inputHeight];
}

// Compare the same live content through each theme; color changes must not
// move the menu or enlarge its ordinary table/form geometry.
async function expectGeometryParity(page, cellSelector) {
  await page.emulateMedia({ colorScheme: 'dark' });
  let baseline;
  for (const mode of ['light', 'dark', 'auto']) {
    await choose(page, mode);
    await expectTheme(page, mode, 'dark');
    await expectChrome(page, mode !== 'light');
    await expect(page.locator('#content-in')).toHaveCSS('padding', '14px');
    await expect(page.locator('#aside')).toHaveCSS('padding', '0px');
    const log = page.locator('#aside > #transactions');
    if (await log.count()) {
      await expect(log).toHaveCSS('padding', '0px');
      await expect(log.locator('h3')).toHaveCSS('padding', '12px 25px 12px 10px');
    }
    const metrics = await page.evaluate((selector) => {
      const box = (query) => document.querySelector(query).getBoundingClientRect();
      const header = box('#header'), nav = box('#nav'), anchor = box('#nav a');
      const content = box('#content'), aside = box('#aside');
      const result = { headerBottom: header.bottom, navTop: nav.top,
        anchorTop: anchor.top, anchorHeight: anchor.height,
        wrapperWidth: box('#cols .main').width, contentWidth: content.width,
        asideWidth: aside.width, gap: aside.left - content.right };
      if (selector) {
        const cell = document.querySelector(selector), style = getComputedStyle(cell);
        Object.assign(result, { font: style.fontFamily, fontSize: parseFloat(style.fontSize),
          paddingTop: parseFloat(style.paddingTop), paddingBottom: parseFloat(style.paddingBottom),
          paddingLeft: parseFloat(style.paddingLeft), paddingRight: parseFloat(style.paddingRight),
          cellHeight: cell.getBoundingClientRect().height });
      }
      return result;
    }, cellSelector);
    for (const [key, value] of Object.entries({ wrapperWidth: 1150, contentWidth: 838, asideWidth: 300, gap: 12 })) {
      expect(Math.abs(metrics[key] - value), `${mode}: ${key}`).toBeLessThanOrEqual(1);
    }
    if (baseline) {
      for (const [key, value] of Object.entries(baseline)) {
        if (typeof value === 'number') expect(Math.abs(metrics[key] - value), `${mode}: ${key}`).toBeLessThanOrEqual(1);
        else expect(metrics[key]).toBe(value);
      }
    } else baseline = metrics;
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
// PHP heading cells and rows whose cells are transparent.
async function textColors(locator) {
  return locator.evaluateAll((elements) => elements.map((element) => {
    let backing = element;
    while (backing && getComputedStyle(backing).backgroundColor === 'rgba(0, 0, 0, 0)') backing = backing.parentElement;
    if (!backing) throw new Error('Text backing unavailable');
    return { text: getComputedStyle(element).color, background: getComputedStyle(backing).backgroundColor };
  }));
}

async function expectReadable(locator) {
  const pairs = await textColors(locator);
  expect(pairs.length).toBeGreaterThan(0);
  for (const { text, background } of pairs) {
    expect(contrastRatio(text, background), `${text} on ${background}`).toBeGreaterThanOrEqual(4.5);
  }
}

async function expectRowContrast(page, form) {
  const [regular] = await textColors(form.locator('tr:has(input[name="user_session"]) td:first-child'));
  const label = form.locator('tr:has(input[name="object"]) td:first-child');
  const [stripe] = await textColors(label);
  await label.hover();
  const [hover] = await textColors(label);
  expect(contrastRatio(hover.text, hover.background)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(regular.background, stripe.background)).toBeGreaterThanOrEqual(1.2);
  expect(contrastRatio(stripe.background, hover.background)).toBeGreaterThanOrEqual(1.2);
  await page.mouse.move(0, 0);
}

// Check the focused control against both its own fill and its surrounding row.
async function expectControlBoundary(input) {
  const colors = await input.evaluate((element) => {
    const background = (start) => {
      while (start && getComputedStyle(start).backgroundColor === 'rgba(0, 0, 0, 0)') start = start.parentElement;
      if (!start) throw new Error('Control backing unavailable');
      return getComputedStyle(start).backgroundColor;
    };
    const style = getComputedStyle(element);
    return { border: style.borderTopColor, borderStyle: style.borderStyle, borderWidth: parseFloat(style.borderTopWidth),
      fill: background(element), exterior: background(element.parentElement),
      outline: style.outlineColor, outlineStyle: style.outlineStyle, outlineWidth: parseFloat(style.outlineWidth),
      focusVisible: element.matches(':focus-visible') };
  });
  expect(colors.borderStyle).toBe('solid');
  expect(colors.borderWidth).toBeGreaterThan(0);
  for (const backing of [colors.fill, colors.exterior]) {
    expect(contrastRatio(colors.border, backing), `${colors.border} on ${backing}`).toBeGreaterThanOrEqual(3);
  }
  expect(colors.focusVisible).toBe(true);
  expect(colors.outlineStyle).not.toBe('none');
  expect(colors.outlineWidth).toBeGreaterThan(0);
  expect(contrastRatio(colors.outline, colors.exterior), `${colors.outline} on ${colors.exterior}`).toBeGreaterThanOrEqual(3);
  return colors.fill;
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
    await expectActiveTab(page, system === 'dark');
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
      await expectPerexOnly(page);
      await expectChrome(page, true);
      await choose(page, 'light');
      await expectTheme(page, 'light');
      await expectPerexOnly(page);
      await expectChrome(page, false);
      await choose(page, 'dark');
      await expectTheme(page, 'dark');
      await expectPerexOnly(page);
      await expectChrome(page, true);
      await choose(page, 'auto');
      await expectTheme(page, 'auto', 'dark');
      await expectPerexOnly(page);
      await expectChrome(page, true);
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
    await expect(radio(page, 'account')).toHaveCount(0);
    if (code === 'en') await expectGeometryParity(page, '#content-in table td');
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
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.getByRole('radio', { name: code === 'cs' ? 'Podle nastavení účtu' : 'Use account theme' })).toHaveCount(1);
    // This older API exposes no settings resource. Clearing still follows Auto.
    await choose(page, 'account');
    await expect(radio(page, 'account')).toBeChecked();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme');
    await expectHeaderFit(page, 'member');
    let menuBaseline;
    for (const mode of ['light', 'dark', 'auto']) {
      await choose(page, mode);
      await expectTheme(page, mode, 'dark');
      await expectHeaderFit(page, 'member');
      const geometry = await expectAccountMenu(page, fixtures.user.username, mode !== 'light', code);
      if (menuBaseline) expect(geometry).toEqual(menuBaseline);
      else menuBaseline = geometry;
    }
  }
  await page.emulateMedia({ colorScheme: 'light' });
  for (const mode of ['light', 'dark']) {
    await choose(page, mode);
    await page.goto('/');
    await expectTheme(page, mode);
    await expectActiveTab(page, mode === 'dark');
    await expect(page.locator('#content-in')).toContainText(fixtures.node.name);
    await expect(page.locator('#content-in table')).not.toHaveCount(0);
    if (mode === 'dark') {
      await expectReadable(page.locator('#content-in th, #content-in td, #content-in td a'));
      await expectReadable(page.locator('#l_form a[data-vpsadmin-doc-id="member.edit-profile"]'));
      await expectReadable(page.locator('#aside .sidebar-menu a'));
      // Hover the row away from the link before targeting the link itself.
      const cell = page.locator('#notice_board td:has(a[href="?page=log"])');
      const link = cell.locator('a');
      await cell.hover();
      const [normal] = await textColors(link);
      expect(normal.background).toBe('rgb(51, 84, 113)');
      expect(normal.text).toBe('rgb(255, 225, 154)');
      expect(contrastRatio(normal.text, normal.background)).toBeGreaterThanOrEqual(6);
      await link.hover();
      const [hover] = await textColors(link);
      expect(hover.background).toBe(normal.background);
      expect(hover.text).toBe('rgb(255, 249, 224)');
      expect(contrastRatio(hover.text, hover.background)).toBeGreaterThanOrEqual(7);
      await page.mouse.move(0, 0);
    } else {
      await expect(page.locator('#notice_board th').first()).toHaveCSS('background-color', 'rgb(94, 175, 255)');
      await expect(page.locator('#aside .sidebar-menu a').first()).toHaveCSS('color', palette.light.link);
    }
    await expect(page.locator('#aside > .sidebar-menu-title').first()).toHaveCSS('border-radius', '4px 4px 0px 0px');
    await expect(page.locator('#aside > .sidebar-menu').first()).toHaveCSS('border-top-left-radius', '0px');
    await capture(page, testInfo, `member-overview-en-${mode}-os-light`);
    await page.goto('/?page=history');
    const form = page.locator('form[name="user-session-filter"]');
    const object = form.locator('input[name="object"]');
    await expect(object).toBeVisible();
    await expect(object).toHaveCSS('padding', '2px 4px');
    await expect(object).toHaveCSS('border-style', mode === 'dark' ? 'solid' : 'inset');
    await expect(form.locator('input[type="submit"]')).toHaveCSS('padding', '2px 6px');
    await expect(form.locator('input[name="details"]')).toHaveCSS('padding', '0px');
    await object.fill('User');
    await expect(object).toHaveValue('User');
    await expect(form.locator('input[name="details"]')).toHaveAttribute('type', 'checkbox');
    if (mode === 'dark') {
      await expectReadable(form.locator('td, input[type="text"], input[type="submit"]'));
      await page.keyboard.press('Shift+Tab');
      await expect(form.locator('input[name="user_session"]')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(object).toBeFocused();
      await expectControlBoundary(object);
      await expectRowContrast(page, form);
    }
    await capture(page, testInfo, `member-form-en-${mode}-os-light`);
    const submit = form.locator('input[type="submit"]');
    if (mode === 'dark') {
      await submit.focus();
      const fill = await expectControlBoundary(submit);
      await submit.hover();
      expect(await expectControlBoundary(submit)).not.toBe(fill);
      await expectReadable(submit);
    } else {
      await expect(submit).toHaveCSS('background-color', 'rgb(150, 150, 120)');
      await submit.hover();
      await expect(submit).toHaveCSS('background-color', 'rgb(150, 150, 120)');
    }
  }
  await expectGeometryParity(page, 'form[name="user-session-filter"] td');
  await choose(page, 'dark');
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
  await expectGeometryParity(page, '#content-in table td');
  let menuBaseline;
  for (const mode of ['light', 'dark', 'auto']) {
    await choose(page, mode);
    await expectTheme(page, mode, 'dark');
    await expectHeaderFit(page, 'admin');
    if (mode !== 'light') await expectReadable(page.locator('#notice_board th a'));
    const geometry = await expectAccountMenu(page, fixtures.admin.username, mode !== 'light');
    if (menuBaseline) expect(geometry).toEqual(menuBaseline);
    else menuBaseline = geometry;
    if (mode !== 'auto') await capture(page, testInfo, `admin-header-en-${mode}-os-dark`);
  }
  await page.mouse.move(0, 0);
  await logout(page, fixtures.admin.username);
});

test('no-JS Auto uses dark OS while print of explicit Dark remains light', async ({ browser, page }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, colorScheme: 'dark', locale: 'cs-CZ', baseURL: process.env.WEBUI_BASE_URL || 'http://webui.vpsadmin.test' });
  try {
    const noJs = await context.newPage();
    await noJs.goto('/?page=about');
    await expect(noJs.locator('body')).toHaveCSS('background-color', palette.dark.page);
    await expect(noJs.locator('html')).toHaveAttribute('lang', 'cs');
    await expectPerexOnly(noJs);
    await expectChrome(noJs, true);
    await expect(noJs.locator('#theme-controls')).toBeHidden();
    await expect(noJs.locator('#login-theme')).toHaveValue('auto');
    await expect(loginButton(noJs)).toBeVisible();
    await expect(noJs.locator('#langbox a')).toHaveCount(2);
  } finally { await context.close(); }
  await page.goto('/?page=about');
  await choose(page, 'dark');
  await expectPerexOnly(page);
  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('#content-in, #aside')).toHaveCount(0);
  await expect(page.locator('#perex > h1')).toBeVisible();
  await expect(page.locator('#perex > p')).toContainText('vpsAdminOS');
  await expect(page.locator('#theme-controls')).toBeHidden();
  await expect(page.locator('body')).toHaveCSS('color', 'rgb(0, 0, 0)');
  expect(await page.locator('html').evaluate((element) => getComputedStyle(element).getPropertyValue('--vpsadmin-surface'))).toBe('');
});
