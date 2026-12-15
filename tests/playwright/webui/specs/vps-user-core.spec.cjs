const { test, expect } = require('@playwright/test');

const { readFixtures } = require('../lib/fixtures.cjs');
const { mockJourney } = require('../lib/mock-journey.cjs');
const { login, logout } = require('../lib/pages/auth.cjs');
const { acceptNextDialog, expectNotification, formByAction, gotoVpsDetail, submitForm, waitForVpsStatus, waitForVpsTransactionsSettled } = require('../lib/pages/webui.cjs');
const {
  addAndRemoveRoutedIpAndHostAddress,
  bootFromTemplate,
  createVps,
  gotoVpsList,
  openRemoteConsole,
  reinstallVpsWithOptions,
  renameNetworkInterface,
  runDetailAction,
  setAdminModifications,
  setCgroupVersion,
  setDnsResolverMode,
  setDistributionInformation,
  setHostnameManual,
  setMaintenanceWindowsPerDay,
  setMaintenanceWindowsUnified,
  setOsTemplateAutoUpdate,
  setStartMenuTimeout,
  setUserNamespaceMap,
  submitFeatures,
  updateResources,
  vpsListRow,
} = require('../lib/pages/vps.cjs');

const fixtures = readFixtures();
test.describe.configure({ mode: 'serial' });
mockJourney(test, 'vps-user-core');

function hostname(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

const languageFlag = (page, locale) =>
  page.locator(`#langbox a[href*="newlang=${encodeURIComponent(locale)}"]`);

async function switchLanguage(page, locale) {
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    languageFlag(page, locale).click(),
  ]);
}

async function runMemberListAction(page, vpsId, action, notification, status) {
  // The member list also works without action=list; retain that original URL.
  await page.goto('/?page=adminvps&curpage=0&pagination=', { waitUntil: 'domcontentloaded' });
  const source = page.url();
  if (action !== 'start') await acceptNextDialog(page);
  await vpsListRow(page, vpsId).locator(`a[href*="run=${action}"]`).click();
  await expectNotification(page, notification);
  await expect(page).toHaveURL(source);
  await expect(vpsListRow(page, vpsId)).toBeVisible();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(source);
  await expect(vpsListRow(page, vpsId)).toBeVisible();
  await waitForVpsTransactionsSettled(page, vpsId);
  await waitForVpsStatus(page, vpsId, status);
}

