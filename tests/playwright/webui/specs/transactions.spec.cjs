const { test, expect } = require('@playwright/test');

const { readFixtures } = require('../lib/fixtures.cjs');
const { mockJourney } = require('../lib/mock-journey.cjs');
const { login, logout } = require('../lib/pages/auth.cjs');
const {
  chainFilterForm,
  chainRow,
  gotoTransactionList,
  openChain,
  submitChainFilter,
  submitTransactionFilter,
  transactionFilterForm,
  transactionRow,
} = require('../lib/pages/transactions.cjs');

const fixtures = readFixtures();
mockJourney(test, 'transactions');
const states = ['queued', 'done', 'rollbacking', 'failed'];
const languageFlag = (page, locale) =>
  page.locator(`#langbox a[href*="newlang=${encodeURIComponent(locale)}"]`);

async function switchLanguage(page, locale) {
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    languageFlag(page, locale).click(),
  ]);
}

test('user can open transaction state-filtered lists and chain details', async ({ page }) => {
  await login(page, fixtures.user);

  for (const state of states) {
    const chain = fixtures.transactions.states[state];
    await gotoTransactionList(page, {
      state,
      name: chain.name,
    });

    const form = chainFilterForm(page);
    await expect(form.locator('select[name="state"]')).toHaveValue(state);
    await expect(form.locator('input[name="name"]')).toHaveValue(chain.name);

    const row = chainRow(page, chain.id);
    await expect(row).toBeVisible();
    await expect(row).toContainText(chain.label);
    await expect(row).toContainText(chain.state);
    await expect(row).toContainText(`${chain.progress} (`);

    await row.locator(`a[href*="page=transactions"][href*="chain=${chain.id}"]`).click();
    await expect(page.locator('#content-in')).toContainText(`Transaction chain #${chain.id}`);
    await expect(page.locator('#content-in')).toContainText(chain.name);
    await expect(transactionFilterForm(page)).toBeVisible();
  }

  await logout(page, fixtures.user.username);
});

test('user can filter own transaction chains and transactions', async ({ page }) => {
  const chain = fixtures.transactions.states.done;

  await login(page, fixtures.user);
  await gotoTransactionList(page);

  await submitChainFilter(page, {
    name: chain.name,
    class_name: 'User',
    row_id: fixtures.user.id,
  });

  const row = chainRow(page, chain.id);
  await expect(row).toBeVisible();
  await expect(row).toContainText(chain.label);
  await expect(row).toContainText(chain.state);

  await openChain(page, chain.id);
  await submitTransactionFilter(page, {
    transaction: chain.transactionId,
    node: fixtures.node.id,
    type: chain.transactionType,
    done: chain.transactionDone,
    success: chain.transactionSuccess,
  });

  const txRow = transactionRow(page, chain.id, chain.transactionId);
  await expect(txRow).toBeVisible();
  await expect(txRow).toContainText(chain.transactionLabel);
  await expect(txRow).toContainText(chain.transactionDone);
  await expect(txRow).toContainText(String(chain.transactionSuccess));

  await logout(page, fixtures.user.username);
});

test('admin sees transaction user filters, session links, and detailed payloads', async ({
  page,
}) => {
  const chain = fixtures.transactions.states.done;

  await login(page, fixtures.admin);
  await gotoTransactionList(page, {
    user: fixtures.user.id,
    user_session: fixtures.transactions.userSession.id,
    name: chain.name,
  });

  const form = chainFilterForm(page);
  await expect(form.locator('input[name="user"]')).toHaveValue(String(fixtures.user.id));
  await expect(form.locator('input[name="user_session"]')).toHaveValue(
    String(fixtures.transactions.userSession.id),
  );

  const row = chainRow(page, chain.id);
  await expect(row).toBeVisible();
  await expect(row).toContainText(fixtures.user.username);
  await expect(row).toContainText(chain.label);

  await openChain(page, chain.id);
  await expect(page.locator('#content-in')).toContainText(fixtures.user.username);
  await expect(page.locator('#content-in')).toContainText(fixtures.transactions.userSession.label);

  await submitTransactionFilter(
    page,
    {
      transaction: chain.transactionId,
      node: fixtures.node.id,
      type: chain.transactionType,
      done: chain.transactionDone,
      success: chain.transactionSuccess,
    },
    { details: true },
  );

  const txRow = transactionRow(page, chain.id, chain.transactionId);
  await expect(txRow).toBeVisible();
  await expect(txRow).toContainText(`${chain.transactionLabel} (${chain.transactionType})`);
  await expect(page.locator('#content-in')).toContainText('Input');
  await expect(page.locator('#content-in')).toContainText('Output');
  await expect(page.locator('#content-in')).toContainText(chain.fixture);

  await logout(page, fixtures.admin.username);
});

