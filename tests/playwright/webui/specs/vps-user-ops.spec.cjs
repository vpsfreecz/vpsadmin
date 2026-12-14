const { test, expect } = require('@playwright/test');

const { readFixtures } = require('../lib/fixtures.cjs');
const { mockJourney } = require('../lib/mock-journey.cjs');
const { login, logout } = require('../lib/pages/auth.cjs');
const {
  bootConsoleRescue,
  expectConsoleIframe,
  expectConsoleRootLogin,
  generateConsoleRootPassword,
  runConsoleVpsAction,
} = require('../lib/pages/console.cjs');
const {
  cloneVps,
  createVps,
  deleteStoppedVps,
  expectUserAdminOnlyControlsHidden,
  previewVpsSwap,
  stopVpsIfRunning,
  submitVpsSwapPreview,
} = require('../lib/pages/vps.cjs');

const fixtures = readFixtures();
test.describe.configure({ mode: 'serial' });
mockJourney(test, 'vps-user-ops');
const smallResources = {
  diskspace: 1024,
};

function hostname(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function createOptions(options = {}) {
  return {
    ...options,
    resources: {
      ...smallResources,
      ...(options.resources || {}),
    },
    userNamespaceMapId: options.userNamespaceMapId || fixtures.user.userNamespaceMap.id,
  };
}

function secondaryLocationId() {
  const secondary = fixtures.locations && fixtures.locations.secondary;

  if (!secondary || !secondary.id || secondary.id === fixtures.location.id) {
    throw new Error('vps-user-ops requires a secondary location fixture');
  }

  return secondary.id;
}

test.describe.serial('VPS user side operations and console coverage', () => {
  test.setTimeout(30 * 60 * 1000);

  test('user clone, swap, delete, and admin gating flows work', async ({ page }) => {
    await login(page, fixtures.user);

    const sourceVpsId = await createVps(page, fixtures, hostname('webui-clone-src'), createOptions());
    await expectUserAdminOnlyControlsHidden(page, sourceVpsId);

    const clonedHostname = hostname('webui-clone-copy');
    const clonedVpsId = await cloneVps(page, fixtures, sourceVpsId, clonedHostname, {
      dataset_plans: false,
      features: false,
      locationId: secondaryLocationId(),
      resources: false,
      stop: false,
    });
    expect(clonedVpsId).not.toBe(sourceVpsId);

    await previewVpsSwap(page, sourceVpsId, clonedVpsId);
    await submitVpsSwapPreview(page, sourceVpsId, clonedVpsId);
    const deleteVpsId = await createVps(page, fixtures, hostname('webui-delete'), createOptions());
    await stopVpsIfRunning(page, deleteVpsId);
    await deleteStoppedVps(page, deleteVpsId);

    await logout(page, fixtures.user.username);
  });

  test('user console sidebar controls use the API', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await login(page, fixtures.user);

    const vpsId = await createVps(
      page,
      fixtures,
      hostname('webui-console-ops'),
      createOptions({ resources: fixtures.vps.resources }),
    );

    const themeRadio = (theme) => page.locator(`#theme-controls input[value="${theme}"]`);
    await themeRadio('dark').check();
    let iframeLoads = 0;
    const countIframeLoads = (request) => {
      if (request.isNavigationRequest() && new URL(request.url()).pathname === `/console/${vpsId}`) iframeLoads++;
    };
    page.on('request', countIframeLoads);
    expect(await expectConsoleIframe(page, vpsId)).toBe(true);

    const iframe = page.locator('#vpsadmin-console-frame');
    const child = iframe.contentFrame();
    const body = child.locator('body');
    const key = child.locator('.simple-keyboard-main .hg-button').first();
    const src = await iframe.getAttribute('src');
    expect(new URL(src).searchParams.getAll('parent_origin')).toEqual([new URL(page.url()).origin]);
    await expect(child.locator('html')).toHaveAttribute('data-theme', 'dark');
    const term = await body.evaluateHandle(() => window.remoteConsole.term);
    const expectTheme = async (theme) => {
      const dark = theme === 'dark';
      await expect(child.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(body).toHaveCSS('background-color', dark ? 'rgb(17, 31, 51)' : 'rgb(255, 255, 255)');
      await expect(key).toHaveCSS('background-color', dark ? 'rgb(31, 57, 89)' : 'rgb(255, 255, 255)');
      expect(await term.evaluate((terminal) => terminal.options.theme.background)).toBe(dark ? '#111f33' : '#ffffff');
      expect(await body.evaluate((_, original) => window.remoteConsole.term === original, term)).toBe(true);
      await expect(iframe).toHaveAttribute('src', src);
    };

    await expectTheme('dark');
    for (const control of [page.locator('#boot-button'), page.locator('#aside').getByRole('button', { name: 'Generate password' })]) {
      await expect(control).toHaveCSS('padding-top', '2px');
      await expect(control).toHaveCSS('padding-left', '6px');
    }
    await expect(page.locator('#aside > h3').first()).toHaveText('Manage VPS');
    const consoleControls = page.locator('#aside > .sidebar-fragments');
    const status = consoleControls.locator('#vps-action-status');
    await expect(status).toHaveAttribute('role', 'status');
    await expect(status).toBeEmpty();
    await expect(status).toHaveCSS('display', 'block');
    await expect(status).toHaveCSS('height', '0px');
    await expect(status).toHaveCSS('margin', '0px');
    await page.evaluate(() => window.vps_action_status('Start...'));
    await expect(status).toHaveText('Start...');
    await expect(status).toBeVisible();
    await page.evaluate(() => window.vps_action_status(''));
    await expect(consoleControls.getByRole('button', { name: 'Generate password' })).toBeVisible();
    const mountpoint = consoleControls.locator('input[name="root_mountpoint"]');
    const { input, cell, select, selectCell, table, sidebar } = await mountpoint.evaluate((element) => {
      const contentEdges = (container) => {
        const { left, right } = container.getBoundingClientRect();
        const style = getComputedStyle(container);
        return {
          left: left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
          right: right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
        };
      };
      const rescueTable = element.closest('table');
      const distribution = rescueTable.querySelector('select[name="os_template"]');
      return {
        input: element.getBoundingClientRect().toJSON(),
        cell: contentEdges(element.closest('td')),
        select: distribution.getBoundingClientRect().toJSON(),
        selectCell: contentEdges(distribution.closest('td')),
        table: rescueTable.getBoundingClientRect().toJSON(),
        sidebar: contentEdges(element.closest('.sidebar-fragments')),
      };
    });
    expect(input.left, 'mountpoint left edge').toBeGreaterThanOrEqual(cell.left - 1);
    expect(input.right, 'mountpoint right edge').toBeLessThanOrEqual(cell.right + 1);
    expect(select.left, 'distribution select left edge').toBeGreaterThanOrEqual(selectCell.left - 1);
    expect(select.right, 'distribution select right edge').toBeLessThanOrEqual(selectCell.right + 1);
    expect(table.left, 'rescue table left edge').toBeGreaterThanOrEqual(sidebar.left - 1);
    expect(table.right, 'rescue table right edge').toBeLessThanOrEqual(sidebar.right + 1);
    const mainKeyboard = child.locator('.simple-keyboard-main');
    const shift = mainKeyboard.locator('[data-skbtn="{shiftleft}"]');
    await shift.click();
    await expect(mainKeyboard.locator('[data-skbtn="Q"]')).toBeVisible();
    await themeRadio('light').check();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expectTheme('light');
    await themeRadio('auto').check();
    await expectTheme('dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expectTheme('light');
    await expect(mainKeyboard.locator('[data-skbtn="Q"]')).toBeVisible();
    await shift.click();
    await expect(mainKeyboard.locator('[data-skbtn="q"]')).toBeVisible();
    await expect(child.locator('.xterm-rows')).toContainText('fixture login:');
    expect(iframeLoads).toBe(1);
    page.off('request', countIframeLoads);
    await term.dispose();

    const password = await generateConsoleRootPassword(page, vpsId);
    await expectConsoleRootLogin(page, vpsId, password);
    await bootConsoleRescue(page, vpsId, fixtures.osTemplates.reinstall.id);
    await runConsoleVpsAction(page, vpsId, 'restart', 'Restart', 'running');
    await runConsoleVpsAction(page, vpsId, 'force_restart', 'Reset', 'running');
    await runConsoleVpsAction(page, vpsId, 'stop', 'Shutdown', 'stopped');
    await runConsoleVpsAction(page, vpsId, 'start', 'Start', 'running');
    await runConsoleVpsAction(page, vpsId, 'force_stop', 'Poweroff', 'stopped');

    await logout(page, fixtures.user.username);
  });
});
