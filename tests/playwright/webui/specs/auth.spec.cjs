const { test, expect } = require('@playwright/test');

const { readFixtures } = require('../lib/fixtures.cjs');
const { mockJourney } = require('../lib/mock-journey.cjs');
const {
  accountMenuLink,
  clickAccountMenuLink,
  login,
  loginButton,
  logout,
  logoutButton,
  navLink,
  openAccountMenu,
  openWebuiLogin,
  submitCredentials,
} = require('../lib/pages/auth.cjs');

const fixtures = readFixtures();
test.describe.configure({ mode: 'serial' });
mockJourney(test, 'auth');
const webuiBaseURL = process.env.WEBUI_BASE_URL || 'http://webui.vpsadmin.test';

const languageFlag = (page, locale) =>
  page.locator(`#langbox a[href*="newlang=${encodeURIComponent(locale)}"]`);

async function expectNavLinks(page, hrefs) {
  for (const href of hrefs) {
    await expect(navLink(page, href)).toBeVisible();
  }
}

async function expectAppearanceFooter(page) {
  const controls = page.locator('.appearance-controls');
  await expect(controls).toBeVisible();
  expect(await controls.locator('input').evaluateAll((inputs) => inputs.map((input) => input.value)))
    .toEqual(['auto', 'light', 'dark']);
  const placement = await controls.evaluate((element) => {
    const container = element.parentElement, brand = container.querySelector('.authentication-brand');
    return { outsideForm: !element.closest('form'), last: container.lastElementChild === element,
      brandFirst: container.firstElementChild === brand,
      afterForms: [...container.querySelectorAll('form, .authentication-help, .back-to-sign-in')]
        .every((other) => !!(other.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)) };
  });
  expect(placement).toEqual({ outsideForm: true, last: true, brandFirst: true, afterForms: true });
  // The checked native radio is one tab stop after the ordinary form/help.
  await controls.locator('input[value="auto"]').check();
  const selected = controls.locator('input:checked');
  await selected.focus();
  await page.keyboard.press('Shift+Tab');
  expect(await controls.evaluate((element) => !element.contains(document.activeElement)
    && !!(document.activeElement.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await page.keyboard.press('Tab');
  await expect(selected).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(controls.locator('input[value="light"]')).toBeChecked();
  await page.keyboard.press('ArrowRight');
  await expect(controls.locator('input[value="dark"]')).toBeChecked();
  await expect(controls.locator('input[value="dark"] + .appearance-choice')).toHaveCSS('outline-style', 'solid');
  await controls.locator('input[value="auto"]').check();
}

async function expectAuthLayoutParity(page) {
  const viewport = page.viewportSize();
  await page.emulateMedia({ colorScheme: 'dark' });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    let baseline;
    for (const mode of ['light', 'dark', 'auto']) {
      await page.locator(`.appearance-controls input[value="${mode}"]`).check();
      await page.mouse.move(0, 0);
      const metrics = await page.evaluate(() => {
        const container = document.querySelector('.card-body, main');
        const queries = ['.authentication-brand', 'form', '.appearance-controls'];
        const column = document.querySelector('.authentication-column');
        const columnBox = column && column.getBoundingClientRect();
        const cardBox = document.querySelector('.card')?.getBoundingClientRect();
        return { width: innerWidth, documentWidth: document.documentElement.scrollWidth,
          column: column && { width: columnBox.width, cap: parseFloat(getComputedStyle(column).maxWidth),
            cardContained: cardBox.left >= columnBox.left && cardBox.right <= columnBox.right },
          boxes: [container, ...queries.map((query) => container.querySelector(query))].map((element) => {
            const r = element.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, width: r.width, height: r.height };
          }) };
      });
      expect(metrics.documentWidth).toBeLessThanOrEqual(width);
      if (metrics.column) {
        expect(metrics.column.cap).toBe(416);
        expect(metrics.column.width).toBeLessThanOrEqual(Math.min(416, width));
        if (width === 1280) expect(metrics.column.width).toBe(416);
        expect(metrics.column.cardContained).toBe(true);
      }
      for (const box of metrics.boxes) {
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(width);
      }
      if (baseline) for (let i = 0; i < metrics.boxes.length; i += 1) {
        for (const key of ['left', 'top', 'width', 'height']) {
          expect(Math.abs(metrics.boxes[i][key] - baseline.boxes[i][key]), `${width}: ${i} ${key}`).toBeLessThanOrEqual(1);
        }
      }
      else baseline = metrics;
    }
  }
  await page.setViewportSize(viewport);
  await page.emulateMedia({ colorScheme: null });
  await page.locator('.appearance-controls input[value="auto"]').check();
}

test('password recovery completion opens the OAuth login form with a success alert', async ({ page }) => {
  await page.context().addCookies([{
    name: 'vpsadmin_password_recovery_completed',
    value: fixtures.passwordRecovery.completionToken,
    url: 'http://auth.vpsadmin.test',
  }]);

  await page.goto('/?page=login&action=login', { waitUntil: 'domcontentloaded' });

  await expect(page).toHaveURL(/auth\.vpsadmin\.test/);
  await expect(page.locator('.alert-success')).toContainText('Password changed.');
  await expect(page.locator('input[name="user"]')).toBeVisible();
  await expect(page.locator('input[name="password"]')).toBeVisible();
  await expectAppearanceFooter(page);
  await expectAuthLayoutParity(page);

  const completionCookies = await page.context().cookies('http://auth.vpsadmin.test');
  const completionCookieNames = completionCookies.map((cookie) => cookie.name);
  expect(completionCookieNames).not.toContain('vpsadmin_password_recovery_completed');
  expect(completionCookieNames).not.toContain('vpsadmin_password_recovery_completion_shown');
});

test('anonymous webui loads', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveTitle(/vpsAdmin/);
  await expect(loginButton(page)).toHaveValue('Log in');
});

