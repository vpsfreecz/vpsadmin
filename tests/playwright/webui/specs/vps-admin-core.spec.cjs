const { test, expect } = require('@playwright/test');

const { readFixtures } = require('../lib/fixtures.cjs');
const { mockJourney } = require('../lib/mock-journey.cjs');
const { login, logout } = require('../lib/pages/auth.cjs');
const {
  expectNotification,
  formByAction,
  gotoVpsDetail,
  submitForm,
  waitForVpsStatus,
  waitForVpsTransactionsSettled,
} = require('../lib/pages/webui.cjs');
const {
  createAdminVps,
  disableAdminNetwork,
  enableAdminNetwork,
  runDetailAction,
  setAdminAutostartPriority,
  setAdminMapMode,
  setAdminObjectState,
  submitAdminNetworkInterface,
  submitAdminResources,
  vpsListRow,
} = require('../lib/pages/vps.cjs');

const fixtures = readFixtures();
test.describe.configure({ mode: 'serial' });
mockJourney(test, 'vps-admin-core');
const smallResources = {
  diskspace: 1024,
};

function hostname(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function futureDateTime(days) {
  const date = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const pad = (value) => String(value).padStart(2, '0');

  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('-') + ' 00:00:00';
}

function adminCreateOptions(options = {}) {
  return {
    nodeId: fixtures.node.id,
    userId: fixtures.user.id,
    ...options,
    resources: {
      ...smallResources,
      ...(options.resources || {}),
    },
  };
}

function listDataRows(page) {
  return page.locator('table.table-style01 tr', {
    has: page.locator('a[href*="action=info&veid="]'),
  });
}

async function submitAdminListFilters(page, filters = {}) {
  await page.goto('/?page=adminvps&action=list', { waitUntil: 'domcontentloaded' });

  const form = page.locator('form[name="vps-filter"]', {
    has: page.locator('input[name="user"]'),
  });
  await expect(form).toBeVisible();

  if (filters.limit !== undefined) {
    await form.locator('input[name="limit"]').fill(String(filters.limit));
  }
  if (filters.fromId !== undefined) {
    await form.locator('input[name="from_id"]').fill(String(filters.fromId));
  }
  if (filters.userId !== undefined) {
    await form.locator('input[name="user"]').fill(String(filters.userId));
  }
  if (filters.nodeId !== undefined) {
    await form.locator('select[name="node"]').selectOption(String(filters.nodeId));
  }
  if (filters.locationId !== undefined) {
    await form.locator('select[name="location"]').selectOption(String(filters.locationId));
  }
  if (filters.environmentId !== undefined) {
    await form.locator('select[name="environment"]').selectOption(String(filters.environmentId));
  }
  if (filters.objectState !== undefined) {
    await form.locator('select[name="object_state"]').selectOption(String(filters.objectState));
  }
  if (filters.userNamespaceMapId !== undefined) {
    await form.locator('input[name="user_namespace_map"]').fill(String(filters.userNamespaceMapId));
  }

  await submitForm(form, 'Show');
  await expect(page).toHaveURL(/page=adminvps.*action=list/);
}

async function expectAdminRowActionLinks(page, vpsId) {
  const row = vpsListRow(page, vpsId);

  await expect(row.locator(`a[href*="run=restart"][href*="veid=${vpsId}"]`)).toBeVisible();
  await expect(row.locator(`a[href*="run=stop"][href*="veid=${vpsId}"]`)).toBeVisible();
  await expect(row.locator(`a[href*="page=cluster"][href*="type=vps"][href*="obj_id=${vpsId}"]`)).toBeVisible();
  await expect(row.locator(`a[href*="action=migrate-step-1"][href*="veid=${vpsId}"]`)).toBeVisible();
  await expect(row.locator(`a[href*="action=delete"][href*="veid=${vpsId}"]`)).toBeVisible();
}

async function openAdminVpsListAround(page, vpsId, filters = {}) {
  await submitAdminListFilters(page, {
    fromId: vpsId - 1,
    limit: 1,
    userId: fixtures.user.id,
    ...filters,
  });
}

async function withoutDialogs(page, callback) {
  const dialogs = [];
  const handler = async (dialog) => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    await dialog.accept();
  };

  page.on('dialog', handler);
  try {
    await callback();
    await page.waitForTimeout(250);
  } finally {
    page.off('dialog', handler);
  }

  expect(dialogs).toEqual([]);
}

