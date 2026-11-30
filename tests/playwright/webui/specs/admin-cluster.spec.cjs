const { test, expect } = require('@playwright/test');

const { readFixtures } = require('../lib/fixtures.cjs');
const { mockJourney } = require('../lib/mock-journey.cjs');
const { login, logout } = require('../lib/pages/auth.cjs');
const {
  expectNotification,
  formByAction,
  submitForm,
} = require('../lib/pages/webui.cjs');
const {
  actionLink,
  content,
  fillIfPresent,
  gotoCluster,
  heading,
  linkParam,
  rowWithText,
  selectIfPresent,
  setCheckbox,
} = require('../lib/pages/cluster.cjs');

const fixtures = readFixtures();
mockJourney(test, 'admin-cluster');
let clusterAdmin;
test.beforeAll(() => { clusterAdmin = fixtures.clusterAdmin; });

function requireClusterAdminFixtures() {
  if (
    !clusterAdmin
    || !clusterAdmin.environment
    || !clusterAdmin.locations
    || !clusterAdmin.networks
    || !clusterAdmin.dnsResolver
    || !clusterAdmin.resourcePackage
    || !clusterAdmin.osTemplate
    || !clusterAdmin.eventLog
    || !clusterAdmin.helpBox
  ) {
    throw new Error('admin cluster coverage requires fixtures.clusterAdmin');
  }

  return clusterAdmin;
}

function currentResourceId(page) {
  return new URL(page.url()).searchParams.get('id');
}

async function gotoNode(page, nodeId, action = null) {
  const query = new URLSearchParams({
    page: 'node',
    id: String(nodeId),
  });

  if (action) {
    query.set('action', action);
  }

  await page.goto(`/?${query.toString()}`, { waitUntil: 'domcontentloaded' });
}

async function tableLayout(page, selector) {
  return page.locator(selector).evaluate((table) => {
    const tableRect = table.getBoundingClientRect();
    const contentRect = table.closest('#content-in').getBoundingClientRect();

    return {
      clientWidth: table.clientWidth,
      contentRight: contentRect.right,
      right: tableRect.right,
      scrollWidth: table.scrollWidth,
    };
  });
}

async function expectTableWithinContent(page, selector) {
  const layout = await tableLayout(page, selector);

  expect(layout.right).toBeLessThanOrEqual(layout.contentRight + 1);
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
}

async function switchLanguage(page, locale) {
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.locator(`#langbox a[href*="newlang=${encodeURIComponent(locale)}"]`).click(),
  ]);
}

