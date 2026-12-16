const crypto = require('crypto');
const { test, expect } = require('@playwright/test');

const { readFixtures } = require('../lib/fixtures.cjs');
const { mockJourney } = require('../lib/mock-journey.cjs');
const { MockController } = require('../lib/mock-controller.cjs');
const { login, logout } = require('../lib/pages/auth.cjs');
const {
  detailValue,
  expectNotification,
  formByAction,
  submitForm,
} = require('../lib/pages/webui.cjs');
const {
  actionLink,
  changePassword,
  gotoMemberEdit,
  gotoMemberList,
  linkParam,
  memberActionUrl,
  memberRow,
  setCheckbox,
  submitAuthSettings,
  submitCurrentMemberSettings,
  submitMfaEnabled,
  submitSessionControl,
} = require('../lib/pages/users.cjs');

const fixtures = readFixtures();
mockJourney(test, 'users-self-service');
const webuiBaseURL = process.env.WEBUI_BASE_URL || 'http://webui.vpsadmin.test';

const selfServicePublicKey =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICdl1OmUwRKSkYjismjOiW46qAeMkIFwYfKNNSUaIbC6 webui-users-self-service@test';

const timeZoneTip = (page) =>
  page.locator('.webui-tip[data-webui-tip-id="time_zone_settings_v1"]');

async function withTimeZonePage(browser, timezoneId, callback) {
  const context = await browser.newContext({
    baseURL: webuiBaseURL,
    timezoneId,
  });
  const page = await context.newPage();

  try {
    await callback(page);
  } finally {
    await context.close();
  }
}

function rowWithText(page, text) {
  return page.locator('table.table-style01 tr', { hasText: text }).first();
}

function base32Decode(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = value.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  const bytes = [];

  for (const char of clean) {
    const index = alphabet.indexOf(char);

    if (index === -1) {
      throw new Error(`Invalid base32 character ${char}`);
    }

    bits += index.toString(2).padStart(5, '0');

    while (bits.length >= 8) {
      bytes.push(Number.parseInt(bits.slice(0, 8), 2));
      bits = bits.slice(8);
    }
  }

  return Buffer.from(bytes);
}

function totpCode(secret, now = Date.now()) {
  const counter = Math.floor(now / 1000 / 30);
  const buffer = Buffer.alloc(8);
  buffer.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buffer.writeUInt32BE(counter >>> 0, 4);

  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(buffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = (
    ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff)
  );

  return String(binary % 1_000_000).padStart(6, '0');
}

async function mutationCalls(page) {
  const result = await new MockController(page.request).state();
  return result.requests.filter((request) => request.path.startsWith('/v7.0/') && !['GET', 'OPTIONS'].includes(request.method)).length;
}

async function expectAdminOnlyActionHidden(page, url, forbiddenText, selector = null) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#content')).not.toContainText(forbiddenText);

  if (selector) {
    await expect(page.locator(selector)).toHaveCount(0);
  }
}

