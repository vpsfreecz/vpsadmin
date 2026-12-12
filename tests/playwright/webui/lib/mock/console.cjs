const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Finite transport for real console-router JavaScript. The sequence is authored
// output, not a shell or proof of a node executing an arithmetic command.
function consoleRoutes({ vpsId, password, required = false }) {
  const directory = process.env.VPSADMIN_CONSOLE_FIXTURE_DIR;
  const session = `fixture-console-${vpsId}`;
  let position = 0;
  const exchange = [
    { keys: 'root\n', output: 'Password: ' },
    { keys: `${password}\n`, output: '\r\nroot@fixture:~# ' },
    { keys: 'printf \'%s\\n\' "$((40 + 2))"\n', output: '\r\n42\r\nroot@fixture:~# ' },
  ];
  const assets = ['xterm.css', 'simple-keyboard.css', 'keyboard.css', 'xterm.js', 'addon-fit.js', 'console.js', 'simple-keyboard.js', 'keyboard.js', 'haveapi-client.js'];
  const feedBody = (body) => {
    assert.deepEqual(Object.keys(body).sort(), ['height', 'keys', 'session', 'width']);
    assert.equal(body.session, session);
    assert.match(body.width, /^\d+$/); assert.match(body.height, /^\d+$/);
  };
  const reply = (output) => ({ json: { session: true, data: Buffer.from(output).toString('base64') } });
  return [
    { id: `console.${vpsId}.page`, method: 'GET', path: `/console/${vpsId}`, query: { session, parent_origin: 'http://webui.vpsadmin.test' }, min: required ? 1 : 0, max: 40,
      response: () => {
        assert.ok(directory, 'The actual rendered console assets are required');
        position = 0;
        return { headers: { 'content-type': 'text/html' }, body: fs.readFileSync(path.join(directory, 'console.html'), 'utf8').replaceAll('__FIXTURE_VPS_ID__', String(vpsId)).replaceAll('__FIXTURE_SESSION__', session) };
      } },
    ...assets.map((asset) => ({ id: `console.${vpsId}.asset.${asset.replaceAll('.', '-')}`, method: 'GET', path: `/${asset}`,
      query: (query) => { for (const key of Object.keys(query)) assert.match(key, /^\d+$/); }, min: 0, max: 80,
      response: () => ({ headers: { 'content-type': asset.endsWith('.css') ? 'text/css' : 'application/javascript' }, body: fs.readFileSync(path.join(directory, asset), 'utf8') }),
    })),
    ...exchange.map((step, index) => ({ id: `console.${vpsId}.input-${index}`, method: 'POST', path: `/console/feed/${vpsId}`,
      min: required && password ? 1 : 0, max: password ? 1 : 0,
      body: (body) => { feedBody(body); assert.equal(body.keys, step.keys); },
      response: () => { assert.equal(position, index, 'Console input order differs from the finite transcript'); position += 1; return reply(step.output); },
    })),
    { id: `console.${vpsId}.feed`, method: 'POST', path: `/console/feed/${vpsId}`, min: required ? 1 : 0, max: 1200,
      body: (body) => {
        feedBody(body);
        assert.ok(body.keys === '' || body.keys === '\n', 'Undeclared console input');
      },
      response: () => reply(position === 0 ? 'fixture login: ' : '') },
  ];
}

module.exports = { consoleRoutes };