test('anonymous webui follows browser language', async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: webuiBaseURL,
    locale: 'cs-CZ',
    extraHTTPHeaders: {
      'Accept-Language': 'cs-CZ,cs;q=0.9,en;q=0.8',
    },
  });
  const page = await context.newPage();

  try {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveAttribute('lang', 'cs');
    await expect(loginButton(page)).toHaveValue('Přihlásit se');
  } finally {
    await context.close();
  }
});

test('anonymous language flag persists selection', async ({ page }) => {
  await page.goto('/?page=about', { waitUntil: 'domcontentloaded' });

  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    languageFlag(page, 'cs_CZ.utf8').click(),
  ]);

  await expect(page).toHaveURL(/page=about/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'cs');
  await expect(loginButton(page)).toHaveValue('Přihlásit se');

  await page.goto('/?page=login', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('html')).toHaveAttribute('lang', 'cs');
  await expect(loginButton(page)).toHaveValue('Přihlásit se');
});

test('anonymous about page renders', async ({ page }) => {
  await page.goto('/?page=about', { waitUntil: 'domcontentloaded' });

  await expect(page.locator('#content')).toHaveClass('perex-only');
  await expect(page.locator('#content-in, #aside')).toHaveCount(0);

  await expect(page.locator('#perex')).toContainText('vpsAdmin');
  await expect(page.locator('#perex')).toContainText('Web-admin interface for vpsAdminOS');
});

test('anonymous log page renders news log', async ({ page }) => {
  await page.goto('/?page=log', { waitUntil: 'domcontentloaded' });

  await expect(page.locator('#content-in h1')).toContainText('Log');
  await expect(page.locator('body')).toContainText(fixtures.newsLog.message);
});

test('OAuth callback error displays authentication error', async ({ page }) => {
  await page.goto(
    '/?page=login&action=callback&error=access_denied&error_description=Denied+by+webui+test',
    { waitUntil: 'domcontentloaded' },
  );

  await expect(page.locator('#perex')).toContainText('Authentication error');
  await expect(page.locator('#perex')).toContainText('Denied by webui test');
});