test.describe.serial('user members self-service browser coverage', () => {
  test('time zone tip can apply browser time zone', async ({ browser }) => {
    const account = fixtures.timeZoneTip.set;

    await withTimeZonePage(browser, 'Europe/Prague', async (page) => {
      await login(page, account);

      const tip = timeZoneTip(page);
      await expect(tip).toBeVisible();
      const { leftGap, rightGap } = await tip.evaluate((element) => {
        const sidebar = element.closest('.sidebar-fragments');
        const sidebarBox = sidebar.getBoundingClientRect();
        const style = getComputedStyle(sidebar);
        const contentLeft = sidebarBox.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
        const contentRight = sidebarBox.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
        const tipBox = element.getBoundingClientRect();
        return {
          leftGap: tipBox.left - contentLeft,
          rightGap: contentRight - tipBox.right,
        };
      });
      expect(Math.abs(leftGap), 'time zone tip left gap').toBeLessThanOrEqual(1);
      expect(Math.abs(rightGap), 'time zone tip right gap').toBeLessThanOrEqual(1);
      await expect(tip).toContainText('Europe/Prague');

      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
        tip.locator('button[data-webui-tip-action="use-browser-time-zone"]').click(),
      ]);
      await expect(timeZoneTip(page)).toHaveCount(0);
      await expect.poll(
        () => page.evaluate(() => window.vpsAdmin.user.timeZone),
      ).toBe('Europe/Prague');

      await gotoMemberEdit(page, account.id);
      await expect(
        formByAction(page, 'action=edit_member').locator('select[name="time_zone"]'),
      ).toHaveValue('Europe/Prague');

      await logout(page, account.username);
    });
  });

  test('time zone tip can be dismissed permanently', async ({ browser }) => {
    const account = fixtures.timeZoneTip.dismiss;

    await withTimeZonePage(browser, 'Europe/Prague', async (page) => {
      await login(page, account);

      const tip = timeZoneTip(page);
      await expect(tip).toBeVisible();
      const transactions = page.locator('#aside > .sidebar-fragments:first-child + #transactions');
      await expect(transactions).toBeVisible();
      const gap = await transactions.evaluate((card) =>
        card.getBoundingClientRect().top - card.previousElementSibling.getBoundingClientRect().bottom);
      expect(gap).toBeCloseTo(10, 0);

      await tip.locator('button[data-webui-tip-action="dismiss"]').last().click();
      await expect(tip).toBeHidden();
      await expect(tip).toHaveCount(1);
      const offset = await transactions.evaluate((card) =>
        card.getBoundingClientRect().top - document.querySelector('#content').getBoundingClientRect().top);
      expect(Math.abs(offset), 'transaction log top offset after dismissal').toBeLessThanOrEqual(1);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(timeZoneTip(page)).toHaveCount(0);

      await gotoMemberEdit(page, account.id);
      await expect(
        formByAction(page, 'action=edit_member').locator('select[name="time_zone"]'),
      ).toHaveValue('');

      await logout(page, account.username);
    });
  });

  test('time zone tip stays hidden when browser uses server default', async ({ browser }) => {
    const account = fixtures.timeZoneTip.utc;

    await withTimeZonePage(browser, 'UTC', async (page) => {
      await login(page, account);

      await expect(timeZoneTip(page)).toBeHidden();
      await gotoMemberEdit(page, account.id);
      await expect(page.getByText('The account theme is unavailable.')).toBeVisible();
      const member = formByAction(page, 'action=edit_member');
      await expect(member.locator('[name="account_theme"], [name="account_theme_baseline"]')).toHaveCount(0);
      const before = await mutationCalls(page);
      const token = await member.locator('input[name="csrf_token"]').inputValue();
      const response = await page.request.post(memberActionUrl('edit_member', account.id), {
        form: { csrf_token: token, account_theme: 'dark', account_theme_baseline: 'auto', language: '1' },
      });
      expect(await response.text()).toContain('The account theme is unavailable.');
      expect(await mutationCalls(page)).toBe(before);
      await expect(page.getByRole('radio', { name: 'Use account theme' })).toBeChecked();
      await page.getByRole('radio', { name: 'Dark theme' }).check();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await page.getByRole('radio', { name: 'Use account theme' }).check();
      await expect(page.locator('html')).not.toHaveAttribute('data-theme');
      await logout(page, account.username);
    });
  });

  test('time zone tip stays hidden when browser zone is equivalent to server default', async ({ browser }) => {
    const account = fixtures.timeZoneTip.utc;

    await withTimeZonePage(browser, 'Africa/Abidjan', async (page) => {
      await login(page, account);

      await expect(timeZoneTip(page)).toBeHidden();
      await logout(page, account.username);
    });
  });

  test('existing member Save combines profile and theme while keeping the browser override independent', async ({ page, browser }) => {
    const { id, username } = fixtures.user;
    const controller = new MockController(page.request);
    const reads = async () => (await controller.state()).requests.filter((request) => request.id === 'account-theme-2').length;
    await login(page, fixtures.user);
    const beforeProfile = await reads();
    await gotoMemberEdit(page, id);
    expect(await reads()).toBe(beforeProfile + 1);

    const editor = page.locator('form[action*="action=edit_member"]');
    await expect(editor).toHaveCount(1);
    await expect(editor.locator('input[type="submit"]')).toHaveCount(1);
    const choice = editor.getByLabel('Default theme:', { exact: true });
    const baseline = editor.locator('input[name="account_theme_baseline"]');
    await expect(editor.locator('select[name="language"]').locator('xpath=ancestor::tr/following-sibling::tr[1]')).toContainText('Default theme');
    await expect(choice.locator('xpath=ancestor::tr/following-sibling::tr[1]')).toContainText('Time zone');
    await expect(page.locator('input[name="account_theme_baseline"]')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Use account theme' })).toHaveCount(0);
    await expect(page.getByText('This browser is using its own theme setting.')).toHaveCount(0);

    const root = page.locator('html');
    const automatic = page.getByRole('radio', { name: 'Automatic theme' });
    const account = page.getByRole('radio', { name: 'Use account theme' });
    await expect(choice).toHaveValue('dark');
    await expect(baseline).toHaveValue('dark');
    await expect(account).toBeChecked();
    await expect(root).toHaveAttribute('data-theme', 'dark');

    const beforeQuickChoices = await mutationCalls(page);
    await automatic.check();
    await expect(root).not.toHaveAttribute('data-theme');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(automatic).toBeChecked();
    await expect(choice).toHaveValue('dark');
    expect(await page.evaluate(() => localStorage.getItem('vpsadmin.webui.theme'))).toBe('auto');
    expect(await mutationCalls(page)).toBe(beforeQuickChoices);

    const action = memberActionUrl('edit_member', id);
    const token = await editor.locator('input[name="csrf_token"]').inputValue();
    const settings = { csrf_token: token, m_mailer_enable: '1', language: '1',
      time_zone: 'UTC', account_theme: 'light', account_theme_baseline: 'dark' };
    const get = await page.request.get(action);
    expect(await get.text()).toContain('Invalid request');
    const otherMember = await page.request.post(memberActionUrl('edit_member', fixtures.users.secondary.id), { form: settings });
    expect(await otherMember.text()).toContain('Invalid request');
    const invalidTheme = await page.request.post(action, { form: { ...settings, account_theme: 'Light' } });
    expect(await invalidTheme.text()).toContain('Invalid input');
    const { account_theme_baseline: discarded, ...withoutBaseline } = settings;
    const invalidPair = await page.request.post(action, { form: withoutBaseline });
    expect(await invalidPair.text()).toContain('Invalid input');
    const invalidToken = await page.request.post(action, { form: { ...settings, csrf_token: 'invalid-fixture-token' } });
    expect(await invalidToken.text()).toContain('Token invalid');
    expect(await mutationCalls(page)).toBe(beforeQuickChoices);

    await editor.locator('select[name="time_zone"]').selectOption('UTC');
    await choice.selectOption('light');
    await submitForm(editor, 'Save');
    await expectNotification(page, 'User update failed');
    await expect(page.locator('#perex')).toContainText('Fixture member time zone rejected');
    await expect(choice).toHaveValue('light');
    await expect(baseline).toHaveValue('dark');
    expect(await mutationCalls(page)).toBe(beforeQuickChoices + 1);

    await submitForm(editor, 'Save');
    await expectNotification(page, 'Could not save the account theme.');
    await expect(page.locator('#perex')).toContainText('The user was successfully updated.');
    await expect(editor.locator('select[name="time_zone"]')).toHaveValue('UTC');
    await expect(choice).toHaveValue('light');
    await expect(baseline).toHaveValue('dark');
    await account.check();
    await expect(root).toHaveAttribute('data-theme', 'dark');
    await automatic.check();

    await submitForm(editor, 'Save');
    await expectNotification(page, 'User updated');
    await expect(choice).toHaveValue('light');
    await expect(baseline).toHaveValue('light');
    await expect(automatic).toBeChecked();
    await expect(root).not.toHaveAttribute('data-theme');
    await account.check();
    await expect(root).toHaveAttribute('data-theme', 'light');
    expect(await page.evaluate(() => localStorage.getItem('vpsadmin.webui.theme'))).toBeNull();
    expect(await mutationCalls(page)).toBe(beforeQuickChoices + 4);

    const noOp = await page.request.post(action, { form: settings });
    expect(await noOp.text()).toContain('User updated');
    expect(await mutationCalls(page)).toBe(beforeQuickChoices + 4);
    const stale = await page.request.post(action, {
      form: { ...settings, time_zone: '', account_theme: settings.account_theme_baseline },
    });
    expect(await stale.text()).toContain('User updated');
    expect(await mutationCalls(page)).toBe(beforeQuickChoices + 5);
    expect((await controller.state()).requests.filter(({ method, id }) => method === 'PUT' && /theme-(?:rejected|confirmed|settings|save)/.test(id)).map(({ id }) => id))
      .toEqual(['member-theme-rejected', 'member-theme-confirmed', 'theme-save-rejected', 'theme-save', 'member-stale-theme-settings']);

    const noJs = await browser.newContext({
      baseURL: webuiBaseURL, javaScriptEnabled: false, colorScheme: 'dark', storageState: await page.context().storageState(),
    });
    try {
      const freshPage = await noJs.newPage();
      await gotoMemberEdit(freshPage, id);
      await expect(freshPage.locator('#theme-controls')).toBeHidden();
      await expect(freshPage.locator('html')).toHaveAttribute('data-theme', 'light');
      await expect(formByAction(freshPage, 'action=edit_member').getByLabel('Default theme:', { exact: true })).toHaveValue('light');
    } finally { await noJs.close(); }
    await logout(page, username);
  });

  test('user member list and profile forms stay in self-service mode', async ({ page }) => {
    await login(page, fixtures.user);

    await gotoMemberList(page);
    await expect(page.locator('form[name="user-filter"]')).toHaveCount(0);
    await expect(page.locator('#content-in')).toContainText(fixtures.user.username);
    await expect(page.locator('#content-in')).not.toContainText(fixtures.users.secondary.username);
    await expect(memberRow(page, fixtures.user.id)).toBeVisible();
    await expect(actionLink(page, 'new')).toHaveCount(0);
    await expect(actionLink(page, 'delete', { id: fixtures.user.id })).toHaveCount(0);
    await expect(page.locator('img[title="Cannot delete yourself"]')).toBeVisible();

    await page.goto(memberActionUrl('edit', fixtures.users.secondary.id), {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('#content-in')).toContainText(fixtures.user.username);
    await expect(page.locator('#content-in')).not.toContainText(fixtures.users.secondary.username);
    await expect(
      formByAction(page, `action=edit_member&id=${fixtures.user.id}`),
    ).toBeVisible();

    await expect(formByAction(page, 'action=edit_personal')).toBeVisible();
    await expect(page.locator('input[name="change_reason"]')).toBeVisible();

    await submitCurrentMemberSettings(page, fixtures.user.id);
    await submitAuthSettings(page, fixtures.user.id, {
      enable_basic_auth: false,
      enable_token_auth: false,
      enable_new_login_notification: false,
    });
    await submitAuthSettings(page, fixtures.user.id, {
      enable_basic_auth: true,
      enable_token_auth: true,
      enable_new_login_notification: true,
    });
    await submitSessionControl(page, fixtures.user.id, {
      enableSingleSignOn: false,
      preferredSessionLength: 5,
      preferredLogoutAll: true,
    });
    await submitSessionControl(page, fixtures.user.id, {
      enableSingleSignOn: true,
      preferredSessionLength: 20,
      preferredLogoutAll: false,
    });
    await submitMfaEnabled(page, fixtures.user.id, true);
    await submitMfaEnabled(page, fixtures.user.id, false);

    await logout(page, fixtures.user.username);
  });

  test('user password change restores the fixture password', async ({ page }) => {
    const temporaryPassword = `webuiUserPassword2${Date.now().toString(36)}`;
    let activePassword = fixtures.user.password;

    await login(page, fixtures.user);

    try {
      await changePassword(page, fixtures.user.id, fixtures.user.password, temporaryPassword);
      activePassword = temporaryPassword;
      await changePassword(page, fixtures.user.id, temporaryPassword, fixtures.user.password);
      activePassword = fixtures.user.password;

      await page.goto(memberActionUrl('password_changes', fixtures.user.id), {
        waitUntil: 'domcontentloaded',
      });
      await expect(page.locator('#content-in')).toContainText('Password changes for');
      await expect(page.locator('table.table-style01').first().getByText('Admin', {
        exact: true,
      })).toHaveCount(0);
      const signedInChanges = page.locator('table.table-style01 tr', {
        hasText: 'Signed-in change',
      });
      await expect(
        signedInChanges.first().locator('a[href*="action=user_sessions"]'),
      ).toBeVisible();
      await expect(
        signedInChanges.nth(1).locator('a[href*="action=user_sessions"]'),
      ).toBeVisible();
      const clientDetails = signedInChanges.first().locator('xpath=following-sibling::tr[1]');
      await expect(clientDetails).toContainText('IP address:');
      await expect(clientDetails).toContainText('IP PTR:');
      await expect(clientDetails).toContainText('User agent:');
    } finally {
      if (activePassword !== fixtures.user.password) {
        await changePassword(page, fixtures.user.id, activePassword, fixtures.user.password);
      }
    }

    await logout(page, fixtures.user.username);
    await login(page, fixtures.user);
    await logout(page, fixtures.user.username);
  });

  test('user public keys can be added, edited, and deleted', async ({ page }) => {
    const label = 'Webui Self-Service Key';
    const editedLabel = 'Webui Self-Service Key Edited';

    await login(page, fixtures.user);
    await page.goto(memberActionUrl('pubkeys', fixtures.user.id), {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('#content-in')).toContainText('Public keys');
    await expect(page.locator('#content-in')).toContainText(fixtures.user.publicKey.label);

    await actionLink(page, 'pubkey_add').click();
    const addForm = formByAction(page, 'action=pubkey_add');
    const mutationsBeforeInvalidCsrf = await mutationCalls(page);
    const invalidCsrf = await page.request.post(memberActionUrl('pubkey_add', fixtures.user.id), {
      form: { csrf_token: 'invalid-fixture-token', label: 'Invalid CSRF key', key: selfServicePublicKey, auto_add: '1' },
    });
    expect(await invalidCsrf.text()).toContain('Token invalid');
    expect(await mutationCalls(page)).toBe(mutationsBeforeInvalidCsrf);

    await addForm.locator('input[name="label"]').fill('Webui Self-Service Key Rejected');
    await addForm.locator('textarea[name="key"]').fill(selfServicePublicKey);
    await setCheckbox(addForm, 'auto_add', true);
    await submitForm(addForm, 'Save');
    await expectNotification(page, 'Failed to save public key');
    await expect(page.locator('#perex')).toContainText('Fixture key rejected');
    await expect(addForm.locator('input[name="label"]')).toHaveValue('Webui Self-Service Key Rejected');
    await addForm.locator('input[name="label"]').fill(label);
    await submitForm(addForm, 'Save');
    await expectNotification(page, 'Public key saved');

    const addedRow = rowWithText(page, label);
    await expect(addedRow).toBeVisible();
    const editLink = addedRow.locator('a[href*="action=pubkey_edit"]').first();
    const pubkeyId = await linkParam(editLink, 'pubkey_id');
    await editLink.click();

    const editForm = formByAction(page, 'action=pubkey_edit');
    await editForm.locator('input[name="label"]').fill(editedLabel);
    await setCheckbox(editForm, 'auto_add', false);
    await submitForm(editForm, 'Save');
    await expectNotification(page, 'Public key updated');
    await expect(rowWithText(page, editedLabel)).toBeVisible();

    await actionLink(page, 'pubkey_del', { pubkey_id: pubkeyId }).click();
    await expectNotification(page, 'Public key deleted');
    await expect(page.locator('#content-in')).not.toContainText(editedLabel);

    await logout(page, fixtures.user.username);
  });

  test('user session, known-device, template mail, payment, and metrics pages work', async ({
    page,
  }) => {
    const session = fixtures.user.selfService.userSession;
    const knownDevice = fixtures.user.selfService.knownDevice;
    const metricPrefix = 'webui_self_service';

    await login(page, fixtures.user);

    await page.goto(
      memberActionUrl('user_sessions', fixtures.user.id, {
        list: 1,
        session_id: session.id,
        details: 1,
      }),
      { waitUntil: 'domcontentloaded' },
    );
    await expect(page.locator('form[name="user-session-filter"]').first()).toBeVisible();
    await expect(page.locator('input[name="admin"]')).toHaveCount(0);
    await expect(rowWithText(page, session.label)).toBeVisible();
    await expect(page.locator('#content-in')).toContainText('webui-playwright-self-service');

    await actionLink(page, 'user_session_edit', { user_session: session.id }).click();
    const sessionForm = formByAction(page, 'action=user_session_edit');
    await sessionForm.locator('input[name="label"]').fill(session.editedLabel);
    await submitForm(sessionForm, 'Save');
    await expectNotification(page, 'User session updated');
    await expect(rowWithText(page, session.editedLabel)).toBeVisible();

    await actionLink(page, 'user_session_close', { user_session: session.id }).click();
    await expectNotification(page, 'User session closed');
    await expect(actionLink(page, 'user_session_close', { user_session: session.id })).toHaveCount(0);

    await page.goto(memberActionUrl('known_devices', fixtures.user.id, { limit: 5, details: 1 }), {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('form[name="known-device-filter"]').first()).toBeVisible();
    await expect(page.locator('#content-in')).toContainText(knownDevice.ip);
    await expect(page.locator('#content-in')).toContainText(knownDevice.ptr);
    await actionLink(page, 'known_device_del', { dev: knownDevice.id }).click();
    await expectNotification(page, 'Known login device deleted');
    await expect(page.locator('#content-in')).not.toContainText(knownDevice.ip);

    await gotoMemberEdit(page, fixtures.user.id);
    await actionLink(page, 'template_recipients').click();
    await expect(page.locator('#content-in')).toContainText('Recipients by e-mail type');
    const templateForm = formByAction(page, 'action=template_recipients');
    await expect(templateForm.locator('textarea[name^="to["]').first()).toBeVisible();
    await submitForm(templateForm, 'Save');
    await expectNotification(page, 'Template e-mails updated');

    await gotoMemberEdit(page, fixtures.user.id);
    await actionLink(page, 'payment_instructions').click();
    await expect(page.locator('#content-in h1')).toContainText('Payment instructions');
    await expect(page.locator('#content-in')).toContainText(
      fixtures.user.selfService.paymentInstructions,
    );

    await page.goto(memberActionUrl('metrics', fixtures.user.id), {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('#content-in')).toContainText('Metrics access tokens');
    await actionLink(page, 'metrics_new').click();
    const metricsForm = formByAction(page, 'action=metrics_new');
    await metricsForm.locator('input[name="metric_prefix"]').fill(metricPrefix);
    await submitForm(metricsForm, 'Create');
    await expect(page.locator('#content-in')).toContainText('Metrics access token');
    await expect(page.locator('#content-in')).toContainText(metricPrefix);
    await expect(page.locator('#content-in')).toContainText('/metrics?access_token=');
    const tokenId = new URL(page.url()).searchParams.get('token');

    await page.goto(memberActionUrl('metrics', fixtures.user.id), {
      waitUntil: 'domcontentloaded',
    });
    await expect(rowWithText(page, metricPrefix)).toBeVisible();
    await actionLink(page, 'metrics_show', { token: tokenId }).click();
    await expect(page.locator('#content-in')).toContainText(metricPrefix);

    await page.goto(memberActionUrl('metrics', fixtures.user.id), {
      waitUntil: 'domcontentloaded',
    });
    await actionLink(page, 'metrics_delete', { token: tokenId }).click();
    await expectNotification(page, 'Metrics access token deleted');
    await expect(page.locator('#content-in')).not.toContainText(metricPrefix);

    await logout(page, fixtures.user.username);
  });

  test('user passkey list supports visible controls and registration cancellation', async ({
    page,
  }) => {
    const credential = fixtures.user.selfService.webauthnCredential;

    await login(page, fixtures.user);
    await page.goto(memberActionUrl('webauthn_list', fixtures.user.id), {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('#content-in')).toContainText('Passkeys');
    await expect(rowWithText(page, credential.label)).toBeVisible();

    const registerForm = page.locator('form[name="webauthn_register"]');
    await expect(registerForm).toBeVisible();
    const mutationsBeforeRegistration = await mutationCalls(page);
    await submitForm(registerForm, 'Register new passkey');
    await expect(page).toHaveURL(/auth\.vpsadmin\.test\/webauthn\/registration\/new/);
    await expect(page.locator('h4')).toContainText('Register passkey into vpsAdmin');
    await page.locator('input[name="cancel"]').click();
    await expect(page).toHaveURL(/page=adminm.*action=webauthn_list/);
    await expectNotification(page, 'Failed to register passkey');
    await expect(page.locator('#perex')).toContainText('Registration cancelled.');
    expect(await mutationCalls(page)).toBe(mutationsBeforeRegistration);

    await actionLink(page, 'webauthn_edit', { cred: credential.id }).click();
    const editForm = formByAction(page, 'action=webauthn_edit');
    await editForm.locator('input[name="label"]').fill(credential.editedLabel);
    await submitForm(editForm, 'Save');
    await expectNotification(page, 'Passkey updated');
    await expect(rowWithText(page, credential.editedLabel)).toBeVisible();

    await actionLink(page, 'webauthn_toggle', { cred: credential.id, toggle: 'disable' }).click();
    await expectNotification(page, 'Passkey disabled');
    await actionLink(page, 'webauthn_toggle', { cred: credential.id, toggle: 'enable' }).click();
    await expectNotification(page, 'Passkey enabled');

    await actionLink(page, 'webauthn_del', { cred: credential.id }).click();
    const deleteForm = formByAction(page, 'action=webauthn_del');
    await setCheckbox(deleteForm, 'confirm', true);
    await submitForm(deleteForm, 'Delete');
    await expectNotification(page, 'Passkey deleted');
    await expect(page.locator('#content-in')).not.toContainText(credential.editedLabel);

    await logout(page, fixtures.user.username);
  });

  test('user TOTP device flow can add, confirm, edit, toggle, and delete', async ({
    page,
  }) => {
    const label = 'Webui Self-Service TOTP';
    const editedLabel = 'Webui Self-Service TOTP Edited';

    await login(page, fixtures.user);
    await page.goto(memberActionUrl('totp_devices', fixtures.user.id), {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('#content-in')).toContainText('TOTP devices');

    await actionLink(page, 'totp_device_add').click();
    const addForm = formByAction(page, 'action=totp_device_add');
    await addForm.locator('input[name="label"]').fill(label);
    await submitForm(addForm, 'Continue');

    await expect(page).toHaveURL(/action=totp_device_confirm/);
    const deviceId = new URL(page.url()).searchParams.get('dev');
    const secret = await detailValue(page, 'Secret key');
    const confirmForm = formByAction(page, 'action=totp_device_confirm');
    await confirmForm.locator('input[name="code"]').fill(totpCode(secret));
    await submitForm(confirmForm, 'Enable the device for two-factor authentication');
    await expectNotification(page, 'The TOTP device was configured');
    await expect(page.locator('#content-in')).toContainText('Recovery code');

    await page.goto(memberActionUrl('totp_devices', fixtures.user.id), {
      waitUntil: 'domcontentloaded',
    });
    await expect(rowWithText(page, label)).toBeVisible();

    await actionLink(page, 'totp_device_edit', { dev: deviceId }).click();
    const editForm = formByAction(page, 'action=totp_device_edit');
    await editForm.locator('input[name="label"]').fill(editedLabel);
    await submitForm(editForm, 'Save');
    await expectNotification(page, 'TOTP device updated');
    await expect(rowWithText(page, editedLabel)).toBeVisible();

    await actionLink(page, 'totp_device_toggle', { dev: deviceId, toggle: 'disable' }).click();
    await expectNotification(page, 'TOTP device disabled');
    await actionLink(page, 'totp_device_toggle', { dev: deviceId, toggle: 'enable' }).click();
    await expectNotification(page, 'TOTP device enabled');

    await actionLink(page, 'totp_device_del', { dev: deviceId }).click();
    const deleteForm = formByAction(page, 'action=totp_device_del');
    await setCheckbox(deleteForm, 'confirm', true);
    await submitForm(deleteForm, 'Delete');
    await expectNotification(page, 'TOTP device deleted');
    await expect(page.locator('#content-in')).not.toContainText(editedLabel);
    await submitMfaEnabled(page, fixtures.user.id, false);

    await logout(page, fixtures.user.username);
  });

  test('user cannot access admin-only member and payment actions', async ({ page }) => {
    await login(page, fixtures.user);

    await gotoMemberList(page);
    await expect(actionLink(page, 'new')).toHaveCount(0);
    await expect(actionLink(page, 'incoming_payments')).toHaveCount(0);
    await expect(actionLink(page, 'payments_history')).toHaveCount(0);
    await expect(actionLink(page, 'payments_overview')).toHaveCount(0);
    await expect(actionLink(page, 'estimate_income')).toHaveCount(0);

    const mutationsBeforeForbidden = await mutationCalls(page);
    await expectAdminOnlyActionHidden(
      page,
      '/?page=adminm&section=members&action=new',
      'Add a member',
      'input[name="m_nick"]',
    );
    await expectAdminOnlyActionHidden(
      page,
      memberActionUrl('delete', fixtures.user.id),
      'Delete member',
      'form[action*="action=delete2"]',
    );
    await expectAdminOnlyActionHidden(
      page,
      memberActionUrl('payset', fixtures.user.id),
      'User payments',
      'form[action*="action=payset2"]',
    );
    await expectAdminOnlyActionHidden(
      page,
      memberActionUrl('incoming_payments', fixtures.user.id),
      'Incoming payments',
      'form[action*="action=incoming_payments"]',
    );
    await expectAdminOnlyActionHidden(
      page,
      memberActionUrl('payments_history', fixtures.user.id),
      'Payment history',
      'form[action*="action=payments_history"]',
    );
    await expectAdminOnlyActionHidden(
      page,
      memberActionUrl('payments_overview', fixtures.user.id),
      'Payments overview',
    );
    await expectAdminOnlyActionHidden(
      page,
      memberActionUrl('estimate_income', fixtures.user.id),
      'Estimate income',
      'input[name="y"]',
    );
    await expectAdminOnlyActionHidden(
      page,
      memberActionUrl('resource_packages_add', fixtures.user.id),
      'Add cluster resource package',
      'form[action*="action=resource_packages_add"]',
    );

    await page.goto(memberActionUrl('cluster_resources', fixtures.users.secondary.id), {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('#perex')).toContainText(/Access denied|Action failed/);
    expect(await mutationCalls(page)).toBe(mutationsBeforeForbidden);

    await logout(page, fixtures.user.username);
  });
});