async function runFilteredListAction(page, vpsId, action, expectedNotification, expectedStatus = null) {
  await openAdminVpsListAround(page, vpsId, {
    nodeId: fixtures.node.id,
    locationId: fixtures.location.id,
    environmentId: fixtures.environment.id,
    objectState: 'active',
    userNamespaceMapId: fixtures.user.userNamespaceMap.id,
  });

  const source = page.url();
  await withoutDialogs(page, async () => {
    await vpsListRow(page, vpsId)
      .locator(`a[href*="run=${action}"][href*="veid=${vpsId}"]`)
      .first()
      .click();
    await expectNotification(page, expectedNotification);
  });

  await expect(page).toHaveURL(source);
  const filters = page.locator('form[name="vps-filter"]');
  await expect(filters.locator('input[name="limit"]')).toHaveValue('1');
  await expect(filters.locator('input[name="from_id"]')).toHaveValue(String(vpsId - 1));
  await expect(filters.locator('input[name="user"]')).toHaveValue(String(fixtures.user.id));
  await expect(filters.locator('select[name="node"]')).toHaveValue(String(fixtures.node.id));
  await expect(filters.locator('select[name="location"]')).toHaveValue(String(fixtures.location.id));
  await expect(filters.locator('select[name="environment"]')).toHaveValue(String(fixtures.environment.id));
  await expect(filters.locator('select[name="object_state"]')).toHaveValue('active');
  await expect(filters.locator('input[name="user_namespace_map"]')).toHaveValue(String(fixtures.user.userNamespaceMap.id));
  await expect(listDataRows(page)).toHaveCount(1);
  await expect(vpsListRow(page, vpsId)).toBeVisible();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(source);

  await waitForVpsTransactionsSettled(page, vpsId);
  if (expectedStatus) {
    await waitForVpsStatus(page, vpsId, expectedStatus);
  }
}