test('invalid OAuth password stays on auth form', async ({ page }) => {
  await openWebuiLogin(page);
  await submitCredentials(page, fixtures.admin.username, 'wrong-password');

  await expect(page.locator('.alert-danger')).toContainText('invalid user or password');
  await expect(page.locator('input[name="user"]')).toHaveValue(fixtures.admin.username);
  await expect(page).toHaveURL(/auth\.vpsadmin\.test/);

  await page.getByRole('link', { name: 'Forgot your password?' }).click();

  await expect(page).toHaveURL(/auth\.vpsadmin\.test\/oauth2\/password-reset/);
  await expect(page.getByLabel('Login or primary email address')).toHaveValue(
    fixtures.admin.username,
  );
});

test('required password reset uses labelled account and password fields', async ({ page }) => {
  const account = fixtures.requiredPasswordReset;

  await openWebuiLogin(page, account.username);
  await submitCredentials(page, account.username, account.password);

  const alert = page.locator('.alert-primary');
  await expect(alert).toContainText('Choose a new password.');
  await expect(page.getByLabel('Login')).toHaveValue(account.username);
  await expect(page.getByLabel('Login')).toHaveAttribute('readonly', '');

  await page.emulateMedia({ colorScheme: 'light' });
  for (const mode of ['light', 'auto']) {
    await page.locator(`.appearance-controls input[value="${mode}"]`).check();
    await expect(alert).toHaveCSS('background-color', 'rgb(204, 229, 255)');
    await expect(alert).toHaveCSS('color', 'rgb(0, 64, 133)');
    await expect(alert).toHaveCSS('border-top-color', 'rgb(184, 218, 255)');
  }

  const password = page.getByLabel('New password', { exact: true });
  const confirmation = page.getByLabel('Repeat new password', { exact: true });
  await expect(password).toHaveAttribute('type', 'password');
  await expect(password).toHaveAttribute('autocomplete', 'new-password');
  await expect(confirmation).toHaveAttribute('type', 'password');
  await expect(confirmation).toHaveAttribute('autocomplete', 'new-password');

  await password.fill('required-password-one');
  await confirmation.fill('required-password-two');
  await page.locator('.input-group-append a').first().click();

  await expect(password).toHaveAttribute('type', 'text');
  await expect(confirmation).toHaveAttribute('type', 'text');
  await expect(password).toHaveValue('required-password-one');
  await expect(confirmation).toHaveValue('required-password-two');

  await page.locator('.input-group-append a').first().click();
  await password.clear();
  await confirmation.clear();
  const oauthPosts = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/_auth/oauth2/')) {
      oauthPosts.push(request);
    }
  });

  await page.locator('input[name="login_reset_password"]').click();
  await expect(password).toBeFocused();
  expect(await password.evaluate((input) => input.validity.valueMissing)).toBe(true);
  expect(await confirmation.evaluate((input) => input.validity.valueMissing)).toBe(true);
  expect(oauthPosts).toHaveLength(0);

  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('#perex')).toContainText('Authentication error');
  expect(oauthPosts).toHaveLength(1);
  expect(new URL(oauthPosts[0].url()).pathname).toBe('/_auth/oauth2/authorize');
  const posted = new URLSearchParams(oauthPosts[0].postData());
  const callback = new URL(page.url());
  expect(callback.origin).toBe(new URL(webuiBaseURL).origin);
  expect(Object.fromEntries(callback.searchParams)).toEqual({
    page: 'login', action: 'callback', error: 'access_denied', state: posted.get('state'),
  });
});

