const { expect } = require('@playwright/test');

const loginButton = (page) =>
  page.locator('form[action="?page=login&action=login"] input[type="submit"]');

const logoutButton = (page) =>
  page.locator('form[action="?page=login&action=logout"] input[type="submit"]');

const navLink = (page, href) => page.locator(`#nav a[href="${href}"]`);

const accountMenuLink = (page, text) =>
  page.locator('#logout .account-menu a', { hasText: text });

async function openWebuiLogin(page, user) {
  const params = user ? `?page=login&action=login&user=${encodeURIComponent(user)}` : '/';

  if (user) {
    // The mock target keeps a real PHP session. A public page establishes its
    // ordinary post-login return URI without loading unrelated domain fixtures.
    if (process.env.VPSADMIN_WEBUI_MOCK === '1') {
      await page.goto('/?page=about', { waitUntil: 'domcontentloaded' });
    }
    await page.goto(params, { waitUntil: 'domcontentloaded' });
  } else {
    await page.goto(process.env.VPSADMIN_WEBUI_MOCK === '1' ? '/?page=about' : '/', { waitUntil: 'domcontentloaded' });
    await expect(loginButton(page)).toHaveValue(/^(Log in|Přihlásit se)$/);
    await loginButton(page).click({ noWaitAfter: true });
  }

  await expect(page).toHaveURL(/auth\.vpsadmin\.test/);
  await expect(page.locator('input[name="user"]')).toBeVisible();
}

async function submitCredentials(page, username, password) {
  await page.locator('input[name="user"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="login_credentials"]').click({ noWaitAfter: true });
}

async function login(page, account) {
  await openWebuiLogin(page, account.username);
  await submitCredentials(page, account.username, account.password);
  try {
    await expect(logoutButton(page)).toHaveValue(
      new RegExp(`(?:Logout|Odhlásit) \\(${account.username}\\)`),
      { timeout: 60000 },
    );
  } catch (error) {
    const body = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '');
    throw new Error(
      [
        `Login as ${account.username} did not reach the web UI.`,
        `URL: ${page.url()}`,
        body.slice(0, 2000),
        error.message,
      ].join('\n\n'),
    );
  }
}

async function logout(page, username) {
  await expect(logoutButton(page)).toHaveValue(new RegExp(`(?:Logout|Odhlásit) \\(${username}\\)`));
  await logoutButton(page).click({ noWaitAfter: true });
  await expect(loginButton(page)).toHaveValue(/^(?:Log in|Přihlásit se)$/);
}

async function openAccountMenu(page) {
  await page.locator('#logout').hover();
  await expect(page.locator('#logout .account-menu')).toBeVisible();
}

async function clickAccountMenuLink(page, text) {
  await openAccountMenu(page);
  await accountMenuLink(page, text).click();
}

module.exports = {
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
};
