const assert = require('node:assert/strict');
const { ok, failure, resourceRow } = require('../http.cjs');
const { supportSeed, supportVpsReads, submitted } = require('./support-pages.cjs');
const { queryFields, stamp } = require('./navigation-readonly.cjs');

function securityAdvisories() {
  const base = supportSeed();
  const { fixtures, userRows, node, location, vps } = base;
  const node2 = resourceRow(23, { ...node, id: 23, name: 'fixture-node2', domain_name: 'fixture-node2.example.test' });
  const retired = resourceRow(24, { ...node, id: 24, name: 'fixture-retired', domain_name: 'fixture-retired.example.test', active: false, state: 'retired' });
  const nodes = [node, node2];
  const ui = {
    publishedAt: '2026-10-20 10:20', editedPublishedAt: '2026-10-21 11:30',
    name: 'Fixture UI advisory', summary: 'Fixture UI advisory summary', description: 'Fixture UI advisory description.', response: 'Fixture UI advisory response.',
    cves: ['CVE-2099-20001', 'CVE-2099-20002'], editedCves: ['CVE-2099-20003'],
    editedName: 'Edited fixture UI advisory', editedSummary: 'Edited fixture summary', editedDescription: 'Edited fixture description.', editedResponse: 'Edited fixture response.',
    vulnerableUntil: '2026-10-19 10:00', mitigatedSince: '2026-10-20 11:00',
    nodeNotes: { en: 'Fixture mitigation note', cs: 'Testovací poznámka k nápravě' }, notAffectedNotes: { en: 'Fixture not affected', cs: 'Testovací neovlivněný uzel' },
    updateSummary: 'Fixture advisory update', updateMessage: 'Fixture update message.', editedUpdateSummary: 'Edited fixture advisory update', editedUpdateMessage: 'Edited fixture update message.',
    outage: { id: 301, summary: 'Fixture advisory outage', typeText: 'Planned outage', impactText: 'Network' },
  };
  const iso = (value) => value ? `${value.replace(' ', 'T')}${value.length === 16 ? ':00' : ''}+00:00` : null;
  const isAdmin = (req) => req.headers.authorization === 'Bearer fixture-access-1' || req.headers['x-haveapi-oauth2-token'] === 'fixture-access-1';
  const publicRow = (id, state, name) => resourceRow(id, { name, state, published_at: stamp, created_at: stamp, updated_at: stamp,
    content_revision: 1,
    en_summary: `${name} summary`, cs_summary: `${name} summary`, en_description: `${name} description`, cs_description: `${name} description`,
    en_response: `${name} response`, cs_response: `${name} response`, affected: id === 201, affected_user_count: id === 201 ? 1 : 0,
    affected_vps_count: id === 201 ? 1 : 0, node_count: 1, affected_node_count: 1, mitigated_node_count: 1, not_affected_node_count: 0 });
  const rows = { 201: publicRow(201, 'published', 'Fixture affected advisory'), 202: publicRow(202, 'published', 'Fixture unaffected advisory'),
    203: publicRow(203, 'draft', 'Fixture hidden draft'), 204: publicRow(204, 'retracted', 'Fixture hidden retraction') };
  const fixtureRow = (row, cves) => ({ id: row.id, name: row.name, summary: row.en_summary, description: row.en_description, response: row.en_response, cves,
    vpsId: 101, vpsHostname: vps.hostname, nodeId: 13 });
  fixtures.securityAdvisories = { nodes: nodes.map((row) => ({ id: row.id, name: row.name, domainName: row.domain_name })),
    publishedAffected: fixtureRow(rows[201], ['CVE-2099-10001']), publishedNotAffected: { ...fixtureRow(rows[202], ['CVE-2099-10002']), missingNodeId: 13, retiredNodeId: 24 },
    draftHidden: fixtureRow(rows[203], ['CVE-2099-10003']), retractedHidden: fixtureRow(rows[204], ['CVE-2099-10004']), uiCreate: ui };
  const state = { rows, cves: {}, statuses: {}, updates: [], links: [], prePublishRevision: null, staleCorrectionRevision: null };
  for (const id of [201, 202, 203, 204]) state.cves[id] = [resourceRow(400 + id, { security_advisory: rows[id],
    cve_id: `CVE-2099-${10000 + id - 200}`, url: `https://www.cve.org/CVERecord?id=CVE-2099-${10000 + id - 200}` })];
  const status = (id, advisoryId, row, fields = {}) => resourceRow(id, { state: 'mitigated', vulnerable_until: iso(ui.vulnerableUntil), mitigated_since: iso(ui.mitigatedSince), en_note: ui.nodeNotes.en, cs_note: ui.nodeNotes.cs, ...fields, node: row, security_advisory: rows[advisoryId] }, [advisoryId, id]);
  state.statuses[201] = [status(501, 201, node)];
  state.statuses[202] = [status(502, 202, node2, { state: 'not_affected', vulnerable_until: null, mitigated_since: null }), status(503, 202, retired, { state: 'not_affected', vulnerable_until: null, mitigated_since: null })];
  state.statuses[203] = [status(504, 203, node)]; state.statuses[204] = [status(505, 204, node)]; state.statuses[205] = [];
  const outage = resourceRow(301, { en_summary: ui.outage.summary, cs_summary: ui.outage.summary, en_description: 'Fixture outage details', cs_description: 'Fixture outage details',
    begins_at: stamp, type: 'planned_outage', impact: 'network', state: 'announced', duration: 30, finished_at: null, auto_resolve: false,
    affected_direct_vps_count: 0, affected_indirect_vps_count: 0, affected_export_count: 0, affected_user_count: 0 });
  const rendering = supportVpsReads(base);
  const routes = [...base.routes, ...rendering.routes];
  const read = (id, path, namespace, value, query = {}, min = 1, max = 180) => routes.push({ id, method: 'GET', path, query, min, max,
    response: (req) => { const result = typeof value === 'function' ? value(req) : value; return { json: ok({ [namespace]: result }, Array.isArray(result) ? { total_count: result.length } : { path_params: result._meta?.path_params || [result.id] }) }; } });
  const write = (id, method, path, namespace, expected, apply, options = {}) => routes.push({ id, method, path, body: namespace ? submitted(namespace, expected) : {}, min: 1, max: 1,
    response: (req) => ({ json: apply(namespace ? req.body[namespace] : {}) }), ...options });
  read('advisory.languages', '/v7.0/languages', 'languages', [resourceRow(1, { code: 'en', label: 'English' }), resourceRow(2, { code: 'cs', label: 'Česky' })]);
  read('advisory.nodes', '/v7.0/nodes', 'nodes', (req) => req.query['node[type]'] === 'node' ? nodes : [], queryFields('node', { state: 'active', type: ['node', 'storage'] }));
  read('advisory.list', '/v7.0/security_advisories', 'security_advisories', (req) => {
    let selected = Object.values(rows).filter((row) => isAdmin(req) || row.state === 'published');
    if (req.query['security_advisory[state]']) selected = selected.filter((row) => row.state === req.query['security_advisory[state]']);
    if (req.query['security_advisory[affected]'] === 'true') selected = selected.filter((row) => row.id === 201);
    return selected.sort((a, b) => (a.state === 'draft' ? -1 : 0) - (b.state === 'draft' ? -1 : 0) || b.id - a.id);
  }, queryFields('security_advisory', { order: 'newest', state: ['published', 'retracted'], affected: ['true', '1'], vps: 101, limit: 5, recent_since: (value) => /^\d{4}-\d{2}-\d{2}T/.test(value) }, ['created_by,published_by']));
  for (const id of [201, 202, 203, 204, 205]) {
    routes.push({ id: `advisory.${id}`, method: 'GET', path: `/v7.0/security_advisories/${id}`, min: 1, max: 150,
      response: (req) => !isAdmin(req) && rows[id]?.state !== 'published' ? { status: 403, json: failure('Access forbidden') } : { json: ok({ security_advisory: rows[id] }, { path_params: [id] }) } });
    read(`advisory.${id}.cves`, '/v7.0/security_advisory_cves', 'security_advisory_cves', () => state.cves[id] || [], { 'security_advisory_cve[security_advisory]': String(id) }, id === 204 ? 1 : 2);
    read(`advisory.${id}.statuses`, `/v7.0/security_advisories/${id}/node_statuses`, 'node_statuses', () => state.statuses[id], queryFields('node_status', {}, ['node']), id === 203 || id === 204 ? 0 : 1);
    read(`advisory.${id}.updates`, '/v7.0/security_advisory_updates', 'security_advisory_updates', () => state.updates.filter((row) => row.security_advisory.id === id), { 'security_advisory_update[security_advisory]': String(id), '_meta[includes]': 'reported_by' }, id === 203 || id === 204 ? 0 : 1);
    read(`advisory.${id}.links`, '/v7.0/outage_security_advisories', 'outage_security_advisories', (req) => state.links.filter((row) => row.security_advisory.id === id && (!req.query['outage_security_advisory[outage]'] || Number(req.query['outage_security_advisory[outage]']) === row.outage.id)), queryFields('outage_security_advisory', { security_advisory: id, outage: 301 }, ['outage']), id === 203 || id === 204 ? 0 : 1);
    if (id === 203 || id === 204) continue;
    read(`advisory.${id}.vps`, '/v7.0/vps_security_advisories', 'vps_security_advisories', () => {
      const affected = id === 201 || (id === 205 && state.statuses[205][0]?.state !== 'not_affected');
      return affected ? [resourceRow(701 + id, { vps, node, user: userRows[2], vulnerable_until: iso(ui.vulnerableUntil), mitigated_since: iso(ui.mitigatedSince) })] : [];
    }, { 'vps_security_advisory[security_advisory]': String(id), '_meta[includes]': 'vps,node' });
  }
  const text = (name, summary, description, response, publishedAt) => ({ name, published_at: iso(publishedAt), en_summary: summary, cs_summary: `${summary} cs`,
    en_description: description, cs_description: `${description} cs`, en_response: response, cs_response: `${response} cs` });
  const initial = text(ui.name, ui.summary, ui.description, ui.response, ui.publishedAt);
  write('advisory.create', 'POST', '/v7.0/security_advisories', 'security_advisory', initial, (fields) => { rows[205] = resourceRow(205, { ...publicRow(205, 'draft', ui.name), ...fields }); state.cves[205] = []; return ok({ security_advisory: rows[205] }, { path_params: [205] }); });
  const revision = (value) => Number(value) === rows[205].content_revision;
  const edit = (step, fields, after) => write(`advisory.edit.${step}`, 'PUT', '/v7.0/security_advisories/205', 'security_advisory', { ...fields, expected_content_revision: revision, expected_state: (value) => value === rows[205].state }, (body) => {
    const { expected_content_revision, expected_state, ...values } = body; Object.assign(rows[205], values); rows[205].content_revision++;
    return ok({ security_advisory: rows[205] }, { path_params: [205] });
  }, { after });
  edit('publication-time', text(ui.name, ui.summary, ui.description, ui.response, ui.editedPublishedAt), ['advisory.nodes.create.23']);
  edit('draft-text', text(ui.editedName, ui.editedSummary, ui.editedDescription, ui.editedResponse, ui.editedPublishedAt), ['advisory.nodes.restore.23']);
  // Each exact CVE mutation has one authored identity and expected revision.
  let nextCve = 801;
  const cveCreate = (step, cve, after = []) => {
    const id = nextCve++;
    write(`advisory.cve.${step}`, 'POST', '/v7.0/security_advisory_cves', 'security_advisory_cve', { security_advisory: 205, cve_id: cve, expected_content_revision: revision, expected_state: (value) => value === rows[205].state }, () => {
      const row = resourceRow(id, { security_advisory: rows[205],  cve_id: cve, url: `https://www.cve.org/CVERecord?id=${cve}` });
      state.cves[205].push(row); rows[205].content_revision++; return ok({ security_advisory_cve: row }, { path_params: [id] });
    }, { after }); return id;
  };
  const cveDelete = (step, id, after = []) => write(`advisory.cve.${step}`, 'DELETE', `/v7.0/security_advisory_cves/${id}`, 'security_advisory_cve', { expected_content_revision: revision, expected_state: (value) => value === rows[205].state }, () => { state.cves[205] = state.cves[205].filter((row) => row.id !== id); rows[205].content_revision++; return ok({}); }, { after });
  const first = cveCreate('initial-first', ui.cves[0], ['advisory.create']);
  const second = cveCreate('initial-second', ui.cves[1], ['advisory.cve.initial-first']);
  cveDelete('remove-first', first, ['advisory.edit.draft-text']); cveDelete('remove-second', second, ['advisory.cve.remove-first']);
  const edited = cveCreate('edited', ui.editedCves[0], ['advisory.cve.remove-second']);
  const nodeFields = (values) => ({ state: 'mitigated', vulnerable_until: iso(ui.vulnerableUntil), mitigated_since: iso(ui.mitigatedSince), en_note: ui.nodeNotes.en, cs_note: ui.nodeNotes.cs, ...values });
  for (const row of nodes) write(`advisory.nodes.create.${row.id}`, 'POST', '/v7.0/security_advisories/205/node_statuses', 'node_status', { node: row.id, ...nodeFields({}), expected_content_revision: revision, expected_state: 'draft' }, (body) => {
    const item = status(900 + row.id, 205, row, body); state.statuses[205].push(item); rows[205].content_revision++; return ok({ node_status: item }, { path_params: [205, item.id] });
  }, { after: row.id === 13 ? ['advisory.cve.initial-second'] : ['advisory.nodes.create.13'] });
  const nodeSteps = [
    ['not-affected', { state: 'not_affected', vulnerable_until: null, mitigated_since: null, en_note: ui.notAffectedNotes.en, cs_note: ui.notAffectedNotes.cs }],
    ['restore', nodeFields({})], ['correct-note', nodeFields({ en_note: 'Corrected node note', cs_note: null })],
    ['published-unaffected', { state: 'not_affected', vulnerable_until: null, mitigated_since: null, en_note: 'Corrected node note', cs_note: null }],
    ['published-restore', nodeFields({ en_note: 'Corrected node note', cs_note: null })],
  ];
  for (const [step, firstFields] of nodeSteps) for (const row of nodes) {
    const fields = row.id === 13 ? firstFields : nodeFields({});
    write(`advisory.nodes.${step}.${row.id}`, 'PUT', `/v7.0/security_advisories/205/node_statuses/${900 + row.id}`, 'node_status', { ...fields, expected_content_revision: revision, expected_state: step === 'not-affected' || step === 'restore' ? 'draft' : 'published' }, (body) => {
      const { expected_content_revision, expected_state, ...values } = body; Object.assign(state.statuses[205].find((item) => item.node.id === row.id), values); rows[205].content_revision++; return ok({ node_status: state.statuses[205].find((item) => item.node.id === row.id) }, { path_params: [205, 900 + row.id] });
    }, { after: row.id === 23 ? [`advisory.nodes.${step}.13`] : step === 'not-affected' ? ['advisory.edit.publication-time'] : step === 'restore' ? ['advisory.nodes.not-affected.23'] : [] });
  }
  write('advisory.publish', 'POST', '/v7.0/security_advisories/205/publish', 'security_advisory', { expected_content_revision: revision, send_mail: false, published_at: iso(`${ui.editedPublishedAt}:37`) }, (fields) => {
    state.prePublishRevision = rows[205].content_revision; Object.assign(rows[205], { state: 'published', published_at: fields.published_at }); rows[205].content_revision++;
    return ok({ security_advisory: rows[205] }, { path_params: [205] });
  }, { after: ['advisory.cve.edited'] });
  for (const [name, path, namespace] of [['edit', '/v7.0/security_advisories/205', 'security_advisory'], ['nodes', '/v7.0/security_advisories/205/node_statuses/913', 'node_status']]) routes.push({
    id: `advisory.stale-draft.${name}`, method: 'PUT', path, min: 2, max: 2, after: ['advisory.publish'], body: (body) => {
      const fields = body[namespace]; assert.deepEqual(Object.keys(body), [namespace]); assert.equal(Number(fields.expected_content_revision), state.prePublishRevision); assert.equal(fields.expected_state, 'draft');
      const expected = name === 'edit' ? { ...text(ui.editedName, ui.editedSummary, ui.editedDescription, ui.editedResponse, ui.editedPublishedAt), expected_content_revision: fields.expected_content_revision, expected_state: 'draft' } : { ...nodeFields({}), expected_content_revision: fields.expected_content_revision, expected_state: 'draft' };
      return submitted(namespace, expected)(body);
    }, response: { status: 422, json: failure('Content revision has changed', { expected_content_revision: ['Content revision has changed'] }) },
  });
  const corrected = text(`${ui.editedName} corrected`, `${ui.editedSummary} corrected`, `${ui.editedDescription} Corrected.`, `${ui.editedResponse} Corrected.`, `${ui.editedPublishedAt}:37`);
  edit('published-text', corrected, ['advisory.publish']);
  write('advisory.edit.concurrent', 'PUT', '/v7.0/security_advisories/205', 'security_advisory', { ...corrected, expected_content_revision: revision, expected_state: 'published' }, () => { state.staleCorrectionRevision = rows[205].content_revision; rows[205].content_revision++; return ok({ security_advisory: rows[205] }, { path_params: [205] }); }, { after: ['advisory.edit.published-text'] });
  write('advisory.edit.stale-published', 'PUT', '/v7.0/security_advisories/205', 'security_advisory', { ...corrected, expected_content_revision: (value) => Number(value) === state.staleCorrectionRevision, expected_state: 'published' }, () => failure('Content revision has changed', { expected_content_revision: ['Content revision has changed'] }), { after: ['advisory.edit.concurrent'] });
  // Seeded advisory membership: unchanged rows save, missing row requires add,
  // absent fields do nothing, and retired rows have only an explicit removal.
  const unchanged = { state: 'not_affected', vulnerable_until: null, mitigated_since: null, en_note: ui.nodeNotes.en, cs_note: ui.nodeNotes.cs };
  for (let i = 0; i < 6; i++) write(`advisory.membership.unchanged.${i}`, 'PUT', '/v7.0/security_advisories/202/node_statuses/502', 'node_status', { ...unchanged, expected_content_revision: (value) => Number(value) === rows[202].content_revision, expected_state: 'published' }, () => { rows[202].content_revision++; return ok({ node_status: state.statuses[202][0] }, { path_params: [202, 502] }); }, i ? { after: [`advisory.membership.unchanged.${i - 1}`] } : {});
  write('advisory.membership.add', 'POST', '/v7.0/security_advisories/202/node_statuses', 'node_status', { node: 13, state: 'not_affected', vulnerable_until: null, mitigated_since: null, en_note: null, cs_note: null, expected_content_revision: (value) => Number(value) === rows[202].content_revision, expected_state: 'published' }, (body) => { const row = status(914, 202, node, body); state.statuses[202].push(row); rows[202].content_revision++; return ok({ node_status: row }, { path_params: [202, 914] }); });
  for (const [step, id] of [['added', 914], ['retired', 503]]) write(`advisory.membership.remove.${step}`, 'DELETE', `/v7.0/security_advisories/202/node_statuses/${id}`, 'node_status', { expected_content_revision: (value) => Number(value) === rows[202].content_revision, expected_state: 'published' }, () => { state.statuses[202] = state.statuses[202].filter((row) => row.id !== id); rows[202].content_revision++; return ok({}); });
  edit('seconds', { ...corrected, published_at: iso(`${ui.editedPublishedAt}:51`) }, ['advisory.nodes.published-restore.23']);
  cveDelete('replace-edited', edited, ['advisory.edit.seconds']); const correctedCve = cveCreate('corrected', 'CVE-2099-20004', ['advisory.cve.replace-edited']);
  edit('clear-time', { ...corrected, published_at: null }, ['advisory.cve.corrected']); cveDelete('clear-cves', correctedCve, ['advisory.edit.clear-time']);
  edit('restore-time', corrected, ['advisory.cve.clear-cves']); cveCreate('restore-cve', ui.editedCves[0], ['advisory.edit.restore-time']);
  write('advisory.update.create', 'POST', '/v7.0/security_advisory_updates', 'security_advisory_update', { security_advisory: 205, send_mail: false, published_at: iso(`${ui.editedPublishedAt}:37`), en_summary: ui.updateSummary, cs_summary: `${ui.updateSummary} cs`, en_message: ui.updateMessage, cs_message: `${ui.updateMessage} cs` }, (fields) => { const row = resourceRow(1001, { ...fields, security_advisory: rows[205], reporter_name: fixtures.admin.username, reported_by: userRows[1], created_at: stamp }); state.updates = [row]; return ok({ security_advisory_update: row }, { path_params: [1001] }); });
  read('advisory.update.show', '/v7.0/security_advisory_updates/1001', 'security_advisory_update', () => state.updates[0]);
  write('advisory.update.edit', 'PUT', '/v7.0/security_advisory_updates/1001', 'security_advisory_update', { en_summary: ui.editedUpdateSummary, cs_summary: `${ui.editedUpdateSummary} cs`, en_message: ui.editedUpdateMessage, cs_message: `${ui.editedUpdateMessage} cs` }, (fields) => { Object.assign(state.updates[0], fields); return ok({ security_advisory_update: state.updates[0] }, { path_params: [1001] }); }, { after: ['advisory.update.create'] });
  write('advisory.update.delete', 'DELETE', '/v7.0/security_advisory_updates/1001', null, {}, () => { state.updates = []; return ok({ security_advisory_update: {} }); }, { after: ['advisory.update.edit'] });
  read('advisory.outage', '/v7.0/outages/301', 'outage', outage);
  read('advisory.outage-links', '/v7.0/outage_security_advisories', 'outage_security_advisories', () => state.links, queryFields('outage_security_advisory', { outage: 301 }, ['security_advisory']));
  for (const [step, id, advisoryId] of [['detail', 1101, 205], ['outage-created', 1102, 205], ['outage-seeded', 1103, 202]]) {
    write(`advisory.link.${step}`, 'POST', '/v7.0/outage_security_advisories', 'outage_security_advisory', { outage: 301, security_advisory: advisoryId }, () => { const row = resourceRow(id, { outage,  security_advisory: rows[advisoryId], security_advisory_id: advisoryId }); state.links.push(row); return ok({ outage_security_advisory: row }, { path_params: [id] }); });
    write(`advisory.unlink.${step}`, 'DELETE', `/v7.0/outage_security_advisories/${id}`, null, {}, () => { state.links = state.links.filter((row) => row.id !== id); return ok({}); }, { after: [`advisory.link.${step}`] });
  }
  for (const [name, namespace] of [['entities', 'entity'], ['handlers', 'handler']]) read(`advisory.outage-${name}`, `/v7.0/outages/301/${name}`, name, [], {}, 0);
  read('advisory.outage-updates', '/v7.0/outage_updates', 'outage_updates', [], queryFields('outage_update', { outage: 301, limit: 25 }), 0);
  write('advisory.retract', 'POST', '/v7.0/security_advisories/205/retract', 'security_advisory', { expected_content_revision: revision, expected_state: 'published' }, () => { rows[205].state = 'retracted'; rows[205].content_revision++; return ok({ security_advisory: rows[205] }, { path_params: [205] }); });
  edit('retracted-text', { ...corrected, name: 'Retracted advisory correction' }, ['advisory.retract']);
  write('advisory.delete', 'DELETE', '/v7.0/security_advisories/205', 'security_advisory', { expected_content_revision: revision, expected_state: 'retracted' }, () => { delete rows[205]; return ok({}); }, { after: ['advisory.edit.retracted-text'] });
  read('advisory.vps', '/v7.0/vpses/101', 'vps', (req) => {
    const token = req.headers.authorization?.replace(/^Bearer /, '') || req.headers['x-haveapi-oauth2-token'];
    if (token === 'fixture-access-1') return vps;
    assert.equal(token, 'fixture-access-2', 'Undeclared VPS identity');
    const member = { ...vps };
    for (const field of ['in_rescue_mode', 'autostart_enable', 'autostart_priority', 'map_mode', 'info', 'remind_after_date', 'incident_warning']) delete member[field];
    return member;
  }, queryFields('vps', {}, ['node__location__environment,user,os_template,pool', 'node__location__environment,user,os_template,user_namespace_map']));
  const common = { ...base.actions, language: ['index', 'show'], security_advisory: ['index', 'show'], 'security_advisory.node_status': ['index'], security_advisory_cve: ['index'], security_advisory_update: ['index'], outage_security_advisory: ['index'] };
  const user = { ...common, ...rendering.actions, vps_security_advisory: ['index'] };
  const admin = { ...user, node: ['index', 'show', 'public_status'], security_advisory: ['index', 'show', 'create', 'update', 'publish', 'retract', 'delete'],
    'security_advisory.node_status': ['index', 'create', 'update', 'delete'], security_advisory_cve: ['index', 'create', 'delete'], security_advisory_update: ['index', 'show', 'create', 'update', 'delete'],
    outage_security_advisory: ['index', 'create', 'delete'], outage: ['index', 'show'], outage_update: ['index'], 'outage.entity': ['index'], 'outage.handler': ['index'] };
  for (const route of routes.filter((item) => item.method !== 'GET')) route.headers = { authorization: 'Bearer fixture-access-1' };
  return { fixtures, state, routes, session: { faviconMax: 18, identities: [fixtures.admin, fixtures.user], userRows, actionsByRole: { anonymous: common, user, admin } } };
}
module.exports = { securityAdvisories };