test('user sees localized transaction chain labels and concerns', async ({ page }) => {
  const chain = fixtures.transactions.states.done;

  await login(page, fixtures.user);
  try {
    await switchLanguage(page, 'cs_CZ.utf8');

    await gotoTransactionList(page, { name: chain.name });
    const row = chainRow(page, chain.id);
    await expect(row).toBeVisible();
    await expect(row).toContainText('Uživatel');
    await expect(row).toContainText('Nové přihlášení');

    await page.goto(`/?page=transactions&chain=${chain.id}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#content-in')).toContainText(`Řetězec transakcí #${chain.id}`);
    await expect(page.locator('#content-in')).toContainText('Uživatel');
    await expect(page.locator('#content-in')).toContainText('Nové přihlášení');
  } finally {
    await switchLanguage(page, 'en_US.utf8');
    await logout(page, fixtures.user.username);
  }
});

async function expectSidebarGeometry(table, width) {
  const geometry = await table.evaluate((element) => {
    const card = element.closest('#transactions');
    const cardBox = card.getBoundingClientRect();
    const cardStyle = getComputedStyle(card);
    const box = element.getBoundingClientRect();
    const cells = [...element.querySelectorAll('th, td')].map((cell) => {
      const area = cell.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(cell);
      const content = [...range.getClientRects()].filter((rect) => rect.width && rect.height);
      return {
        scroll: cell.scrollWidth - cell.clientWidth,
        spill: Math.max(0, ...content.flatMap((rect) =>
          [area.left - rect.left, rect.right - area.right, area.top - rect.top, rect.bottom - area.bottom])),
      };
    });
    return {
      cardWidth: cardBox.width, tableWidth: box.width, scroll: element.scrollWidth - element.clientWidth, cells,
      gutters: [box.left - cardBox.left - parseFloat(cardStyle.borderLeftWidth),
        cardBox.right - box.right - parseFloat(cardStyle.borderRightWidth)],
    };
  });

  expect(geometry.cardWidth).toBe(width);
  expect(geometry.tableWidth).toBeCloseTo(width - 2, 0);
  expect(geometry.scroll).toBeLessThanOrEqual(1);
  for (const gap of geometry.gutters) expect(Math.abs(gap)).toBeLessThanOrEqual(1);
  for (const cell of geometry.cells) {
    expect(cell.scroll).toBeLessThanOrEqual(1);
    expect(cell.spill).toBeLessThanOrEqual(1);
  }
}

test('dashboard transaction updater uses localized concern labels', async ({ page }) => {
  await login(page, fixtures.user);
  try {
    await switchLanguage(page, 'cs_CZ.utf8');
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.locator('#theme-controls input[value="dark"]').check();
    await page.mouse.move(0, 0);

    const pending = page.locator(`#transactions tr[data-transaction-chain-id="${fixtures.transactions.states.queued.id}"]`);
    const failedRow = page.locator(`#transactions tr[data-transaction-chain-id="${fixtures.transactions.states.failed.id}"]`);
    const failed = failedRow.locator('.transaction-icon img');
    const table = page.locator('#transactions table');
    const progressHeading = table.getByRole('columnheader', { name: 'Postup', exact: true });
    const layout = fixtures.transactions.layout;
    const stressRow = table.locator(`tr[data-transaction-chain-id="${layout.id}"]`);
    await expect(table.getByRole('columnheader')).toHaveCount(3);
    await expect(table.getByRole('columnheader', { name: 'Transakce', exact: true })).toBeVisible();
    await expect(progressHeading.locator('.transaction-progress-label')).toBeVisible();
    const transformRow = table.locator(`tr[data-transaction-chain-id="${layout.transformId}"]`);
    const transformLink = transformRow.locator('td').first().getByRole('link');
    await expect(transformLink).toHaveText(String(layout.transformId));
    await expect(transformRow.locator('.transaction-concerns')).toHaveText('Uživatel 2 -> 3');
    await expect(transformRow.locator('.transaction-concerns a')).toHaveCount(2);
    await expect(transformRow.locator('.transaction-concerns a').last()).toHaveAttribute('href', '?page=adminm&action=edit&id=3');
    await expect(stressRow.locator('.transaction-action')).toHaveText(layout.label);
    await expect(stressRow.locator('.transaction-action *')).toHaveCount(0);
    await expect(stressRow.locator('.transaction-percent')).toHaveText('100 %');
    await expect(stressRow.locator('td').first().getByRole('link')).toHaveAttribute('href', `?page=transactions&chain=${layout.id}`);
    await expectSidebarGeometry(table, 300);

    const narrow = await page.addStyleTag({ content: '#aside { width:240px; }' });
    await expect(progressHeading.locator('.transaction-progress-short')).toBeVisible();
    await expect(progressHeading.locator('.transaction-progress-label')).toBeHidden();
    await expect(pending.locator('.transaction-progress')).toHaveCSS('flex-direction', 'column');
    await expectSidebarGeometry(table, 240);
    await narrow.evaluate((element) => element.remove());
    const expectPendingIcons = async (container) => {
      for (const [theme, src] of [
        ['light', 'template/icons/light/transact_pending.gif'],
        ['dark', 'template/icons/dark/transact_pending.svg'],
      ]) {
        const icon = container.locator(`img.theme-image-${theme}`);
        await expect(icon).toHaveAttribute('src', src);
        const width = await icon.evaluate(async (image) => {
          await image.decode();
          return image.naturalWidth;
        });
        expect(width).toBeGreaterThan(0);
      }
    };
    await expectPendingIcons(pending);
    await expect(pending.locator('img.theme-image-dark')).toBeVisible();
    await expect(pending.locator('img.theme-image-light')).toBeHidden();
    await expect(failed).toHaveAttribute('src', 'template/icons/transact_fail.png');
    await expect(failed).toBeVisible();
    await expect(failedRow.locator('.transaction-action')).toHaveCSS('color', 'rgb(248, 250, 252)');

    const rows = page.locator('#transactions table tr:has(td)');
    await expect(rows.first()).toBeVisible();
    await page.locator('#transactions table').evaluate((table) => {
      const currentRows = Array.from(table.querySelectorAll('tr'))
        .filter((row) => row.querySelector('td'));
      currentRows.slice(1).forEach((row) => row.remove());

      const row = currentRows[0];
      row.setAttribute('data-transaction-chain-id', 'stale');
      row.setAttribute('data-transaction-chain-progress', '0');
      row.querySelector('.transaction-concerns').textContent = 'stale concern';
      row.querySelector('.transaction-action').textContent = 'stale action';
    });

    const doneId = fixtures.transactions.states.done.id;
    const localizedRow = page.locator(`#transactions tr[data-transaction-chain-id="${doneId}"]`);
    const iconCell = localizedRow.locator('.transaction-icon');
    const percent = localizedRow.locator('.transaction-percent');
    await expect(localizedRow.locator('td')).toHaveCount(3);
    await expect(stressRow.locator('.transaction-action')).toHaveText(layout.label);
    await expect(stressRow.locator('.transaction-action *')).toHaveCount(0);
    await expect(localizedRow).toContainText('Nové přihlášení', { timeout: 10000 });
    await expect(localizedRow).toContainText('Uživatel');
    // The updater must insert a real state row that inherits the current theme.
    await expect(localizedRow).toHaveClass('done');
    await expect(localizedRow).toHaveCSS('background-color', 'rgb(22, 59, 43)');
    await expect(localizedRow).toHaveCSS('color', 'rgb(248, 250, 252)');
    await expect(localizedRow.locator('a').first()).toHaveCSS('color', 'rgb(255, 225, 154)');
    await page.locator('#theme-controls input[value="light"]').check();
    await page.mouse.move(0, 0);
    await expect(localizedRow).toHaveCSS('background-color', 'rgb(170, 255, 170)');
    await expect(localizedRow).toHaveCSS('color', 'rgb(0, 0, 0)');
    await expect(localizedRow.locator('a').first()).toHaveCSS('color', 'rgb(41, 152, 255)');
    await expect(failedRow.locator('a').first()).toHaveCSS('color', 'rgb(41, 152, 255)');
    await expect(failedRow.locator('.transaction-action')).toHaveCSS('color', 'rgb(0, 0, 0)');
    await expect(pending.locator('img.theme-image-light')).toBeVisible();
    await expect(pending.locator('img.theme-image-dark')).toBeHidden();

    // Forward every request through the strict scenario. Shape only the reply
    // for the existing dashboard poll, so the same DOM cell sees each state.
    let state = 'queued';
    const dashboardPoll = (url) => url.pathname === '/v7.0/transaction_chains'
      && url.searchParams.get('transaction_chain[limit]') === '10';
    await page.route(dashboardPoll, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const body = await response.json();
      expect(response.ok()).toBe(true);
      const chain = body.response.transaction_chains.find((row) => row.id === doneId);
      expect(chain).toBeDefined();
      Object.assign(chain, { state, progress: state === 'done' ? 1 : 0 });
      await route.fulfill({ response, json: body });
    });
    for (const nextState of ['queued', 'failed', 'done', 'queued']) {
      state = nextState;
      await expect(localizedRow).toHaveClass(nextState, { timeout: 10000 });
      await expect(localizedRow).toHaveAttribute('data-transaction-chain-progress', nextState === 'done' ? '1' : '0');
      await expect(percent).toHaveText(nextState === 'done' ? '100 %' : '0 %');
      await expect(iconCell.locator('.theme-image')).toHaveCount(nextState === 'queued' ? 1 : 0);
      await expect(iconCell.locator('img')).toHaveCount(nextState === 'queued' ? 2 : 1);
      if (nextState === 'queued') {
        await expectPendingIcons(iconCell);
      } else {
        const asset = nextState === 'done' ? 'ok' : 'fail';
        await expect(iconCell.locator('img')).toHaveAttribute('src', `template/icons/transact_${asset}.png`);
      }
    }
    await page.unroute(dashboardPoll);

    await page.locator('#theme-controls input[value="auto"]').check();
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
    const darkIcon = pending.locator('img.theme-image-dark');
    await expect(darkIcon).toBeVisible();
    await expect(darkIcon).toHaveCSS('animation-duration', '1s');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(darkIcon).toHaveCSS('animation-name', 'none');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(pending.locator('img.theme-image-light')).toBeVisible();
    await expect(darkIcon).toBeHidden();

    // Use this existing authenticated Chromium page so disabling JavaScript
    // does not add another fixture context or require a second login.
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('#theme-controls')).toBeHidden();
      await expect(darkIcon).toBeVisible();
      await expect(pending.locator('img.theme-image-light')).toBeHidden();
      await page.emulateMedia({ media: 'print' });
      await expect(page.locator('#aside')).toBeHidden();
      await expect(darkIcon).toHaveCSS('display', 'none');
      await expect(pending.locator('img.theme-image-light')).toHaveCSS('display', 'inline');
    } finally {
      await cdp.send('Emulation.setScriptExecutionDisabled', { value: false });
      await cdp.detach();
      await page.emulateMedia({ media: 'screen' });
    }
  } finally {
    await switchLanguage(page, 'en_US.utf8');
    await logout(page, fixtures.user.username);
  }
});
