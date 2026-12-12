const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../public/console.js'), 'utf8');
const origin = 'https://webui.example.test';
const binding = `parent_origin=${encodeURIComponent(origin)}`;

function receiver(search, standalone = false) {
  const updates = [];
  const rootThemes = [];
  let onMessage;
  const window = {
    location: { search },
    addEventListener(type, handler) {
      assert.equal(type, 'message');
      onMessage = handler;
    }
  };
  window.parent = standalone ? window : {};
  const document = { documentElement: { setAttribute(name, value) {
    assert.equal(name, 'data-theme');
    rootThemes.push(value);
  } } };
  const context = vm.createContext({ window, document, URL, URLSearchParams });
  vm.runInContext(source, context, { filename: 'console.js' });
  const console = { term: { options: { set theme(palette) { updates.push(palette.background); } } } };
  context.VpsAdminConsole.prototype.followParentTheme.call(console);
  return { onMessage, parent: window.parent, rootThemes, updates };
}

test('absent, noncanonical and duplicate parent origins keep the old appearance', () => {
  for (const search of ['', '?parent_origin=null', '?parent_origin=ftp%3A%2F%2Fwebui.example.test',
    '?parent_origin=https%3A%2F%2Fwebui.example.test%2F',
    '?parent_origin=https%3A%2F%2Fwebui.example.test%3A443', `?${binding}&${binding}`]) {
    assert.equal(receiver(search).onMessage, undefined);
  }
  assert.equal(receiver(`?${binding}`, true).onMessage, undefined);
  assert.equal(typeof receiver('?parent_origin=http%3A%2F%2Fwebui.example.test%3A8080').onMessage, 'function');
});

test('only the bound parent can change the existing terminal theme', () => {
  const { onMessage, parent, rootThemes, updates } = receiver(`?${binding}`);
  const data = { type: 'vpsadmin-console-theme', theme: 'dark' };
  const event = { source: parent, origin, data };
  onMessage({ ...event, source: {} });
  onMessage({ ...event, origin: 'https://elsewhere.example.test' });
  for (const invalid of [null, 'dark', [data], { ...data, extra: true }, { theme: 'dark' },
    { type: 'vpsadmin-console-theme' }, { ...data, type: 'unrelated' }, { ...data, theme: 'auto' }]) {
    onMessage({ ...event, data: invalid });
  }
  assert.deepEqual(updates, []);
  assert.deepEqual(rootThemes, []);

  onMessage(event);
  onMessage(event);
  onMessage({ ...event, data: { ...data, theme: 'light' } });
  assert.deepEqual(updates, ['#111f33', '#ffffff']);
  assert.deepEqual(rootThemes, ['dark', 'light']);
});
