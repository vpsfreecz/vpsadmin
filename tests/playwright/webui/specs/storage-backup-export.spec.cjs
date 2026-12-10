const { test, expect } = require('@playwright/test');

const { mockJourney } = require('../lib/mock-journey.cjs');
const { MockController } = require('../lib/mock-controller.cjs');
const { readFixtures } = require('../lib/fixtures.cjs');
const { login, logout } = require('../lib/pages/auth.cjs');
const {
  formByAction,
  submitForm,
} = require('../lib/pages/webui.cjs');
const {
  actionLink,
  expectStorageNotification: expectNotification,
  openDatasetEdit,
  rowWithText,
  setCheckbox,
  setSelectIfPresent,
  submitExportSettings,
  submitExportStatus,
} = require('../lib/pages/storage.cjs');

const fixtures = readFixtures();
mockJourney(test, 'storage');

function requireStorageFixtures() {
  const storage = fixtures.storage;
  if (!storage || !storage.datasets || !storage.exports || !storage.vps) {
    throw new Error('storage-backup-export requires fixtures.storage');
  }

  return storage;
}

function returnToBackup() {
  return encodeURIComponent('/?page=backup');
}

async function expectRemovalActionRow(form, count) {
  const controls = form.locator('button[type="submit"], input[type="submit"]');
  await expect(controls).toHaveCount(count);
  const layout = await controls.evaluateAll(elements => elements.map(element => ({
    row: element.closest('tr').rowIndex,
    top: element.getBoundingClientRect().top,
    styled: element.classList.contains('button'),
  })));
  expect(new Set(layout.map(element => element.row)).size).toBe(1);
  expect(Math.max(...layout.map(element => element.top)) - Math.min(...layout.map(element => element.top))).toBeLessThan(4);
  expect(layout.every(element => element.styled)).toBe(true);
}

async function switchLanguage(page, locale) {
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.locator(`#langbox a[href*="newlang=${encodeURIComponent(locale)}"]`).click(),
  ]);
}

// The PHP notification/redirect proves presentation. Exact finite fixture calls
// prove submission once; real API/node suites prove authorization and effects.
async function currentMutationCounts(page) {
  const journal = await new MockController(page.request).state();
  expect(journal.requests.filter((entry) => entry.failed)).toEqual([]);
  return Object.fromEntries(Object.entries(journal.counts)
    .filter(([id]) => id.startsWith('storage.mutate.')));
}

async function expectOneStorageMutation(page, before, id) {
  const after = await currentMutationCounts(page);
  const changed = Object.keys(after).filter((id) => after[id] !== before[id]);
  expect(changed).toEqual([`storage.mutate.${id}`]);
  expect(after[changed[0]]).toBe(before[changed[0]] + 1);
}

async function runWithMutationReceipt(page, id, callback) {
  const before = await currentMutationCounts(page);
  await callback();
  await expectOneStorageMutation(page, before, id);
}

async function confirmCurrentForm(page, actionPart, button, notification, id) {
  const beforeIds = await currentMutationCounts(page);
  const form = formByAction(page, actionPart);
  await expect(form).toBeVisible();
  await setCheckbox(form, 'confirm', true, { required: true });
  await submitForm(form, button);
  await expectNotification(page, notification);
  await expectOneStorageMutation(page, beforeIds, id);
}

async function submitSnapshotRestore(page, dataset, snapshot, listUrl = '/?page=backup&action=nas') {
  await page.goto(listUrl, { waitUntil: 'domcontentloaded' });

  const form = formByAction(page, `action=restore&dataset=${dataset.id}`);
  await expect(form).toBeVisible();
  await form
    .locator(`input[name="restore_snapshot"][value="${snapshot.id}"]`)
    .check({ force: true });
  await submitForm(form, 'Restore');

  await expect(page.locator('#content-in')).toContainText('Confirm the restoration');
  await confirmCurrentForm(page, `action=restore&dataset=${dataset.id}`, 'Restore dataset', 'Restoration scheduled', 'snapshot.restore');
}

