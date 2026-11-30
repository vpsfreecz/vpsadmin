function ok(response, meta = {}) {
  return { version: '2.0', status: true, response: { ...response, _meta: meta } };
}

function failure(message, errors = {}) {
  return { version: '2.0', status: false, message, errors, response: null };
}

// Actual HaveAPI ResourceInstance wire metadata: embedded associations and list
// items carry their own path arguments. Root object responses additionally put
// path_params in the envelope metadata passed to ok().
function resourceRow(id, attributes, pathParams = [id]) {
  return { id, ...attributes, _meta: { resolved: true, path_params: pathParams } };
}

// The wire carries Resource associations; PHP derives their *_id accessors.
// Keep state IDs private and avoid shadowing those accessors in API responses.
function wire(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(wire);
  return Object.fromEntries(Object.entries(value).filter(([key]) => !(key.endsWith('_id') && Object.hasOwn(value, key.slice(0, -3)) && (value[key.slice(0, -3)] === null || value[key.slice(0, -3)]?._meta?.resolved))).map(([key, item]) => [key, wire(item)]));
}

module.exports = { ok, failure, resourceRow, wire };