test('OAuth forgot-password link reaches the recovery form', async ({ page }) => {
  await openWebuiLogin(page);
  await expect(page).toHaveURL(/auth\.vpsadmin\.test/);
  const forgotPassword = page.getByRole('link', { name: 'Forgot your password?' });

  await expect(forgotPassword).toBeVisible();
  for (const [mode, colorScheme, dark] of [
    ['dark', 'light', true],
    ['auto', 'dark', true],
    ['light', 'dark', false],
    ['auto', 'light', false],
  ]) {
    await page.emulateMedia({ colorScheme });
    const radio = page.locator(`.appearance-controls input[value="${mode}"]`);
    await radio.check();
    await page.mouse.move(0, 0);
    await expect(page.locator('.card')).toHaveCSS('background-color', dark ? 'rgb(31, 57, 89)' : 'rgb(255, 255, 255)');
    await expect(forgotPassword).toHaveCSS('color', dark ? 'rgb(255, 225, 154)' : 'rgb(154, 69, 11)');
    if (dark) {
      await expect(forgotPassword).toHaveCSS('text-decoration-line', 'underline');
      await expect(page.locator('a.input-group-text')).toHaveCSS('color', 'rgb(138, 180, 248)');
      await radio.focus();
      await page.keyboard.press('Shift+Tab');
      await expect(forgotPassword).toBeFocused();
      await expect(forgotPassword).toHaveCSS('outline-color', 'rgb(138, 180, 248)');
    }
    await forgotPassword.hover();
    await expect(forgotPassword).toHaveCSS('color', dark ? 'rgb(255, 249, 224)' : 'rgb(154, 69, 11)');
  }
  await page.emulateMedia({ colorScheme: null });
  await forgotPassword.click();

  await expect(page).toHaveURL(/auth\.vpsadmin\.test\/oauth2\/password-reset/);
  await expect(page.getByRole('img', { name: 'vpsAdmin', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to sign in' })).toHaveCSS(
    'text-align',
    'center',
  );
  await expectAppearanceFooter(page);
  await expectAuthLayoutParity(page);

  await page.getByRole('link', { name: 'Back to sign in' }).click();

  await expect(page).toHaveURL(/auth\.vpsadmin\.test/);
  await expect(page.locator('input[name="user"]')).toBeVisible();
});

test('queryless password recovery returns to the default OAuth client', async ({ page }) => {
  await page.goto('http://auth.vpsadmin.test/oauth2/password-reset', {
    waitUntil: 'domcontentloaded',
  });

  await page.getByLabel('Login or primary email address').fill(
    `unknown-default-${Date.now()}@example.test`,
  );
  await page.getByRole('button', { name: 'Send password recovery email' }).click();

  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const backToSignIn = page.getByRole('link', { name: 'Back to sign in' });
  await expect(backToSignIn).toHaveAttribute(
    'href',
    'http://webui.vpsadmin.test/?page=login&action=login',
  );

  await backToSignIn.click();
  await expect(page).toHaveURL(/auth\.vpsadmin\.test/);
  await expect(page.locator('input[name="user"]')).toBeVisible();
});

test('password recovery form reveals and masks both new passwords', async ({ page }) => {
  await page.context().addCookies([{
    name: 'vpsadmin_password_recovery',
    value: fixtures.passwordRecovery.formToken,
    url: 'http://auth.vpsadmin.test',
  }]);

  await page.goto('http://auth.vpsadmin.test/oauth2/password-reset/password', {
    waitUntil: 'domcontentloaded',
  });

  const password = page.locator('#new-password');
  const confirmation = page.locator('#repeat-new-password');
  await expect(password).toHaveAttribute('type', 'password');
  await expect(confirmation).toHaveAttribute('type', 'password');
  await password.fill('new-password-one');
  await confirmation.fill('new-password-two');

  const showButtons = page.getByRole('button', { name: 'Show passwords' });
  await expect(showButtons).toHaveCount(2);
  await expect(showButtons.first()).toHaveAttribute('data-visible', 'false');
  await showButtons.first().click();

  await expect(password).toHaveAttribute('type', 'text');
  await expect(confirmation).toHaveAttribute('type', 'text');
  await expect(password).toHaveValue('new-password-one');
  await expect(confirmation).toHaveValue('new-password-two');

  const hideButtons = page.getByRole('button', { name: 'Hide passwords' });
  await expect(hideButtons).toHaveCount(2);
  await expect(hideButtons.first()).toHaveAttribute('data-visible', 'true');
  await hideButtons.last().click();

  await expect(password).toHaveAttribute('type', 'password');
  await expect(confirmation).toHaveAttribute('type', 'password');
  await expect(password).toHaveValue('new-password-one');
  await expect(confirmation).toHaveValue('new-password-two');
});

test('expired password recovery form offers a new link and sign-in', async ({ page }) => {
  await page.context().addCookies([{
    name: 'vpsadmin_password_recovery',
    value: fixtures.passwordRecovery.formToken,
    url: 'http://auth.vpsadmin.test',
  }]);

  await page.goto(
    'http://auth.vpsadmin.test/oauth2/password-reset/password' +
      '?client_id=vpsadmin-webui-test&ui_locales=en',
    { waitUntil: 'domcontentloaded' },
  );
  await page.locator('#new-password').fill('new-password-one');
  await page.locator('#repeat-new-password').fill('new-password-one');

  await page.context().clearCookies();
  await page.getByRole('button', { name: 'Change password' }).click();

  await expect(page.getByRole('img', { name: 'vpsAdmin', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', {
    name: 'Password recovery could not continue',
  })).toBeVisible();
  await expect(page.locator('.error')).toContainText(
    'This password recovery session is no longer valid.',
  );
  const requestNewLink = page.getByRole('link', { name: 'Request a new link' });
  await expect(requestNewLink).toBeVisible();
  await expect(requestNewLink).toHaveAttribute(
    'href',
    'http://auth.vpsadmin.test/oauth2/password-reset?client_id=vpsadmin-webui-test&ui_locales=en&theme=auto',
  );
  const backToSignIn = page.getByRole('link', { name: 'Back to sign in' });
  await expect(backToSignIn).toBeVisible();
  await expect(backToSignIn).toHaveAttribute(
    'href',
    'http://webui.vpsadmin.test/?page=login&action=login',
  );

  await requestNewLink.click();

  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to sign in' })).toBeVisible();
});

test('invalid Czech password recovery link stays on the branded page', async ({ page }) => {
  await page.goto(
    'http://auth.vpsadmin.test/oauth2/password-reset/continue' +
      '?client_id=vpsadmin-webui-test&ui_locales=cs#token=invalid-token',
    { waitUntil: 'domcontentloaded' },
  );

  await expect(page.getByRole('img', { name: 'vpsAdmin', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', {
    name: 'V obnovení hesla nejde pokračovat',
  })).toBeVisible();
  await expect(page.locator('.error')).toContainText(
    'Tento odkaz pro obnovení hesla je neplatný, vypršel nebo už byl použit.',
  );
  await expect(page.getByRole('link', { name: 'Požádat o nový odkaz' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Zpět na přihlášení' })).toBeVisible();
});

test('admin login and logout work', async ({ page }) => {
  await login(page, fixtures.admin);
  await expect(page.locator('#nav a[href="?page=cluster"]')).toBeVisible();
  await logout(page, fixtures.admin.username);
});

test('admin top-level menu shows admin pages', async ({ page }) => {
  await login(page, fixtures.admin);

  await expectNavLinks(page, [
    '?page=',
    '?page=adminm',
    '?page=adminvps',
    '?page=backup',
    '?page=nas',
    '?page=export',
    '?page=networking',
    '?page=dns',
    '?page=cluster',
    '?page=transactions',
  ]);
  await expect(navLink(page, '?page=userns')).toHaveCount(0);

  await logout(page, fixtures.admin.username);
});

test('user login and logout work', async ({ page }) => {
  await login(page, fixtures.user);
  await expect(page.locator('#nav a[href="?page=adminvps"]')).toBeVisible();
  await logout(page, fixtures.user.username);
});

test('user top-level menu shows user pages and hides cluster', async ({ page }) => {
  await login(page, fixtures.user);

  await expectNavLinks(page, [
    '?page=',
    '?page=adminm',
    '?page=adminvps',
    '?page=backup',
    '?page=nas',
    '?page=export',
    '?page=userns',
    '?page=networking',
    '?page=dns',
    '?page=transactions',
  ]);
  await expect(navLink(page, '?page=cluster')).toHaveCount(0);

  await logout(page, fixtures.user.username);
});

test('user direct access to cluster is forbidden', async ({ page }) => {
  await login(page, fixtures.user);
  await page.goto('/?page=cluster', { waitUntil: 'domcontentloaded' });

  await expect(page.locator('#perex')).toContainText('Access forbidden');
  await expect(navLink(page, '?page=cluster')).toHaveCount(0);

  await logout(page, fixtures.user.username);
});

test('switch user action logs out to OAuth form', async ({ page }) => {
  await login(page, fixtures.user);
  await clickAccountMenuLink(page, 'Switch user');

  await expect(page).toHaveURL(/auth\.vpsadmin\.test/);
  await expect(page.locator('input[name="user"]')).toBeVisible();
  await expect(page.locator('input[name="user"]')).toHaveValue('');
});

test('remembered login quick switch pre-fills OAuth username', async ({ page }) => {
  await login(page, fixtures.user);
  await logout(page, fixtures.user.username);

  await login(page, fixtures.admin);
  await openAccountMenu(page);
  await expect(accountMenuLink(page, `Switch to ${fixtures.user.username}`)).toBeVisible();
  await accountMenuLink(page, `Switch to ${fixtures.user.username}`).click();

  await expect(page).toHaveURL(/auth\.vpsadmin\.test/);
  await expect(page.locator('input[name="user"]')).toHaveValue(fixtures.user.username);
});

test('admin can drop and regain privileges', async ({ page }) => {
  await login(page, fixtures.admin);

  await page.goto(`/?page=login&action=drop_admin&next=${encodeURIComponent('/?page=cluster')}`, {
    waitUntil: 'domcontentloaded',
  });
  await expect(page.locator('#perex')).toContainText('Access forbidden');
  await expect(navLink(page, '?page=cluster')).toHaveCount(0);

  await page.goto(`/?page=login&action=regain_admin&next=${encodeURIComponent('/?page=about')}`, {
    waitUntil: 'domcontentloaded',
  });
  await expect(navLink(page, '?page=cluster')).toBeVisible();
  await expect(logoutButton(page)).toHaveValue(new RegExp(`Logout \\(${fixtures.admin.username}\\)`));

  await logout(page, fixtures.admin.username);
});

test('admin can switch into user context and regain admin', async ({ page }) => {
  await login(page, fixtures.admin);

  await page.goto(`/?page=adminm&action=edit&id=${fixtures.user.id}`, {
    waitUntil: 'domcontentloaded',
  });
  const switchForm = page.locator('form[action="?page=login&action=switch_context"]', {
    has: page.locator(`input[name="m_id"][value="${fixtures.user.id}"]`),
  }).first();
  await expect(switchForm).toBeVisible();
  await switchForm.locator('input[name="next"]').evaluate((input) => {
    input.value = '/?page=';
  });
  await switchForm.locator('input[type="image"], input[type="submit"], button[type="submit"]').first().click();
  await expect(logoutButton(page)).toHaveValue(new RegExp(`Logout \\(${fixtures.user.username}\\)`));
  await expect(navLink(page, '?page=adminvps')).toBeVisible();
  await expect(navLink(page, '?page=cluster')).toHaveCount(0);

  await page.goto(`/?page=login&action=regain_admin&next=${encodeURIComponent('/?page=about')}`, {
    waitUntil: 'domcontentloaded',
  });
  await expect(logoutButton(page)).toHaveValue(new RegExp(`Logout \\(${fixtures.admin.username}\\)`));
  await expect(navLink(page, '?page=cluster')).toBeVisible();

  await logout(page, fixtures.admin.username);
});

test('language flag updates logged-in user preference', async ({ page }) => {
  await login(page, fixtures.user);

  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    languageFlag(page, 'cs_CZ.utf8').click(),
  ]);
  await expect(page.locator('html')).toHaveAttribute('lang', 'cs');
  await expect.poll(
    () => page.evaluate(() => window.vpsAdmin.user.language),
  ).toBe('cs');

  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    languageFlag(page, 'en_US.utf8').click(),
  ]);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect.poll(
    () => page.evaluate(() => window.vpsAdmin.user.language),
  ).toBe('en');

  await logout(page, fixtures.user.username);
});