async function expectNetworkAlignment(row) {
  await expect(row.locator('td')).toHaveCount(4);
  await expect(row.locator('dl.inline.network-properties')).toHaveCount(1);
  await expect(row.locator('dl.inline.network-usage')).toHaveCount(1);
  const layout = await row.evaluate((element) => {
    const bounds = (node) => {
      const { top, bottom, left, right } = node.getBoundingClientRect();
      return { top, bottom, left, right };
    };
    const textBounds = (node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return bounds(range);
    };
    return {
      cells: [...element.children].map((cell) => ({
        overflow: cell.scrollWidth - cell.clientWidth,
        verticalAlign: getComputedStyle(cell).verticalAlign,
      })),
      groups: [...element.querySelectorAll('dl.inline')].map((list) => ({
        counts: list.classList.contains('network-usage'),
        bounds: bounds(list),
        cell: bounds(list.parentElement),
        display: getComputedStyle(list).display,
        margins: ['marginTop', 'marginRight', 'marginBottom', 'marginLeft']
          .map((name) => getComputedStyle(list)[name]),
        rowGap: parseFloat(getComputedStyle(list).rowGap),
        pairs: [...list.querySelectorAll('dt')].map((label) => {
          const value = label.nextElementSibling;
          return {
            label: bounds(label),
            labelText: textBounds(label),
            labelWeight: getComputedStyle(label).fontWeight,
            value: bounds(value),
            valueText: textBounds(value),
            valueAlign: getComputedStyle(value).textAlign,
            countWeight: value.querySelector('strong')
              ? getComputedStyle(value.querySelector('strong')).fontWeight : null,
          };
        }),
      })),
    };
  });
  for (const cell of layout.cells) {
    expect(cell.verticalAlign).toBe('top');
    expect(cell.overflow).toBeLessThanOrEqual(1);
  }
  expect(Math.abs(layout.groups[0].bounds.top - layout.groups[1].bounds.top)).toBeLessThanOrEqual(1);
  for (const group of layout.groups) {
    expect(group.display).toBe('grid');
    expect(group.margins).toEqual(['0px', '0px', '0px', '0px']);
    expect(group.rowGap).toBe(5);
    expect(group.pairs).toHaveLength(group.counts ? 5 : 3);
    expect(group.bounds.left).toBeGreaterThanOrEqual(group.cell.left);
    expect(group.bounds.right).toBeLessThanOrEqual(group.cell.right);
    for (const [index, pair] of group.pairs.entries()) {
      expect(pair.labelWeight).toBe('400');
      expect(pair.valueAlign).toBe(group.counts ? 'right' : 'left');
      expect(pair.value.left - pair.label.right).toBeGreaterThanOrEqual(9);
      expect(Math.abs(pair.label.top - pair.value.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(pair.labelText.left - pair.label.left)).toBeLessThanOrEqual(1);
      expect(pair.labelText.right).toBeLessThanOrEqual(pair.label.right + 1);
      expect(pair.valueText.left).toBeGreaterThanOrEqual(pair.value.left - 1);
      expect(pair.valueText.right).toBeLessThanOrEqual(pair.value.right + 1);
      expect(pair.valueText.bottom).toBeLessThanOrEqual(group.cell.bottom + 1);
      const edge = group.counts ? 'right' : 'left';
      expect(Math.abs(pair.valueText[edge] - pair.value[edge])).toBeLessThanOrEqual(1);
      if (group.counts) {
        expect(Number(pair.countWeight)).toBeGreaterThanOrEqual(700);
        expect(Math.abs(pair.valueText.right - group.pairs[0].valueText.right)).toBeLessThanOrEqual(1);
      }
      if (index > 0) {
        const previous = group.pairs[index - 1];
        expect(Math.abs(pair.label.top - Math.max(previous.label.bottom, previous.value.bottom)
          - group.rowGap)).toBeLessThanOrEqual(1);
      }
    }
  }
}

function resourcePackageItemRow(page, resourceLabel) {
  return page.locator('table.table-style01 tr', {
    has: page.locator('a[href*="resource_packages_item_edit"]'),
    hasText: resourceLabel,
  }).first();
}

async function submitLocationNetworkAdd(page, action, fixedParam, selectName, selectValue) {
  await gotoCluster(page, action, fixedParam);
  const form = formByAction(page, `action=${action}`);
  await expect(form).toBeVisible();
  await form.locator(`select[name="${selectName}"]`).selectOption(String(selectValue));
  await fillIfPresent(form, 'input[name="priority"]', '41');
  await setCheckbox(form, 'autopick', true);
  await setCheckbox(form, 'userpick', true);
  await submitForm(form, 'Add');
}

async function editLocationNetwork(page, rowText, priority) {
  const row = rowWithText(page, rowText);
  await expect(row).toBeVisible();
  await actionLink(row, 'location_network_edit').click();

  const form = formByAction(page, 'action=location_network_edit');
  await expect(form).toBeVisible();
  await fillIfPresent(form, 'input[name="priority"]', String(priority));
  await setCheckbox(form, 'autopick', true);
  await setCheckbox(form, 'userpick', false);
  await submitForm(form, 'Save');
  await expectNotification(page, 'Changes saved');
  await expect(form.locator('input[name="priority"]')).toHaveValue(String(priority));
}

async function fillTemplateForm(form, template, osFamilyId) {
  await selectIfPresent(form, 'os_family', osFamilyId);
  await fillIfPresent(form, 'input[name="label"]', template.label);
  await fillIfPresent(form, 'textarea[name="info"]', 'Webui cluster template coverage');
  await setCheckbox(form, 'enabled', true);
  await setCheckbox(form, 'supported', true);
  await fillIfPresent(form, 'input[name="order"]', '500');
  await selectIfPresent(form, 'hypervisor_type', 'vpsadminos');
  await selectIfPresent(form, 'cgroup_version', 'cgroup_any');
  await setCheckbox(form, 'manage_hostname', true);
  await setCheckbox(form, 'manage_dns_resolver', true);
  await setCheckbox(form, 'enable_script', true);
  await setCheckbox(form, 'enable_cloud_init', true);
  await fillIfPresent(form, 'input[name="vendor"]', template.vendor);
  await fillIfPresent(form, 'input[name="variant"]', template.variant);
  await fillIfPresent(form, 'input[name="arch"]', template.arch);
  await fillIfPresent(form, 'input[name="distribution"]', template.distribution);
  await fillIfPresent(form, 'input[name="version"]', template.version);
  await fillIfPresent(form, 'textarea[name="config"]', '{}');
}

test.describe.serial('admin cluster browser coverage', () => {
  test('overview, environment, location, node, VPS, network, and IP lists render', async ({ page }) => {
    const c = requireClusterAdminFixtures();

    await login(page, fixtures.admin);

    await gotoCluster(page);
    await expect(heading(page)).toContainText('Manage Cluster');
    await expect(content(page)).toContainText('Summary');
    await expect(content(page)).toContainText('Node list');
    await expect(content(page)).toContainText(fixtures.node.domainName);
    await expect(page.locator(
      `#cluster_node_list a[href="?page=node&id=${fixtures.node.id}"]`,
    )).toHaveText(fixtures.node.domainName);
    await expect(page.locator(
      `#cluster_node_list a[href*="action=kernel_history"][href*="id=${fixtures.node.id}"]`,
    )).toBeVisible();

    await gotoCluster(page, 'vps');
    await expect(content(page)).toContainText('Node list');
    await expect(content(page)).toContainText('Free');
    await expect(page.locator(
      `#cluster_node_list a[href="?page=node&id=${fixtures.node.id}"]`,
    )).toHaveText(fixtures.node.domainName);

    await gotoCluster(page, 'environments');
    await expect(content(page)).toContainText('Environments');
    await expect(rowWithText(page, c.environment.label)).toBeVisible();

    await gotoCluster(page, 'locations');
    await expect(content(page)).toContainText('Cluster locations list');
    await expect(rowWithText(page, c.locations.base.label)).toBeVisible();

    await gotoCluster(page, 'networks');
    await expect(content(page)).toContainText('Networks');
    await expect(rowWithText(page, c.networks.networkToLocation.label)).toBeVisible();

    await gotoCluster(page, 'ip_addresses');
    await expect(content(page)).toContainText('Routable IP Addresses');
    await expect(page.locator('form[name="ip-filter"]')).toBeVisible();

    await gotoCluster(page, 'host_ip_addresses');
    await expect(content(page)).toContainText('Host IP Addresses');
    await expect(page.locator('form[name="ip-filter"]')).toBeVisible();

    await logout(page, fixtures.admin.username);
  });

  test('system config edits one setting and localizes labels and choices', async ({ page }) => {
    requireClusterAdminFixtures();

    await login(page, fixtures.admin);
    await gotoCluster(page, 'sysconfig');
    await expect(content(page)).toContainText('System config');
    await expect(content(page)).toContainText('API URL');
    await expect(formByAction(page, 'action=sysconfig_save')).toHaveCount(0);

    const editHref = await page.locator('a[href*="action=sysconfig_edit"][href*="name=mode"]').first().getAttribute('href');
    const editIcon = page.locator('a[href*="action=sysconfig_edit"][href*="name=mode"]').first().getByRole('img', { name: 'Edit', exact: true });
    await expect(editIcon).toHaveAttribute('src', 'template/icons/edit.png');
    await expect(editIcon.locator('..')).toHaveAttribute('title', 'Edit');
    await expect(editIcon.locator('xpath=ancestor::tr/following-sibling::tr[1]').locator('code')).toBeVisible();
    const editUrl = new URL(editHref, page.url());
    const category = editUrl.searchParams.get('category');
    const warningUrl = new URL(editUrl);
    warningUrl.searchParams.set('name', 'warning_limit');
    const saves = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (request.method() === 'POST' && url.searchParams.get('action') === 'sysconfig_save') {
        saves.push([url.searchParams.get('category'), url.searchParams.get('name')]);
      }
    });

    await page.goto(warningUrl.toString());
    const warning = await page.locator(`input[name="${category}:warning_limit"]`).inputValue();
    await page.getByRole('link', { name: 'Cancel', exact: true }).click();
    await page.goto(editUrl.toString());
    let form = formByAction(page, 'action=sysconfig_save');
    await expect(form.getByRole('link', { name: 'Cancel', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back', exact: true })).toBeVisible();
    let mode = form.locator('select[name^="sysconfig_choices["][name$=":mode]"]');
    await expect(mode).toHaveCount(1);
    await expect(mode.locator('option')).toHaveText([
      'Observation only', 'Warnings only', 'Warnings and automatic shutdown',
    ]);
    const originalValue = await mode.inputValue();
    const changedValue = originalValue === JSON.stringify('notify') ? JSON.stringify('observe') : JSON.stringify('notify');
    await mode.selectOption(changedValue);
    await page.getByRole('link', { name: 'Cancel', exact: true }).click();
    expect(saves).toEqual([]);

    await page.goto(editUrl.toString());
    form = formByAction(page, 'action=sysconfig_save');
    mode = form.locator('select[name^="sysconfig_choices["]');
    await expect(mode).toHaveValue(originalValue);
    await submitForm(form, 'Save');
    await expectNotification(page, 'Changes saved');

    await page.goto(editUrl.toString());
    form = formByAction(page, 'action=sysconfig_save');
    await form.locator('select[name^="sysconfig_choices["]').selectOption(changedValue);
    await submitForm(form, 'Save');
    await expectNotification(page, 'Changes saved');
    await page.goto(editUrl.toString());
    form = formByAction(page, 'action=sysconfig_save');
    await expect(form.locator('select[name^="sysconfig_choices["]')).toHaveValue(changedValue);
    await form.locator('select[name^="sysconfig_choices["]').selectOption(originalValue);
    await submitForm(form, 'Save');
    await expectNotification(page, 'Changes saved');
    expect(saves).toEqual([[category, 'mode'], [category, 'mode'], [category, 'mode']]);

    await page.goto(warningUrl.toString());
    await expect(page.locator(`input[name="${category}:warning_limit"]`)).toHaveValue(warning);
    await page.getByRole('link', { name: 'Cancel', exact: true }).click();
    await switchLanguage(page, 'cs_CZ.utf8');
    await expect(content(page)).toContainText('URL API');
    await expect(content(page)).toContainText('Globální režim pravidla');
    await page.goto(editUrl.toString());
    form = formByAction(page, 'action=sysconfig_save');
    await expect(form.locator('select[name^="sysconfig_choices["] option')).toHaveText([
      'Pouze sledování', 'Pouze upozornění', 'Upozornění a automatické vypnutí',
    ]);
    await expect(form.getByRole('link', { name: 'Zrušit', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Zpět', exact: true })).toBeVisible();
    await expect(form.locator('select[name^="sysconfig_choices["]')).toHaveValue(originalValue);
    await page.getByRole('link', { name: 'Zrušit', exact: true }).click();
    await switchLanguage(page, 'en_US.utf8');

    await logout(page, fixtures.admin.username);
  });

  test('network availability uses confirmed POST targets and retains inventory in both directions', async ({ page }, testInfo) => {
    const network = requireClusterAdminFixtures().networks.networkToLocation;
    await login(page, fixtures.admin);
    await gotoCluster(page, 'network_enabled', { network: network.id });
    let form = formByAction(page, 'action=network_enabled');
    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute('method', /post/i);
    await expect(form).toContainText(`#${network.id}`);
    await expect(form).toContainText('Assigned');
    await expect(form).toContainText('Owned');
    await expect(form).toContainText('Existing service continues');
    await expect(form.locator('input[name="enabled"]')).toHaveValue('0');
    // GET renders a confirmation form; it cannot toggle availability.
    await page.reload();
    await expect(form.locator('input[name="enabled"]')).toHaveValue('0');
    await form.locator('input[name="confirm"]').check();
    await submitForm(form, 'Disable this network');
    await expectNotification(page, 'Changes saved');
    const networkRow = rowWithText(page, network.label);
    await expect(networkRow.locator('td')).toHaveCount(4);
    await expect(networkRow.locator('[data-network-count="available_to_users"]')).toHaveText('0');
    const enabledIcon = networkRow.locator('td').filter({
      has: page.locator(`a[href="?page=cluster&action=network_enabled&network=${network.id}"]`),
    }).locator('[data-network-enabled] img');
    await expect(enabledIcon).toHaveCount(1);
    await expect(enabledIcon).toHaveAttribute('src', 'template/icons/transact_fail.png');
    try {
      for (const [language, locale, properties, usage] of [
        ['en', 'en_US.utf8', 'Properties', 'IP usage'],
        ['cs', 'cs_CZ.utf8', 'Vlastnosti', 'Využití IP'],
      ]) {
        await switchLanguage(page, locale);
        await expect(page.locator('html')).toHaveAttribute('lang', language);
        await expect(page.locator('#network-list th').nth(1)).toHaveText(properties);
        await expect(page.locator('#network-list th').nth(2)).toHaveText(usage);
        await networkRow.scrollIntoViewIfNeeded();
        await expectTableWithinContent(page, '#network-list');
        await expectNetworkAlignment(networkRow);
        await expect(networkRow.locator('[data-network-count="available_to_users"]')).toHaveText('0');
        await expect(enabledIcon).toHaveAttribute('src', 'template/icons/transact_fail.png');
        await expect(networkRow.locator('a[href*="action=ip_addresses"]')).toBeVisible();
        await expect(networkRow.locator('a[href*="action=network_locations"]')).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath(`network-list-alignment-${language}.png`), fullPage: false });
        await expectNetworkAlignment(networkRow);
      }
    } finally {
      await switchLanguage(page, 'en_US.utf8');
    }
    await gotoCluster(page, 'network_enabled', { network: network.id });
    form = formByAction(page, 'action=network_enabled');
    await expect(form.locator('input[name="enabled"]')).toHaveValue('1');
    await form.locator('input[name="confirm"]').check();
    await submitForm(form, 'Enable this network');
    await expectNotification(page, 'Changes saved');
    await expect(enabledIcon).toHaveAttribute('src', 'template/icons/transact_ok.png');
    await logout(page, fixtures.admin.username);
    await login(page, fixtures.user);
    await gotoCluster(page, 'network_enabled', { network: network.id });
    await expect(formByAction(page, 'action=network_enabled')).toHaveCount(0);
    await logout(page, fixtures.user.username);
  });

  test('DNS resolver create, edit, and delete work from cluster admin', async ({ page }) => {
    const c = requireClusterAdminFixtures();

    await login(page, fixtures.admin);

    await gotoCluster(page, 'dns');
    await expect(content(page)).toContainText('DNS Servers list');

    await gotoCluster(page, 'dns_new');
    let form = formByAction(page, 'action=dns_new_save');
    await expect(form).toBeVisible();
    await form.locator('input[name="dns_ip"]').fill(c.dnsResolver.ip);
    await form.locator('input[name="dns_label"]').fill(c.dnsResolver.label);
    await setCheckbox(form, 'dns_is_universal', true);
    await submitForm(form, 'Save changes');
    await expectNotification(page, 'DNS server added');
    await expect(rowWithText(page, c.dnsResolver.label)).toBeVisible();

    let row = rowWithText(page, c.dnsResolver.label);
    await actionLink(row, 'dns_edit').click();
    form = formByAction(page, 'action=dns_edit_save');
    await expect(form).toBeVisible();
    await form.locator('input[name="dns_ip"]').fill(c.dnsResolver.updatedIp);
    await form.locator('input[name="dns_label"]').fill(c.dnsResolver.updatedLabel);
    await setCheckbox(form, 'dns_is_universal', true);
    await submitForm(form, 'Save changes');
    await expectNotification(page, 'DNS server updated');
    await expect(rowWithText(page, c.dnsResolver.updatedLabel)).toBeVisible();

    row = rowWithText(page, c.dnsResolver.updatedLabel);
    await actionLink(row, 'dns_delete').click();
    form = formByAction(page, 'action=dns_delete');
    await expect(form).toBeVisible();
    await submitForm(form, 'Delete');
    await expectNotification(page, 'DNS server deleted');
    await expect(rowWithText(page, c.dnsResolver.updatedLabel)).toHaveCount(0);

    await logout(page, fixtures.admin.username);
  });

  test('environment edit and location create/edit forms save', async ({ page }) => {
    const c = requireClusterAdminFixtures();
    const created = c.locations.create;

    await login(page, fixtures.admin);

    await gotoCluster(page, 'env_edit', { id: c.environment.id });
    let form = formByAction(page, `action=env_save&id=${c.environment.id}`);
    await expect(form).toBeVisible();
    await fillIfPresent(form, 'textarea[name="description"]', c.environment.updatedDescription);
    await submitForm(form, 'Save');
    await expectNotification(page, 'Environment updated');
    await expect(rowWithText(page, c.environment.label)).toBeVisible();

    await gotoCluster(page, 'location_new');
    form = formByAction(page, 'action=location_new_save');
    await expect(form).toBeVisible();
    await form.locator('input[name="location_label"]').fill(created.label);
    await fillIfPresent(form, 'textarea[name="description"]', created.description);
    await form.locator('select[name="environment"]').selectOption(String(c.environment.id));
    await setCheckbox(form, 'has_ipv6', false);
    await form.locator('input[name="remote_console_server"]').fill(created.remoteConsoleServer);
    await form.locator('input[name="domain"]').fill(created.domain);
    await submitForm(form, 'Save changes');
    await expectNotification(page, 'Location created');

    let row = rowWithText(page, created.label);
    await expect(row).toBeVisible();
    await actionLink(row, 'location_edit').click();
    form = formByAction(page, 'action=location_edit_save');
    await expect(form).toBeVisible();
    await form.locator('input[name="location_label"]').fill(created.editedLabel);
    await fillIfPresent(form, 'textarea[name="description"]', created.editedDescription);
    await setCheckbox(form, 'has_ipv6', false);
    await form.locator('input[name="remote_console_server"]').fill(created.remoteConsoleServer);
    await form.locator('input[name="domain"]').fill(created.editedDomain);
    await submitForm(form, 'Save changes');
    await expectNotification(page, 'Changes saved');
    await expect(rowWithText(page, created.editedLabel)).toBeVisible();

    await logout(page, fixtures.admin.username);
  });

  test('resource package and item create, edit, and delete work', async ({ page }) => {
    const c = requireClusterAdminFixtures();
    const pkg = c.resourcePackage;

    await login(page, fixtures.admin);

    await gotoCluster(page, 'resource_packages');
    await expect(content(page)).toContainText('Cluster resource packages');

    await gotoCluster(page, 'resource_packages_new');
    let form = formByAction(page, 'action=resource_packages_new');
    await expect(form).toBeVisible();
    await form.locator('input[name="label"]').fill(pkg.label);
    await submitForm(form, 'Create');
    await expectNotification(page, 'Package created');
    const packageId = currentResourceId(page);

    form = formByAction(page, `action=resource_packages_edit&id=${packageId}`);
    await expect(form).toBeVisible();
    await form.locator('input[name="label"]').fill(pkg.updatedLabel);
    await submitForm(form, 'Update');
    await expectNotification(page, 'Package updated');
    form = formByAction(page, `action=resource_packages_edit&id=${packageId}`);
    await expect(form.locator('input[name="label"]')).toHaveValue(pkg.updatedLabel);

    form = formByAction(page, `action=resource_packages_item_add&id=${packageId}`);
    await expect(form).toBeVisible();
    await form.locator('select[name="cluster_resource"]').selectOption(String(pkg.resourceId));
    await form.locator('input[name="value"]').fill('2');
    await submitForm(form, 'Add');
    await expect(resourcePackageItemRow(page, pkg.resourceLabel)).toContainText('2');

    let row = resourcePackageItemRow(page, pkg.resourceLabel);
    const itemId = await linkParam(actionLink(row, 'resource_packages_item_edit'), 'item');
    await actionLink(row, 'resource_packages_item_edit').click();
    form = formByAction(page, 'action=resource_packages_item_edit');
    await expect(form).toBeVisible();
    await form.locator('input[name="value"]').fill('3');
    await submitForm(form, 'Save');
    await expect(resourcePackageItemRow(page, pkg.resourceLabel)).toContainText('3');

    await gotoCluster(page, 'resource_packages_item_delete', {
      id: packageId,
      item: itemId,
    });
    form = formByAction(page, 'action=resource_packages_item_delete');
    await expect(form).toBeVisible();
    await setCheckbox(form, 'confirm', true, { required: true });
    await submitForm(form, 'Remove');
    await expect(resourcePackageItemRow(page, pkg.resourceLabel)).toHaveCount(0);

    await gotoCluster(page, 'resource_packages_delete', { id: packageId });
    form = formByAction(page, 'action=resource_packages_delete');
    await expect(form).toBeVisible();
    await setCheckbox(form, 'confirm', true, { required: true });
    await submitForm(form, 'Remove');
    await expect(rowWithText(page, pkg.updatedLabel)).toHaveCount(0);

    await logout(page, fixtures.admin.username);
  });

  test('location-network and IP address admin flows work', async ({ page }) => {
    const c = requireClusterAdminFixtures();
    const netToLoc = c.networks.networkToLocation;
    const locToNet = c.networks.locationToNetwork;
    const ipNet = c.networks.ipAdd;
    const otherLocation = c.locations.other;

    await login(page, fixtures.admin);

    await gotoCluster(page, 'network_locations', { network: netToLoc.id });
    await expect(content(page)).toContainText('Network locations');
    await expect(rowWithText(page, c.locations.base.label)).toBeVisible();

    await submitLocationNetworkAdd(
      page,
      'location_network_add_loctonet',
      { network: netToLoc.id },
      'location',
      otherLocation.id,
    );
    await expectNotification(page, 'Location added to network');
    await editLocationNetwork(page, otherLocation.label, 42);
    await gotoCluster(page, 'network_locations', { network: netToLoc.id });
    await expect(content(page)).toContainText('Network locations');
    await expect(rowWithText(page, otherLocation.label)).toBeVisible();

    await gotoCluster(page, 'location_networks', { location: otherLocation.id });
    await expect(content(page)).toContainText('Location networks');

    await submitLocationNetworkAdd(
      page,
      'location_network_add_nettoloc',
      { location: otherLocation.id },
      'network',
      locToNet.id,
    );
    await expectNotification(page, 'Network added to location');
    await editLocationNetwork(page, locToNet.label, 43);
    await gotoCluster(page, 'location_networks', { location: otherLocation.id });
    await expect(content(page)).toContainText('Location networks');
    await expect(rowWithText(page, locToNet.label)).toBeVisible();

    await gotoCluster(page, 'ipaddr_add');
    let form = formByAction(page, 'action=ipaddr_add2');
    await expect(form).toBeVisible();
    await form.locator('textarea[name="ip_addresses"]').fill(ipNet.address);
    await form.locator('select[name="network"]').selectOption(String(ipNet.id));
    await submitForm(form, 'Add');
    await expectNotification(page, 'IP addresses added');

    await gotoCluster(page, 'ip_addresses', {
      list: 1,
      limit: 20,
      network: ipNet.id,
      v: 4,
    });
    await expect(content(page)).toContainText('Routable IP Addresses');
    await expect(rowWithText(page, ipNet.hostAddress)).toBeVisible();

    await gotoCluster(page, 'host_ip_addresses', {
      list: 1,
      limit: 20,
      network: ipNet.id,
      assigned: 'n',
      v: 4,
    });
    await expect(content(page)).toContainText('Host IP Addresses');
    await expect(rowWithText(page, ipNet.hostAddress)).toBeVisible();

    await logout(page, fixtures.admin.username);
  });

  test('OS template and node administration forms render', async ({ page }) => {
    const c = requireClusterAdminFixtures();
    const template = c.osTemplate;

    await login(page, fixtures.admin);

    await gotoCluster(page, 'templates');
    await expect(content(page)).toContainText('Templates list');
    await expect(rowWithText(page, fixtures.osTemplates.primary.label)).toBeVisible();

    await gotoCluster(page, 'templates_edit', { id: fixtures.osTemplates.primary.id });
    let form = formByAction(page, 'action=templates_edit');
    await expect(form).toBeVisible();
    await submitForm(form, 'Save changes');
    await expectNotification(page, 'Changes saved');

    await gotoCluster(page, 'template_register');
    form = formByAction(page, 'action=template_register');
    await expect(form).toBeVisible();
    await fillTemplateForm(form, template, template.osFamilyId);
    await expect(form.locator('input[name="label"]')).toHaveValue(template.label);
    await expect(form.locator('input[name="vendor"]')).toHaveValue(template.vendor);
    await expect(form.locator('input[name="arch"]')).toHaveValue(template.arch);

    await gotoCluster(page, 'newnode');
    await expect(content(page)).toContainText('Register new server into cluster');
    form = formByAction(page, 'action=newnode_save');
    await expect(form).toBeVisible();
    await expect(form.locator('input[name="name"]')).toBeVisible();
    await expect(form.locator('input[name="ip_addr"]')).toBeVisible();
    await expect(form.locator('input[name="cpus"]')).toHaveCount(0);
    await expect(form.locator('input[name="total_memory"]')).toHaveCount(0);
    await expect(form.locator('input[name="total_swap"]')).toHaveCount(0);

    await gotoCluster(page, 'node_edit', { node_id: fixtures.node.id });
    form = formByAction(page, `action=node_edit_save&node_id=${fixtures.node.id}`);
    await expect(form).toBeVisible();

    await logout(page, fixtures.admin.username);
  });

  test('Node evidence pages use boot order and compact neutral layouts', async ({ page }) => {
    requireClusterAdminFixtures();

    await login(page, fixtures.admin);

    await gotoNode(page, fixtures.node.id, 'kernel_parameters');
    await expect(heading(page)).toContainText('Kernel parameters');
    await expect(page.locator('.page-description')).toHaveCount(0);
    await expect(page.locator('#perex')).toHaveCount(0);
    await expect(page.locator('#node-kernel-command-line code')).toBeVisible();
    await expect(page.locator('#node-kernel-parameters tr').first().locator('th')).toHaveCount(2);

    const commandLine = (await page
      .locator('#node-kernel-command-line code')
      .innerText())
      .trim();
    const expectedNames = commandLine
      .split(/\s+/)
      .map((token) => token.split('=', 1)[0]);
    const bootedNames = (await page
      .locator('#node-kernel-parameters tr td:first-child')
      .allInnerTexts())
      .map((value) => value.trim());
    expect(bootedNames).toEqual(expectedNames);

    const commandLineCellWidths = await page
      .locator('#node-kernel-command-line td')
      .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
    expect(commandLineCellWidths[1]).toBeGreaterThan(commandLineCellWidths[0] * 4);
    await expectTableWithinContent(page, '#node-kernel-parameters');

    await gotoNode(page, fixtures.node.id, 'sysctls');
    await expect(heading(page)).toContainText('Sysctls');
    await expect(page.locator('.page-description')).toHaveCount(0);
    await expect(page.locator('#perex')).toHaveCount(0);
    await expect(page.locator('#node-sysctls tr').first().locator('th')).toHaveCount(4);
    await expectTableWithinContent(page, '#node-sysctls');

    const sysctlName = (await page.locator('#node-sysctls a').first().innerText()).trim();
    await page.locator('#node-sysctls a').first().click();
    await expect(heading(page)).toContainText('Sysctl history');
    await expect(heading(page)).toContainText(sysctlName);
    await expect(page.locator('.page-description')).toHaveCount(0);
    await expect(page.locator('#perex')).toHaveCount(0);
    await expect(page.locator('#node-sysctl-history tr').first().locator('th')).toHaveCount(3);
    await expectTableWithinContent(page, '#node-sysctl-history');

    for (const [action, title] of [
      ['kernel_history', 'Kernel history'],
      ['software_versions', 'Software versions'],
    ]) {
      await gotoNode(page, fixtures.node.id, action);
      await expect(heading(page)).toContainText(title);
      await expect(page.locator('.page-description')).toHaveCount(0);
      await expect(page.locator('#perex')).toHaveCount(0);
    }

    await logout(page, fixtures.admin.username);
  });

  test('Node boot history distinguishes provenance and exposes scoped evidence', async ({ page }) => {
    requireClusterAdminFixtures();
    const evidence = fixtures.kernelEvidence;

    await login(page, fixtures.admin);
    await gotoNode(page, fixtures.node.id, 'kernel_history');
    const history = page.locator('#node-kernel-history');
    await expect(history.locator('th')).toContainText([
      'Event',
      'Effective or observed time',
      'Booted kernel',
      'Reported kernel',
      'Origin',
      'Time precision',
    ]);
    await expect(history).toContainText('node');
    await expect(history).toContainText('reconstructed');
    await expect(history).toContainText('exact');
    await expect(history).toContainText('inferred');

    const inferredInterval = history.locator('.node-observed-interval').first();
    await expect(inferredInterval).toContainText(/^after /);
    await expect(inferredInterval).not.toContainText('before');

    const detailId = await inferredInterval.getAttribute('aria-describedby');
    expect(detailId).toMatch(/^node-time-detail-[0-9]+$/);
    const intervalDetail = page.locator(`#${detailId}`);
    await expect(intervalDetail).toHaveAttribute('role', 'tooltip');
    await expect(intervalDetail).toBeHidden();

    await inferredInterval.hover();
    await expect(intervalDetail).toBeVisible();
    await expect(intervalDetail).toContainText('Change occurred after');
    await expect(intervalDetail).toContainText(/\(.+, .+\]\.$/);
    expect(await inferredInterval.evaluate((element) => {
      const cellStyle = getComputedStyle(element.closest('td'));
      return [cellStyle.overflowX, cellStyle.overflowY];
    })).toEqual(['visible', 'visible']);
    expect(await intervalDetail.evaluate((element) => new Promise((resolve) => {
      const observer = new IntersectionObserver(([entry]) => {
        observer.disconnect();
        resolve(entry.intersectionRatio);
      });
      observer.observe(element);
    }))).toBeGreaterThan(0.99);

    await heading(page).hover();
    await expect(intervalDetail).toBeHidden();
    await inferredInterval.focus();
    await expect(intervalDetail).toBeVisible();
    expect(await intervalDetail.evaluate((element) => new Promise((resolve) => {
      const observer = new IntersectionObserver(([entry]) => {
        observer.disconnect();
        resolve(entry.intersectionRatio);
      });
      observer.observe(element);
    }))).toBeGreaterThan(0.99);

    const reportedLink = history.locator(
      `a[href*="action=kernel_boot_evidence"][href*="event_id=${evidence.reportedBootId}"]`,
    );
    await expect(reportedLink).toHaveAttribute(
      'data-vpsadmin-doc-id',
      'node.kernel-boot-evidence',
    );
    await reportedLink.click();
    await expect(heading(page)).toContainText('Boot evidence');
    await expect(page.locator('#node-kernel-boot-evidence')).toContainText('node');
    await expect(page.locator('#node-kernel-boot-evidence')).toContainText('exact');
    await expect(page.locator('#node-kernel-boot-command-line code')).toBeVisible();

    const commandLine = (await page
      .locator('#node-kernel-boot-command-line code')
      .innerText())
      .trim();
    const expectedNames = commandLine
      .split(/\s+/)
      .map((token) => token.split('=', 1)[0]);
    const parameterNames = (await page
      .locator('#node-kernel-boot-parameters tr td:first-child')
      .allInnerTexts())
      .map((value) => value.trim());
    expect(parameterNames).toEqual(expectedNames);

    await page.goto(
      `/?page=node&action=kernel_boot_evidence&id=${fixtures.node.id}`
      + `&event_id=${evidence.reconstructedBootId}`,
      { waitUntil: 'domcontentloaded' },
    );
    await expect(page.locator('#perex')).toContainText('Detailed evidence unavailable');
    await expect(page.locator('#perex')).toContainText('did not contain kernel parameters');

    await page.goto(
      `/?page=node&action=kernel_boot_evidence&id=${fixtures.cluster.nodes.node2.id}`
      + `&event_id=${evidence.reportedBootId}`,
      { waitUntil: 'domcontentloaded' },
    );
    await expect(page.locator('#perex')).toContainText('Access forbidden');
    await expect(page.locator('#perex')).toContainText('does not belong to this Node');
    await logout(page, fixtures.admin.username);

    await login(page, fixtures.user);
    await page.goto(
      `/?page=node&action=kernel_boot_evidence&id=${fixtures.node.id}`
      + `&event_id=${evidence.reportedBootId}`,
      { waitUntil: 'domcontentloaded' },
    );
    await expect(page.locator('#perex')).toContainText('Access forbidden');
    await expect(page.locator('#perex')).toContainText('available only to administrators');
    await logout(page, fixtures.user.username);
  });

  test('maintenance lock, event log, and help box actions work', async ({ page }) => {
    const c = requireClusterAdminFixtures();
    const eventLog = c.eventLog;
    const helpBox = c.helpBox;

    await login(page, fixtures.admin);

    await gotoCluster(page, 'maintenance_lock', {
      type: 'cluster',
      obj_id: '',
      lock: 1,
    });
    let form = formByAction(page, 'action=set_maintenance_lock');
    await expect(form).toBeVisible();
    await form.locator('input[name="reason"]').fill('Webui cluster maintenance coverage');
    await submitForm(form, 'Lock');
    await expectNotification(page, 'Cluster: maintenance ON');

    await actionLink(page, 'set_maintenance_lock', {
      type: 'cluster',
      lock: 0,
    }).click();
    await expectNotification(page, 'Cluster: maintenance OFF');

    await gotoCluster(page, 'eventlog');
    form = formByAction(page, 'action=log_add');
    await expect(form).toBeVisible();
    await form.locator('textarea[name="en_message"]').fill(eventLog.message);
    await form.locator('textarea[name="cs_message"]').fill(eventLog.message);
    await submitForm(form, 'Add');
    await expectNotification(page, 'News message added');
    let row = rowWithText(page, eventLog.message);
    await expect(row).toBeVisible();

    await actionLink(row, 'log_edit').click();
    form = formByAction(page, 'action=log_edit_save');
    await expect(form).toBeVisible();
    await form.locator('textarea[name="en_message"]').fill(eventLog.updatedMessage);
    await form.locator('textarea[name="cs_message"]').fill(eventLog.updatedMessage);
    await submitForm(form, 'Update');
    await expectNotification(page, 'Log message updated');
    row = rowWithText(page, eventLog.updatedMessage);
    await expect(row).toBeVisible();

    await actionLink(row, 'log_del').click();
    await expectNotification(page, 'Log message deleted');
    await expect(rowWithText(page, eventLog.updatedMessage)).toHaveCount(0);

    await gotoCluster(page, 'helpboxes');
    form = formByAction(page, 'action=helpboxes_add');
    await expect(form).toBeVisible();
    await form.locator('input[name="page"]').fill(helpBox.page);
    await form.locator('input[name="action"]').fill(helpBox.action);
    await form.locator('textarea[name="content"]').fill(helpBox.content);
    await submitForm(form, 'Add');
    await expectNotification(page, 'Help box added');
    row = rowWithText(page, helpBox.content);
    await expect(row).toBeVisible();

    await actionLink(row, 'helpboxes_edit').click();
    form = formByAction(page, 'action=helpboxes_edit_save');
    await expect(form).toBeVisible();
    await form.locator('textarea[name="content"]').fill(helpBox.updatedContent);
    await submitForm(form, 'Update');
    await expectNotification(page, 'Help box updated');
    row = rowWithText(page, helpBox.updatedContent);
    await expect(row).toBeVisible();

    await actionLink(row, 'helpboxes_del').click();
    await expectNotification(page, 'Help box deleted');
    await expect(rowWithText(page, helpBox.updatedContent)).toHaveCount(0);

    await logout(page, fixtures.admin.username);
  });
});
