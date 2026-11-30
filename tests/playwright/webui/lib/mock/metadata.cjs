const fs = require('node:fs');
const path = require('node:path');

function readCapture(name, directory = path.join(__dirname, 'metadata')) {
  return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
}

// Keep only explicitly consumed actions, retaining their actual captured
// parameter and output declarations. A missing action is an authoring failure,
// rather than an invented fallback description.
function metadata({ role = 'anonymous', language = 'en', actions, directory }) {
  const envelope = readCapture(`${role}.${language}.json`, directory);
  const source = envelope.response;
  const description = { ...source, resources: {} };
  // The fixture VM deliberately separates its synthetic issuer origin, just
  // like the real test profile. Keep actual captured endpoint paths; only the
  // test deployment's origin changes.
  if (source.authentication?.oauth2) {
    description.authentication = { ...source.authentication, oauth2: { ...source.authentication.oauth2 } };
    for (const field of ['authorize_url', 'token_url', 'revoke_url']) {
      const value = source.authentication.oauth2[field];
      if (typeof value === 'string') {
        const url = new URL(value, 'http://api.vpsadmin.test');
        description.authentication.oauth2[field] = `http://auth.vpsadmin.test${url.pathname}${url.search}`;
      }
    }
  }
  for (const [resourcePath, names] of Object.entries(actions)) {
    let input = source;
    let output = description;
    for (const name of resourcePath.split('.')) {
      input = input.resources[name];
      if (!input) throw new Error(`Captured ${role}/${language} metadata has no ${resourcePath}`);
      output.resources[name] ||= { ...input, actions: {}, resources: {} };
      output = output.resources[name];
    }
    for (const name of names) {
      if (!input.actions[name]) throw new Error(`Captured ${role}/${language} metadata has no ${resourcePath}#${name}`);
      output.actions[name] = input.actions[name];
    }
  }
  return { ...envelope, response: description };
}

function systemConfig(role = 'anonymous', language = 'en') {
  return readCapture(`system-config.${role}.${language}.json`);
}

module.exports = { metadata, readCapture, systemConfig };