test.describe.serial('VPS user core browser coverage', () => {
  let savedVpsId;
  let savedHostname;
  let customVpsId;
  let customHostname;

  test('user create wizard handles variants and invalid steps', async ({ page }) => {
    await login(page, fixtures.user);

    await page.goto('/?page=adminvps&action=new-step-2&user=&location=999999', {
      waitUntil: 'domcontentloaded',
    });
    await expectNotification(page, 'Invalid location');
    await expect(page.locator('#content-in h1')).toContainText('Create a VPS: Select a location');
    await expect(page).toHaveURL(/action=new-step-1/);

    await page.goto(
      `/?page=adminvps&action=new-step-3&user=&location=${fixtures.location.id}&os_template=999999`,
      { waitUntil: 'domcontentloaded' },
    );
    await expectNotification(page, 'Invalid distribution');
    await expect(page.locator('#content-in h1')).toContainText('Create a VPS: Select distribution');
    await expect(page).toHaveURL(/action=new-step-2/);

    savedHostname = hostname('webui-saved');
    savedVpsId = await createVps(page, fixtures, savedHostname, {
      userData: {
        type: 'saved',
        id: fixtures.user.userData.id,
      },
      userNamespaceMapId: fixtures.user.userNamespaceMap.id,
    });

    customHostname = hostname('webui-custom');
    customVpsId = await createVps(page, fixtures, customHostname, {
      userData: {
        type: 'custom',
        format: 'script',
        content: "#!/bin/sh\nprintf 'webui custom create\\n' > /root/webui-custom-create.txt\n",
      },
      userNamespaceMapId: fixtures.user.userNamespaceMap.id,
    });

    await logout(page, fixtures.user.username);
  });

  test('user list page renders row actions for running and stopped VPSes', async ({ page }) => {
    expect(savedVpsId).toBeTruthy();

    await login(page, fixtures.user);
    await gotoVpsList(page);

    await expect(page.locator('#content-in h1')).toContainText('[User mode]');
    await expect(page.locator('form[name="vps-filter"]')).toHaveCount(0);

    let row = vpsListRow(page, savedVpsId);
    await expect(row).toContainText(savedHostname);
    await expect(row.locator(`a[href*="run=restart"][href*="veid=${savedVpsId}"]`)).toBeVisible();
    await expect(row.locator(`a[href*="run=stop"][href*="veid=${savedVpsId}"]`)).toBeVisible();
    await expect(row.locator(`a[href*="page=console"][href*="veid=${savedVpsId}"]`)).toBeVisible();
    await expect(row.locator(`a[href*="action=delete"][href*="veid=${savedVpsId}"]`)).toHaveCount(0);
    await expect(row.locator('img[title="Shut down the VPS to be able to delete it"]')).toBeVisible();

    const source = page.url();
    page.once('dialog', async (dialog) => dialog.dismiss());
    await row.locator(`a[href*="run=restart"][href*="veid=${savedVpsId}"]`).click();
    await expect(page).toHaveURL(source);
    await expect(row).toBeVisible();

    await runMemberListAction(page, savedVpsId, 'restart', 'Restart of', 'running');
    await runMemberListAction(page, savedVpsId, 'stop', 'Shutdown VPS', 'stopped');

    await gotoVpsList(page);
    row = vpsListRow(page, savedVpsId);
    await expect(row.locator('img[title="Unable to restart"]')).toBeVisible();
    await expect(row.locator(`a[href*="run=start"][href*="veid=${savedVpsId}"]`)).toBeVisible();
    await expect(row.locator(`a[href*="action=delete"][href*="veid=${savedVpsId}"]`)).toBeVisible();

    await runMemberListAction(page, savedVpsId, 'start', 'Start of', 'running');
    await logout(page, fixtures.user.username);
  });

  test('user detail actions and forms submit expected core values', async ({ page }) => {
    expect(customVpsId).toBeTruthy();

    await login(page, fixtures.user);

    await gotoVpsDetail(page, customVpsId);
    const passwordForm = formByAction(page, 'action=passwd');
    await expect(passwordForm).toContainText('Warning: The password is generated randomly.');
    await expect(passwordForm).toContainText('This form is intended only for initial SSH access.');
    await expect(passwordForm).toContainText(
      'After logging in over SSH, you can change it using the passwd command.',
    );
    await expect(formByAction(page, 'action=netif')).toContainText('Routed veth');

    let bodyError;
    try {
      await switchLanguage(page, 'cs_CZ.utf8');
      await expect(passwordForm).toContainText('Varování: Heslo se generuje náhodně.');
      await expect(passwordForm).toContainText('Tento formulář slouží pouze pro první přístup přes SSH.');
      await expect(passwordForm).toContainText(
        'Po přihlášení přes SSH jej můžete změnit příkazem passwd.',
      );
      await expect(formByAction(page, 'action=netif')).toContainText('Routovaný veth');

      await test.step('VPS creation displays a storage refusal in Czech and allows editing the disk size', async () => {
        const { hostname, diskspace, message } = fixtures.vps.storageRefusal;
        const params = new URLSearchParams({
          page: 'adminvps',
          action: 'new-step-4',
          user: '',
          location: fixtures.location.id,
          os_template: fixtures.osTemplates.primary.id,
          ...fixtures.vps.resources,
          diskspace,
        });
        await page.goto(`/?${params}`, { waitUntil: 'domcontentloaded' });

        const form = formByAction(page, 'action=new-submit');
        await form.locator('input[name="hostname"]').fill(hostname);
        await form.locator('select[name="user_namespace_map"]').selectOption(String(fixtures.user.userNamespaceMap.id));
        await submitForm(form, 'Vytvořit VPS');

        await expect(page).toHaveURL(/[?&]action=new-submit(?:&|$)/);
        await expect(page.locator('html')).toHaveAttribute('lang', 'cs');
        await expect(page.locator('#perex h1')).toHaveText('Vytvoření VPS se nezdařilo');
        await expect(page.locator('#perex p')).toHaveText(`Chybová zpráva: ${message}`);
        await expect(form.locator('input[name="hostname"]')).toHaveValue(hostname);
        await expect(form.locator('select[name="node"]')).toHaveCount(0);

        await page.getByRole('link', { name: 'Zpět k parametrům', exact: true }).click();
        const resourceForm = page.locator('form[name="newvps-step3"]');
        const diskInput = resourceForm.locator('input[name="diskspace"]');
        await expect(diskInput).toHaveValue(String(diskspace));
        const smallerDisk = fixtures.vps.resources.diskspace;
        await diskInput.fill(String(smallerDisk));
        await submitForm(resourceForm);
        await expect(form).toHaveAttribute('action', new RegExp(`[?&]diskspace=${smallerDisk}(?:&|$)`));

        await gotoVpsDetail(page, customVpsId);
      });
    } catch (error) {
      bodyError = error;
      throw error;
    } finally {
      try {
        await switchLanguage(page, 'en_US.utf8');
      } catch (restoreError) {
        if (bodyError) {
          throw new AggregateError([bodyError, restoreError], 'Member detail assertions and language restoration failed', { cause: bodyError });
        }
        throw restoreError;
      }
    }

    await runDetailAction(page, customVpsId, 'force_restart', 'Force restart VPS', 'running');
    await runDetailAction(page, customVpsId, 'force_stop', 'Poweroff VPS', 'stopped');
    await runDetailAction(page, customVpsId, 'start', 'Start of', 'running');

    await openRemoteConsole(page, customVpsId);

    await setDnsResolverMode(page, customVpsId, 'manual');
    await setDnsResolverMode(page, customVpsId, 'managed');
    await setHostnameManual(page, customVpsId);
    await renameNetworkInterface(page, customVpsId, `ethuc${Date.now().toString(36).slice(-6)}`);
    await addAndRemoveRoutedIpAndHostAddress(page, customVpsId);
    await updateResources(page, customVpsId, {
      cpu: 2,
      memory: 1536,
      swap: 0,
    });
    await submitFeatures(page, customVpsId);
    await setStartMenuTimeout(page, customVpsId, 7);
    await setCgroupVersion(page, customVpsId, 'cgroup_any');
    await setAdminModifications(page, customVpsId, false);
    await setAdminModifications(page, customVpsId, true);
    await setMaintenanceWindowsUnified(page, customVpsId);
    await setMaintenanceWindowsPerDay(page, customVpsId);
    await setUserNamespaceMap(page, customVpsId, fixtures.user.alternateUserNamespaceMap.id);

    await logout(page, fixtures.user.username);
  });

  test('user reinstall, distribution, auto-update, and rescue boot forms work', async ({ page }) => {
    await login(page, fixtures.user);

    const vpsId = await createVps(page, fixtures, hostname('webui-reinstall'), {
      userNamespaceMapId: fixtures.user.userNamespaceMap.id,
    });

    await reinstallVpsWithOptions(page, vpsId, fixtures, {
      osTemplate: fixtures.osTemplates.reinstall,
      userData: { type: 'none' },
      cancel: true,
    });
    await gotoVpsDetail(page, vpsId);
    await expect(page.locator('#content-in h1')).toContainText(`VPS #${vpsId}`);

    await reinstallVpsWithOptions(page, vpsId, fixtures, {
      osTemplate: fixtures.osTemplates.reinstall,
      userData: { type: 'none' },
    });
    await reinstallVpsWithOptions(page, vpsId, fixtures, {
      osTemplate: fixtures.osTemplates.primary,
      userData: {
        type: 'custom',
        format: 'script',
        content: "#!/bin/sh\nprintf 'webui reinstall custom\\n' > /root/webui-reinstall-custom.txt\n",
      },
    });

    await setDistributionInformation(page, vpsId, fixtures.osTemplates.reinstall);
    await setOsTemplateAutoUpdate(page, vpsId, true);
    await setOsTemplateAutoUpdate(page, vpsId, false);
    await bootFromTemplate(page, vpsId, fixtures.osTemplates.primary);

    await logout(page, fixtures.user.username);
  });
});