async function submitSnapshotDownload(page, dataset, snapshot) {
  await page.goto(
    `/?page=backup&action=download&dataset=${dataset.id}&snapshot=${snapshot.id}&return=${returnToBackup()}`,
    { waitUntil: 'domcontentloaded' },
  );

  const form = formByAction(page, `action=download&dataset=${dataset.id}`);
  await expect(form).toBeVisible();
  await form.locator('select[name="format"]').selectOption('archive');
  await setCheckbox(form, 'confirm', true, { required: true });
  const beforeIds = await currentMutationCounts(page);
  await submitForm(form, 'Download snapshot');
  await expectNotification(page, 'Download of snapshot of');
  await expectOneStorageMutation(page, beforeIds, 'download.create');
}

async function submitSnapshotDestroy(page, dataset, snapshot) {
  await page.goto(
    `/?page=backup&action=snapshot_destroy&dataset=${dataset.id}&snapshot=${snapshot.id}&return=${returnToBackup()}`,
    { waitUntil: 'domcontentloaded' },
  );

  await expect(page.locator('#content-in')).toContainText('Confirm snapshot deletion');
  await expect(formByAction(page, 'action=snapshot_destroy').locator('input[name="confirm"]')).not.toBeChecked();
  const beforeCancel = await currentMutationCounts(page);
  await page.goto('/?page=backup', { waitUntil: 'domcontentloaded' });
  expect(await currentMutationCounts(page)).toEqual(beforeCancel);
  await page.goto(
    `/?page=backup&action=snapshot_destroy&dataset=${dataset.id}&snapshot=${snapshot.id}&return=${returnToBackup()}`,
    { waitUntil: 'domcontentloaded' },
  );
  await confirmCurrentForm(page, `action=snapshot_destroy&dataset=${dataset.id}`, 'Delete', 'Snapshot deleted', 'snapshot.destroy');
}