test.describe.serial('VPS admin core browser coverage', () => {
  let savedVpsId;
  let savedHostname;
  let customVpsId;
  let customHostname;

  test('admin create wizard handles user selection and final variants', async ({ page }) => {
    await login(page, fixtures.admin);

    savedHostname = hostname('webui-admin-saved');
    savedVpsId = await createAdminVps(page, fixtures, savedHostname, adminCreateOptions({
      bootAfterCreate: true,
      info: 'Webui admin create saved user data',
      userData: {
        type: 'saved',
        id: fixtures.user.userData.id,
      },
    }));

    customHostname = hostname('webui-admin-custom');
    customVpsId = await createAdminVps(page, fixtures, customHostname, adminCreateOptions({
      bootAfterCreate: false,
      info: 'Webui admin create custom user data',
      userData: {
        type: 'custom',
        format: 'script',
        content: "#!/bin/sh\nprintf 'webui admin custom create\\n' > /root/webui-admin-create.txt\n",
      },
    }));

    await logout(page, fixtures.admin.username);
  });

  test('admin list filters submit and row actions are wired', async ({ page }) => {
    expect(savedVpsId).toBeTruthy();
    expect(customVpsId).toBeTruthy();

    await login(page, fixtures.admin);

    await submitAdminListFilters(page, {
      environmentId: fixtures.environment.id,
      fromId: savedVpsId - 1,
      limit: 25,
      locationId: fixtures.location.id,
      nodeId: fixtures.node.id,
      objectState: 'active',
      userId: fixtures.user.id,
      userNamespaceMapId: fixtures.user.userNamespaceMap.id,
    });

    let filterForm = page.locator('form[name="vps-filter"]');
    await expect(filterForm.locator('input[name="limit"]')).toHaveValue('25');
    await expect(filterForm.locator('input[name="from_id"]')).toHaveValue(String(savedVpsId - 1));
    await expect(filterForm.locator('input[name="user"]')).toHaveValue(String(fixtures.user.id));
    await expect(filterForm.locator('select[name="node"]')).toHaveValue(String(fixtures.node.id));
    await expect(filterForm.locator('select[name="location"]')).toHaveValue(String(fixtures.location.id));
    await expect(filterForm.locator('select[name="environment"]')).toHaveValue(String(fixtures.environment.id));
    await expect(filterForm.locator('select[name="object_state"]')).toHaveValue('active');
    await expect(filterForm.locator('input[name="user_namespace_map"]')).toHaveValue(
      String(fixtures.user.userNamespaceMap.id),
    );
    await expect(vpsListRow(page, savedVpsId)).toContainText(savedHostname);

    await submitAdminListFilters(page, {
      fromId: savedVpsId - 1,
      limit: 1,
      userId: fixtures.user.id,
    });

    filterForm = page.locator('form[name="vps-filter"]');
    await expect(filterForm.locator('input[name="limit"]')).toHaveValue('1');
    await expect(filterForm.locator('input[name="from_id"]')).toHaveValue(String(savedVpsId - 1));
    await expect(listDataRows(page)).toHaveCount(1);
    await expect(vpsListRow(page, savedVpsId)).toBeVisible();

    await expectAdminRowActionLinks(page, savedVpsId);
    await runFilteredListAction(page, savedVpsId, 'restart', 'Restart of', 'running');
    await runFilteredListAction(page, savedVpsId, 'stop', 'Shutdown VPS', 'stopped');

    await openAdminVpsListAround(page, customVpsId);
    await expect(vpsListRow(page, customVpsId).locator('img[title="Unable to restart"]')).toBeVisible();
    await expect(vpsListRow(page, customVpsId).locator(`a[href*="run=start"][href*="veid=${customVpsId}"]`)).toBeVisible();
    await expect(vpsListRow(page, customVpsId).locator(`a[href*="action=migrate-step-1"][href*="veid=${customVpsId}"]`)).toBeVisible();
    await expect(vpsListRow(page, customVpsId).locator(`a[href*="action=delete"][href*="veid=${customVpsId}"]`)).toBeVisible();
    await runFilteredListAction(page, customVpsId, 'start', 'Start of', 'running');

    await openAdminVpsListAround(page, customVpsId);
    const source = page.url();
    const stop = vpsListRow(page, customVpsId).locator('a[href*="run=stop"]');
    const invalid = new URL(await stop.getAttribute('href'), source);
    invalid.searchParams.set('t', 'invalid');
    await page.goto(invalid.href, { waitUntil: 'domcontentloaded' });
    await expectNotification(page, 'Token invalid');
    await page.goto(source, { waitUntil: 'domcontentloaded' });
    await vpsListRow(page, customVpsId).locator('a[href*="run=stop"]').click();
    await expectNotification(page, 'Unable to shut down');
    await expect(page.locator('#perex')).toContainText('Fixture power rejection');
    await expect(page).toHaveURL(source);
    await expect(vpsListRow(page, customVpsId)).toBeVisible();
    await expect(page.locator('form[name="vps-filter"] input[name="limit"]')).toHaveValue('1');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(source);
    await expect(vpsListRow(page, customVpsId)).toBeVisible();

    await logout(page, fixtures.admin.username);
  });

  test('list maintenance, migration and deletion preserve source and rejected drafts', async ({ page }) => {
    await login(page, fixtures.admin);
    await openAdminVpsListAround(page, savedVpsId);
    const source = page.url();
    const sourceTarget = new URL(source).pathname + new URL(source).search;
    const expectSource = async () => {
      await expect(page).toHaveURL(source);
      await expect(page.locator('form[name="vps-filter"] input[name="limit"]')).toHaveValue('1');
      await expect(page.locator('form[name="vps-filter"] input[name="from_id"]')).toHaveValue(String(savedVpsId - 1));
      await expect(vpsListRow(page, savedVpsId)).toBeVisible();
    };
    const back = () => page.locator('#aside a').filter({ hasText: /^Back$/ });
    const expectContext = async (form) => {
      const target = await form.locator('input[name="return_url"]').inputValue();
      expect(new URL(target, source).pathname + new URL(target, source).search).toBe(sourceTarget);
      await expect(back()).toHaveAttribute('href', target);
    };

    await vpsListRow(page, savedVpsId).locator('a[href*="action=maintenance_lock"]').click();
    let form = formByAction(page, 'action=set_maintenance_lock');
    await expectContext(form);
    await form.locator('input[name="reason"]').fill('List maintenance reason');
    await submitForm(form, 'Lock');
    await expect(page.locator('#perex')).toContainText('Fixture lock rejection');
    await expect(form.locator('input[name="reason"]')).toHaveValue('List maintenance reason');
    await expectContext(form);
    await back().click();
    await expectSource();
    await vpsListRow(page, savedVpsId).locator('a[href*="action=maintenance_lock"]').click();
    form = formByAction(page, 'action=set_maintenance_lock');
    await form.locator('input[name="reason"]').fill('List maintenance reason');
    await submitForm(form, 'Lock');
    await expectNotification(page, 'maintenance ON');
    await expectSource();
    await vpsListRow(page, savedVpsId).locator('a[href*="action=set_maintenance_lock"]').click();
    await expect(page.locator('#perex')).toContainText('Fixture unlock rejection');
    await expectSource();
    await vpsListRow(page, savedVpsId).locator('a[href*="action=set_maintenance_lock"]').click();
    await expectNotification(page, 'maintenance OFF');
    await expectSource();

    await vpsListRow(page, savedVpsId).locator('a[href*="action=migrate-step-1"]').click();
    form = page.locator('form[name="migrate-step1"]');
    await expectContext(form);
    await form.locator('select[name="node"]').selectOption(String(fixtures.node.id));
    await submitForm(form, 'Next');
    form = page.locator('form[name="migrate-step2"]');
    await expectContext(form);
    await form.locator('input[name="maintenance_window"]').uncheck();
    await form.locator('textarea[name="reason"]').fill('List migration reason');
    await submitForm(form, 'Next');
    form = page.locator('form[name="migrate-step3"]');
    await expectContext(form);
    // Missing confirmation must keep the overview without a mutation.
    await submitForm(form, 'Migrate');
    await expectContext(form);
    await page.locator('#aside a', { hasText: 'Back to preferences' }).click();
    form = page.locator('form[name="migrate-step2"]');
    await expectContext(form);
    await expect(form.locator('textarea[name="reason"]')).toHaveValue('List migration reason');
    await submitForm(form, 'Next');
    form = page.locator('form[name="migrate-step3"]');
    await form.locator('input[name="confirm"]').check();
    await submitForm(form, 'Migrate');
    await expect(page.locator('#perex')).toContainText('Fixture migration rejection');
    await expectContext(form);
    await expect(form.locator('input[name="reason"]')).toHaveValue('List migration reason');
    await form.locator('input[name="confirm"]').check();
    await submitForm(form, 'Migrate');
    await expectNotification(page, 'Migration planned');
    await expectSource();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expectSource();

    await vpsListRow(page, savedVpsId).locator('a[href*="action=delete"]').click();
    form = formByAction(page, 'action=delete2');
    await expectContext(form);
    // Cancellation leaves the finite delete routes untouched.
    await back().click();
    await expectSource();
    await vpsListRow(page, savedVpsId).locator('a[href*="action=delete"]').click();
    form = formByAction(page, 'action=delete2');
    await form.locator('input[name="lazy_delete"]').uncheck();
    await submitForm(form, 'Delete');
    await expect(page.locator('#perex').filter({ hasText: 'Fixture deletion rejection' })).toBeVisible();
    await expectContext(form);
    await expect(form.locator('input[name="lazy_delete"]')).not.toBeChecked();
    await submitForm(form, 'Delete');
    await expectNotification(page, `Delete VPS #${savedVpsId}`);
    await expect(page).toHaveURL(source);
    await expect(vpsListRow(page, savedVpsId)).toHaveCount(0);
    await expect(vpsListRow(page, customVpsId)).toBeVisible();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(source);
    await logout(page, fixtures.admin.username);
  });

  test('admin detail actions and admin-only forms submit', async ({ page }) => {
    expect(customVpsId).toBeTruthy();

    await login(page, fixtures.admin);

    await gotoVpsDetail(page, customVpsId);
    await expect(page.locator('#content-in h1')).toContainText('[Admin mode]');
    await expect(page.locator('#aside a', { hasText: 'State log' })).toBeVisible();

    await runDetailAction(page, customVpsId, 'stop', 'Shutdown VPS', 'stopped', { confirm: false });
    await runDetailAction(page, customVpsId, 'start', 'Start of', 'running', { confirm: false });
    await runDetailAction(page, customVpsId, 'restart', 'Restart of', 'running', { confirm: false });
    await runDetailAction(page, customVpsId, 'force_restart', 'Force restart VPS', 'running', { confirm: false });
    await runDetailAction(page, customVpsId, 'force_stop', 'Poweroff VPS', 'stopped', { confirm: false });
    await runDetailAction(page, customVpsId, 'start', 'Start of', 'running', { confirm: false });

    await submitAdminResources(page, customVpsId, {
      changeReason: 'Webui admin resource form coverage',
      cpuLimit: 75,
    });
    await submitAdminNetworkInterface(page, customVpsId, {
      maxRx: 16,
      maxTx: 8,
    });
    await disableAdminNetwork(page, customVpsId, 'Webui admin disable network coverage');
    await enableAdminNetwork(page, customVpsId);
    await setAdminAutostartPriority(page, customVpsId, 321);
    await setAdminMapMode(page, customVpsId);
    await setAdminObjectState(page, customVpsId, {
      changeReason: 'Webui admin lifetime form coverage',
      expirationDate: futureDateTime(7),
    });

    await gotoVpsDetail(page, customVpsId);
    const stateLogLink = page.locator('#aside a', { hasText: 'State log' });
    await expect(stateLogLink).toBeVisible();
    await stateLogLink.click();
    await expect(page).toHaveURL(new RegExp(`page=lifetimes.*action=changelog.*resource=vps.*id=${customVpsId}`));
    await expect(page.locator('#content-in')).toContainText(`State log for vps #${customVpsId}`);

    await logout(page, fixtures.admin.username);
  });
});