async function createExportFrom(page, params) {
  const search = new URLSearchParams({
    page: 'export',
    action: 'create',
    dataset: String(params.dataset.id),
  });

  if (params.snapshot) {
    search.set('snapshot', String(params.snapshot.id));
  }

  await page.goto(`/?${search.toString()}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#content-in')).toContainText('Create NFS export');

  const form = formByAction(page, `action=create&dataset=${params.dataset.id}`);
  await expect(form).toBeVisible();
  const beforeIds = await currentMutationCounts(page);
  await submitForm(form, 'Create');
  await expectNotification(page, 'Export created');
  await expectOneStorageMutation(page, beforeIds, `export.create.${params.snapshot ? 'snapshot' : 'current'}`);
  await expect(page).toHaveURL(/page=export.*action=edit.*export=/);
}

async function createMountFromVpsDetail(page, vps) {
  await page.goto(`/?page=adminvps&action=info&veid=${vps.id}`, {
    waitUntil: 'domcontentloaded',
  });
  await actionLink(page, 'mount', {
    vps: vps.id,
    dataset: vps.childDatasetId,
  }).click();

  const form = formByAction(page, `action=mount&vps=${vps.id}`);
  await expect(form).toBeVisible();
  await form.locator('input[name="mountpoint"]').fill(`/mnt/${vps.hostname}`);
  await setSelectIfPresent(form, 'mode', 'rw');
  await setSelectIfPresent(form, 'on_start_fail', 'skip');
  const beforeIds = await currentMutationCounts(page);
  await submitForm(form, 'Save');
  await expectNotification(page, 'Mount created');
  await expectOneStorageMutation(page, beforeIds, 'mount.create');
}

async function editMount(page, mount, onStartFail) {
  await page.goto(
    `/?page=dataset&action=mount_edit&vps=${mount.vpsId}&id=${mount.id}&return=%2F%3Fpage%3Dadminvps`,
    { waitUntil: 'domcontentloaded' },
  );

  const form = formByAction(page, `action=mount_edit&vps=${mount.vpsId}`);
  await expect(form).toBeVisible();
  await form.locator('select[name="on_start_fail"]').selectOption(onStartFail);
  const beforeIds = await currentMutationCounts(page);
  await submitForm(form, 'Save');
  await expectNotification(page, 'Changes saved');
  await expectOneStorageMutation(page, beforeIds, 'mount.edit');
}

async function destroyMount(page, mount) {
  await page.goto(
    `/?page=dataset&action=mount_destroy&vps=${mount.vpsId}&id=${mount.id}&return=%2F%3Fpage%3Dadminvps`,
    { waitUntil: 'domcontentloaded' },
  );
  await confirmCurrentForm(page, `action=mount_destroy&vps=${mount.vpsId}`, 'Remove mount', 'Mount removed', 'mount.destroy');
}

async function toggleMount(page, mount) {
  await page.goto(`/?page=adminvps&action=info&veid=${mount.vpsId}`, {
    waitUntil: 'domcontentloaded',
  });
  const beforeIds = await currentMutationCounts(page);
  await actionLink(page, 'mount_toggle', {
    vps: mount.vpsId,
    id: mount.id,
  }).click();
  await expectNotification(page, 'Mount disabled');
  await expectOneStorageMutation(page, beforeIds, 'mount.toggle');
}

async function addExportHost(page, exportFixture, ipAddress) {
  await page.goto(`/?page=export&action=add_host&export=${exportFixture.id}`, {
    waitUntil: 'domcontentloaded',
  });

  const form = formByAction(page, `action=add_host&export=${exportFixture.id}`);
  await expect(form).toBeVisible();
  await form.locator('select[name="ip_address"]').selectOption(String(ipAddress.id));
  await setCheckbox(form, 'rw', true);
  await setCheckbox(form, 'sync', true);
  const beforeIds = await currentMutationCounts(page);
  await submitForm(form, 'Save');
  await expectNotification(page, 'Host added');
  await expectOneStorageMutation(page, beforeIds, 'host.add');
}

async function editExportHost(page, exportFixture, options = {}) {
  await page.goto(
    `/?page=export&action=edit_host&export=${exportFixture.id}&host=${exportFixture.hostId}`,
    { waitUntil: 'domcontentloaded' },
  );

  const form = formByAction(page, `action=edit_host&export=${exportFixture.id}`);
  await expect(form).toBeVisible();
  await setCheckbox(form, 'rw', options.rw ?? false);
  await setCheckbox(form, 'root_squash', options.rootSquash ?? true);
  const beforeIds = await currentMutationCounts(page);
  await submitForm(form, 'Save');
  await expectNotification(page, 'Host settings updated');
  await expectOneStorageMutation(page, beforeIds, 'host.edit');
}

async function deleteExportHost(page, exportFixture) {
  await page.goto(`/?page=export&action=edit&export=${exportFixture.id}`, {
    waitUntil: 'domcontentloaded',
  });
  const beforeIds = await currentMutationCounts(page);
  await actionLink(page, 'del_host', {
    export: exportFixture.id,
    host: exportFixture.hostId,
  }).click();
  await expectNotification(page, 'Host removed');
  await expectOneStorageMutation(page, beforeIds, 'host.delete');
}

test.describe.serial('storage, backup, dataset, and export browser coverage', () => {
  test('user backup lists and snapshot/download actions are wired', async ({ page }) => {
    const s = requireStorageFixtures();

    await login(page, fixtures.user);

    await page.goto(`/?page=adminvps&action=info&veid=${s.vps.backup.id}`, {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('#content-in')).toContainText(s.vps.backup.childDatasetName);
    await expect(page.locator('#content-in')).toContainText('Mounts');

    await page.goto('/?page=backup&action=vps', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#content-in h1')).toContainText('VPS Backups');
    await expect(page.locator('form[name="backup-filter"]')).toHaveCount(0);
    await expect(page.locator('#content-in')).toContainText(s.vps.backup.hostname);
    await expect(page.locator('#content-in')).toContainText(s.snapshots.vps_backup.label);

    await page.goto('/?page=backup&action=nas', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#content-in h1')).toContainText('NAS Backups');
    await expect(page.locator('#content-in')).toContainText(s.datasets.nas_list.name);
    await expect(page.locator('#content-in')).toContainText(s.snapshots.nas_list.label);
    await expect(page.locator('#content-in')).toContainText('Export to mount');

    await page.goto('/?page=backup&action=downloads', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#content-in h1')).toContainText('Downloads');
    await expect(rowWithText(page, s.downloads.show.fileName)).toBeVisible();

    await page.goto(`/?page=backup&action=download_link&id=${s.downloads.show.id}`, {
      waitUntil: 'domcontentloaded',
    });
    await expect(page.locator('#content-in')).toContainText(s.downloads.show.fileName);
    await expect(page.locator('#content-in a', { hasText: 'download' })).toBeVisible();

    await page.goto(
      `/?page=backup&action=snapshot&dataset=${s.datasets.snapshot_create.id}&return=${returnToBackup()}`,
      { waitUntil: 'domcontentloaded' },
    );
    const snapshotForm = formByAction(page, 'action=snapshot_create');
    await snapshotForm.locator('input[name="label"]').fill('Webui user snapshot create');
    const beforeIds = await currentMutationCounts(page);
    await submitForm(snapshotForm, 'Create snapshot');
    await expectNotification(page, 'Snapshot creation scheduled');
    await expectOneStorageMutation(page, beforeIds, 'snapshot.create');

    await page.goto(
      `/?page=backup&action=snapshot&dataset=${s.datasets.snapshot_create.id}&return=${returnToBackup()}`,
      { waitUntil: 'domcontentloaded' },
    );
    const rejectedForm = formByAction(page, 'action=snapshot_create');
    await rejectedForm.locator('input[name="label"]').fill('Rejected fixture snapshot');
    await runWithMutationReceipt(page, 'snapshot.reject', async () => submitForm(rejectedForm, 'Create snapshot'));
    await expectNotification(page, 'Snapshot failed');
    await expect(page).toHaveURL(/action=snapshot_create/);

    await page.goto(
      `/?page=backup&action=snapshot&dataset=${s.datasets.snapshot_create.id}&return=${returnToBackup()}`,
      { waitUntil: 'domcontentloaded' },
    );
    const invalidForm = formByAction(page, 'action=snapshot_create');
    await invalidForm.locator('input[name="label"]').fill('Must not be submitted');
    await invalidForm.locator('input[name="csrf_token"]').evaluate((input) => { input.value = 'invalid-fixture-token'; });
    const beforeInvalid = await currentMutationCounts(page);
    await submitForm(invalidForm, 'Create snapshot');
    await expectNotification(page, 'Token invalid');
    expect(await currentMutationCounts(page)).toEqual(beforeInvalid);

    await submitSnapshotRestore(page, s.datasets.restore, s.snapshots.restore);
    await submitSnapshotDownload(page, s.datasets.download_create, s.snapshots.download_create);
    await submitSnapshotDestroy(page, s.datasets.snapshot_destroy, s.snapshots.snapshot_destroy);

    await page.goto(`/?page=backup&action=download_destroy&id=${s.downloads.destroy.id}`, {
      waitUntil: 'domcontentloaded',
    });
    await confirmCurrentForm(page, 'action=download_destroy', 'Destroy download link', 'Download link destroyed', 'download.destroy');

    await logout(page, fixtures.user.username);
  });

  test('user dataset mounts and public exports submit expected forms', async ({ page }) => {
    const s = requireStorageFixtures();

    await login(page, fixtures.user);

    await openDatasetEdit(page, s.datasets.user_edit.id, 'primary');
    const userEditForm = formByAction(
      page,
      `action=edit&role=primary&id=${s.datasets.user_edit.id}`,
    );
    await expect(page.locator('a[href*="action=disable_backups"]')).toHaveCount(0);
    await expect(formByAction(page, 'action=disable_backups')).toHaveCount(0);
    await expect(formByAction(page, 'action=remove_snapshots')).toHaveCount(0);
    await expect(formByAction(page, 'action=plan_add')).toContainText('Existing snapshots remain on primary and backup pools.');
    await expect(userEditForm.locator('input[name="admin_override"]')).toHaveCount(0);
    await expect(userEditForm.locator('input[name="inherit_atime"]')).toHaveCount(1);
    await expect(userEditForm.locator('input[name="atime"]')).toHaveCount(1);
    const beforeForbidden = await currentMutationCounts(page);
    await page.goto(`/?page=dataset&action=disable_backups&id=${s.datasets.user_edit.id}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#content')).toContainText('Disabling backups is unavailable');
    await expect(formByAction(page, 'action=disable_backups')).toHaveCount(0);
    await page.goto(`/?page=dataset&action=remove_snapshots&id=${s.datasets.user_edit.id}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#content')).toContainText('Snapshot removal is unavailable');
    await expect(formByAction(page, 'action=remove_snapshots')).toHaveCount(0);
    expect(await currentMutationCounts(page)).toEqual(beforeForbidden);

    await editMount(page, s.mounts.user_edit, 'skip');
    await toggleMount(page, s.mounts.user_toggle);
    await destroyMount(page, s.mounts.user_destroy);
    await createMountFromVpsDetail(page, s.vps.user_mount_create);

    await page.goto('/?page=export', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#content-in h1')).toContainText('NFS exports');
    await expect(page.locator('form[name="export-filter"]')).toHaveCount(0);
    await expect(rowWithText(page, s.exports.list.datasetName)).toBeVisible();

    await page.goto('/?page=export&action=export_dataset', {
      waitUntil: 'domcontentloaded',
    });
    const selectorForm = formByAction(page, 'action=export_dataset');
    await selectorForm.locator('select[name="dataset"]').selectOption(String(s.datasets.export_selector.id));
    await submitForm(selectorForm, 'Continue');
    await expect(page.locator('#content-in')).toContainText('Create NFS export');
    await expect(page.locator('#content-in')).toContainText(s.datasets.export_selector.name);

    await createExportFrom(page, { dataset: s.datasets.export_create });
    await createExportFrom(page, {
      dataset: s.datasets.export_snapshot,
      snapshot: s.snapshots.export_snapshot,
    });
    await runWithMutationReceipt(page, 'export.edit', async () => submitExportSettings(page, s.exports.edit.id, {
      checkboxes: {
        rw: false,
        root_squash: true,
      },
    }));
    await runWithMutationReceipt(page, 'export.enable', async () => submitExportStatus(
      page,
      s.exports.enable.id,
      'enable',
      'Start',
      'Export activated',
    ));
    await runWithMutationReceipt(page, 'export.disable', async () => submitExportStatus(
      page,
      s.exports.disable.id,
      'disable',
      'Stop',
      'Export deactivated',
    ));

    await page.goto(`/?page=export&action=destroy&export=${s.exports.destroy.id}`, {
      waitUntil: 'domcontentloaded',
    });
    await confirmCurrentForm(page, 'action=destroy', 'Delete export', 'Export deleted', 'export.destroy');

    await addExportHost(page, s.exports.host_add, s.ipAddresses.assignedHost);
    await editExportHost(page, s.exports.host_edit);
    await deleteExportHost(page, s.exports.host_delete);

    await logout(page, fixtures.user.username);
  });

  test('administrator backup cleanup confirmation is scoped and localized', async ({ page }) => {
    const s = requireStorageFixtures();
    await login(page, fixtures.admin);
    const beforeCleanup = await currentMutationCounts(page);
    let bodyError;
    try {
      const variants = [
        ['en_US.utf8', 'Back up existing snapshots first', 'Existing snapshots remain on primary and backup pools.', 'This removes the selected datasets from all backup plans and deletes their local snapshots. Backups are preserved. Re-enabling backups will require a full transfer.', 'Confirm'],
        ['cs_CZ.utf8', 'Nejprve zálohovat existující snapshoty', 'Existující snapshoty zůstanou na primárních i zálohovacích poolech.', 'Tato akce odebere vybrané datasety ze všech zálohovacích plánů a odstraní jejich lokální snapshoty. Zálohy zůstanou zachované. Opětovné zapnutí zálohování bude vyžadovat úplný přenos.', 'Potvrdit'],
      ];
      for (const [locale, checkboxLabel, planHelp, paragraph, confirmLabel] of variants) {
        await openDatasetEdit(page, s.datasets.user_edit.id, 'primary');
        await switchLanguage(page, locale);
        await expect(formByAction(page, 'action=plan_add')).toContainText(planHelp);
        await expect(page.locator('a[href*="action=disable_backups"]')).toHaveCount(0);
        const form = formByAction(page, 'action=disable_backups');
        await expect(form).toBeVisible();
        expect(await form.evaluate(el => el.previousElementSibling.previousElementSibling.getAttribute('action'))).toContain('action=plan_add');
        await expect(form).toHaveAttribute('method', 'post');
        const recursive = form.locator('input[type="checkbox"][name="recursive"]');
        const backupFirst = form.locator('input[type="checkbox"][name="backup_first"]');
        await expect(recursive).not.toBeChecked();
        await expect(backupFirst).toBeChecked();
        await expect(form).toContainText(checkboxLabel);
        await expect(form.locator('p')).toHaveCount(1);
        await expect(form.locator('p')).toHaveText(paragraph);
        await expect(form.locator('ul')).toHaveCount(0);
        expect(await form.locator('tr').evaluateAll(rows => rows.filter(row => row.cells.length > 0).every(row => [...row.cells].reduce((width, cell) => width + cell.colSpan, 0) === 2))).toBe(true);
        const confirm = form.locator('input[name="confirm"]');
        await expect(confirm).not.toBeChecked();
        await expect(confirm).toHaveAttribute('required', '');
        expect(await confirm.evaluate(el => el.validity.valueMissing)).toBe(true);
        await expect(form.locator('input[name="csrf_token"]')).toHaveCount(1);
        await expect(form.locator('label[for="disable-backups-confirm"]')).toHaveText(confirmLabel);
        expect(new URL(await form.getAttribute('action'), page.url()).searchParams.get('id')).toBe(String(s.datasets.user_edit.id));
        await recursive.check();
        await expect(backupFirst).toBeChecked();
        await backupFirst.uncheck();
        await expect(recursive).toBeChecked();
      }
      await page.goto(`/?page=backup&action=vps&vps=${s.vps.backup.id}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('a[href*="action=disable_backups"]')).toHaveCount(0);
      await page.goto(`/?page=dataset&action=disable_backups&id=${s.vps.backup.datasetId}&recursive=1`, { waitUntil: 'domcontentloaded' });
      await expect(formByAction(page, 'action=disable_backups').locator('input[name="recursive"]')).not.toBeChecked();
      // Preserve the original non-destructive cleanup journey. No authored
      // cleanup route permits a call, even if PHP catches a transport rejection.
      expect(await currentMutationCounts(page)).toEqual(beforeCleanup);
    } catch (error) {
      bodyError = error;
      throw error;
    } finally {
      try {
        await switchLanguage(page, 'en_US.utf8');
        await logout(page, fixtures.admin.username);
      } catch (restoreError) {
        if (bodyError) {
          throw new AggregateError([bodyError, restoreError], 'Backup cleanup assertions and language restoration failed', { cause: bodyError });
        }
        throw restoreError;
      }
    }
  });

  test('administrator snapshot removal reviews inventory before a distinct final confirmation', async ({ page }, testInfo) => {
    const s = requireStorageFixtures();
    await login(page, fixtures.admin);
    const beforeRemoval = await currentMutationCounts(page);
    let bodyError;
    try {
      const variants = [
        ['en_US.utf8', 'Preview snapshot removal', 'Continue to final confirmation', 'Permanently remove these snapshots?', 'Back to review'],
        ['cs_CZ.utf8', 'Zobrazit náhled odstranění snapshotů', 'Pokračovat k závěrečnému potvrzení', 'Trvale odstranit tyto snapshoty?', 'Zpět na kontrolu'],
      ];
      const viewports = [{ width: 1280, height: 720 }, { width: 390, height: 844 }];
      const cases = viewports.flatMap((viewport) => variants.map((variant) => [viewport, ...variant]));
      for (const [viewport, locale, previewLabel, continueLabel, finalTitle, backLabel] of cases) {
        await page.setViewportSize(viewport);
        await openDatasetEdit(page, s.datasets.snapshot_create.id, 'primary');
        await Promise.all([
          page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
          page.locator(`#langbox a[href*="newlang=${encodeURIComponent(locale)}"]`).click(),
        ]);
        const options = formByAction(page, 'action=remove_snapshots');
        await expect(options).toBeVisible();
        await expect(options.locator('input[type="checkbox"][name="recursive"]')).not.toBeChecked();
        await expect(options.locator('input[type="checkbox"][name="disable_plans"]')).toBeChecked();
        const imagePrefix = `snapshot-removal-${locale}-${viewport.width}x${viewport.height}`;
        await page.screenshot({ path: testInfo.outputPath(`${imagePrefix}-options.png`), fullPage: true });
        const recursive = viewport.width === 390;
        await options.locator('input[type="checkbox"][name="recursive"]').setChecked(recursive);
        await submitForm(options, previewLabel);
        const review = page.locator('form').filter({ has: page.locator('input[name="phase"][value="continue"]') });
        await expect(review).toBeVisible();
        const snapshotTable = page.locator('#content-in table').filter({ has: page.getByRole('columnheader', { name: 'Snapshot', exact: true }) });
        await expect(snapshotTable).toHaveCount(1);
        await expect(snapshotTable.getByRole('columnheader')).toHaveCount(3);
        await expect(snapshotTable.getByRole('columnheader').first()).toHaveText('Dataset');
        await expect(snapshotTable.locator('[title="Dataset #102"]')).toHaveText('fixture-snapshot-create');
        await expect(snapshotTable.locator('[title="Snapshot #307"]')).toHaveText('2026-11-01 12:00');
        await expect(snapshotTable).toContainText('Webui user snapshot create');
        await expect(snapshotTable.locator('tr')).toHaveCount(recursive ? 3 : 2);
        await expect(page.locator('#content-in')).not.toContainText(/\(#\d+\)|fixture-snapshot-307|; (Datasets|Datasety):/);
        if (recursive) {
          await expect(snapshotTable.locator('[title="Dataset #110"]')).toHaveText('fixture-snapshot-create/child');
          await expect(snapshotTable.locator('[title="Snapshot #308"]')).toHaveText('2026-11-01 12:00');
          await expect(review.locator('[title="Dataset #111"]')).toHaveCount(0);
        }
        await expect(page.locator('#content-in')).not.toContainText(/fixture-pool|fixture-tree|fixture-branch|Snapshot locations|Branch membership/);
        await expect(review.locator('input[name="acknowledge"]')).not.toBeChecked();
        await expect(page.locator('input[name="confirm"]')).toHaveCount(0);
        const digest = await review.locator('input[name="manifest_digest"]').inputValue();
        expect(digest).toMatch(/^v3:[a-f0-9]{64}$/);
        await expect(review.locator('[title="Dataset #102"]')).toHaveText(locale === 'cs_CZ.utf8'
          ? (recursive ? 'Tento dataset a jeho vnořené datasety' : 'Pouze tento dataset')
          : (recursive ? 'This dataset and its subdatasets' : 'This dataset only'));
        await expect(review).toContainText(`${locale === 'cs_CZ.utf8' ? 'Snapshoty k odstranění' : 'Snapshots to remove'}: ${recursive ? 2 : 1}`);
        await expectRemovalActionRow(review, 2);
        await page.screenshot({ path: testInfo.outputPath(`${imagePrefix}-review.png`), fullPage: true });
        await review.locator('input[name="acknowledge"]').check();
        await submitForm(review, continueLabel);
        await expect(page.locator('#content')).toContainText(finalTitle);
        const final = page.locator('form').filter({ has: page.locator('input[name="phase"][value="remove"]') });
        await expect(final.locator('input[type="checkbox"][name="confirm"]')).toHaveCount(0);
        await expect(final.locator('button[type="submit"][name="confirm"]')).toHaveAttribute('value', '1');
        await expect(final.locator('input[name="acknowledge"]')).toHaveCount(0);
        await expect(final.locator('input[name="manifest_digest"]')).toHaveValue(digest);
        await expectRemovalActionRow(final, 3);
        await page.screenshot({ path: testInfo.outputPath(`${imagePrefix}-final.png`), fullPage: true });
        await final.getByRole('button', { name: backLabel, exact: true }).click();
        await expect(review).toBeVisible();
        await expect(review.locator('input[name="acknowledge"]')).not.toBeChecked();
        await expect(review.locator('input[name="manifest_digest"]')).toHaveValue(digest);
        // Leave shared destructive fixtures intact; real-client and storage tests
        // cover final submission and actual history deletion/live-file preservation.
      }
      expect(await currentMutationCounts(page)).toEqual(beforeRemoval);
    } catch (error) {
      bodyError = error;
      throw error;
    } finally {
      try {
        await switchLanguage(page, 'en_US.utf8');
        await logout(page, fixtures.admin.username);
      } catch (restoreError) {
        if (bodyError) throw new AggregateError([bodyError, restoreError], 'Snapshot removal assertions and language restoration failed', { cause: bodyError });
        throw restoreError;
      }
    }
  });
});
