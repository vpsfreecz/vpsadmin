const { ok, failure, resourceRow } = require('../http.cjs');
const { supportSeed, supportVpsReads, submitted } = require('./support-pages.cjs');
const { queryFields, stamp } = require('./navigation-readonly.cjs');

function incidentEscalation() {
  const base = supportSeed();
  const { fixtures, userRows, node, location, environment, template, vps: saved } = base;
  Object.assign(environment, { can_create_vps: true, max_vps_count: 10, user_ip_ownership: false });
  Object.assign(template, { os_family: resourceRow(32, { label: 'Linux' }) });
  Object.assign(saved, { incident_warning_count: 1, incident_stop_threshold_count: 0 });
  const created = resourceRow(102, { ...saved, id: 102, is_running: false, uptime: 0, incident_warning_count: 0 });
  const state = { created: false, vpsCreateCount: 0, policies: {} };
  const keys = ['fixture_alpha', 'fixture_beta'];
  for (const id of [101, 102]) state.policies[id] = keys.map((key, i) => resourceRow(key, {
    key, label: i ? 'Second fixture policy' : 'First fixture policy', description: '', settings_category: `incident_policy_${key}`,
    count_7d: id === 101 ? 3 : 0, count_30d: id === 101 ? 3 : 0, configuration_valid: true,
    warning_limit: i ? 3 : 5, stop_limit: i ? 6 : 10, warning_period_days: 7, stop_period_days: 30,
    warning_limit_override: null, stop_limit_override: null, global_mode: 'observe', effective_mode: 'observe',
    stop_enforced: false, status: id === 101 && i ? 'warning' : 'clear', evaluation_state: 'recorded',
    evaluated_at: stamp, last_incident_at: null, last_warning_at: null, evaluation_report_id: null,
  }, [id, key]));
  const reportIds = { matched: 201, unmatched: 202, error: 203, auditOnly: 204, retired: 205, notice: 206, foreign: 207 };
  fixtures.incidentPolicies = { vpsId: 101, reports: reportIds, retiredKey: 'retired_fixture' };
  const reports = Object.fromEntries(Object.entries(reportIds).map(([name, id]) => [id, resourceRow(id, {
    subject: `Policy fixture ${name === 'auditOnly' ? 'audit-only' : name}`, text: `Saved policy fixture ${name}.`,
    codename: name === 'notice' ? 'fixture_alpha' : 'fixture_abuse', user: userRows[name === 'foreign' ? 1 : 2],
    vps: saved, raw_vps_id: 101, raw_user_id: 2,
    filed_by: userRows[1], mailbox: null, ip_address_assignment: null,
    created_at: stamp, detected_at: stamp, reported_at: stamp, vps_action: 'none', cpu_limit: null,
    notice_kind: name === 'notice' ? 'warning' : null, notice_policy_key: name === 'notice' ? 'fixture_alpha' : null,
    notice_policy_label: name === 'notice' ? 'First fixture policy' : null, notice_mail_state: 'suppressed',
  })]));
  const rendering = supportVpsReads(base, { ids: [101, 102] });
  const routes = [...base.routes, ...rendering.routes];
  const read = (id, path, namespace, value, query = {}, min = 1, max = 100) => routes.push({ id, method: 'GET', path, query, min, max,
    response: (req) => { const result = typeof value === 'function' ? value(req) : value; return { json: ok({ [namespace]: result }, Array.isArray(result) ? { total_count: result.length } : { path_params: result._meta?.path_params || [result.id] }) }; } });
  const write = (id, method, path, namespace, expected, effect, after = []) => routes.push({ id, method, path, body: submitted(namespace, expected), min: 1, max: 1, after,
    response: (req) => ({ json: effect(req.body[namespace]) }) });
  const localized = (req, rows) => rows.map((row, i) => ({ ...row, label: req.headers['accept-language']?.startsWith('cs') ? ['První testovací pravidlo', 'Druhé testovací pravidlo'][i] : row.label }));
  // These reports intentionally have no assignment or mailbox. The actual
  // Resource selectors still read their exact, explicitly empty collections.
  read('incident.assignments', '/v7.0/ip_address_assignments', 'ip_address_assignments', [], {}, 1);
  read('incident.mailboxes', '/v7.0/mailboxes', 'mailboxes', [], {}, 1);
  routes.find((route) => route.id === 'incident.assignments').headers = { authorization: 'Bearer fixture-access-2' };
  routes.find((route) => route.id === 'incident.mailboxes').headers = { authorization: 'Bearer fixture-access-1' };
  read('incident.member', '/v7.0/users/2', 'user', userRows[2]);
  const languages = [resourceRow(2, { code: 'cs', label: 'Česky' }), resourceRow(1, { code: 'en', label: 'English' })];
  for (const [index, language] of languages.entries()) {
    routes.push({ id: `incident.language.${language.code}`, method: 'PUT', path: '/v7.0/users/2',
      body: { user: { language: language.id } }, headers: { authorization: 'Bearer fixture-access-2' }, min: 1, max: 1,
      after: index ? ['incident.language.cs'] : [], response: () => {
        userRows[2].language = language;
        return { json: ok({ user: userRows[2] }, { path_params: [2] }) };
      } });
  }
  read('incident.locations', '/v7.0/locations', 'locations', [location], queryFields('location', { has_hypervisor: true }, ['environment']));
  read('incident.location', '/v7.0/locations/12', 'location', location, { '_meta[includes]': 'environment' });
  read('incident.environment', '/v7.0/environments', 'environments', [environment], {}, 0);
  read('incident.nodes', '/v7.0/nodes', 'nodes', [node], queryFields('node', { type: 'node', location: 12, hypervisor_type: 'vpsadminos', can_create_vps: true }));
  read('incident.templates', '/v7.0/os_templates/31', 'os_template', template);
  read('incident.families', '/v7.0/os_families', 'os_families', [template.os_family]);
  read('incident.available-ips', '/v7.0/users/2/available_ips', 'user', { ipv4: 0, ipv4_private: 0, ipv6: 0 }, { 'user[location]': '12' });
  const defaults = Object.entries(fixtures.vps.resources).map(([name, value], i) => resourceRow(60 + i, { environment,
    cluster_resource: resourceRow(31 + i, { name, min: 0, max: 8192, stepsize: 1 }), value, class_name: 'Vps' }));
  read('incident.defaults', '/v7.0/default_object_cluster_resources', 'default_object_cluster_resources', defaults, { 'default_object_cluster_resource[environment]': '11', 'default_object_cluster_resource[class_name]': 'Vps', '_meta[includes]': 'cluster_resource' });
  write('incident.vps.create', 'POST', '/v7.0/vpses', 'vps', { hostname: (value) => /^webui-incidents-[a-z0-9]+$/.test(value),
    os_template: 31, ...fixtures.vps.resources, info: '', user: 2, node: 13, start: false }, (fields) => {
    Object.assign(created, { hostname: fields.hostname }); state.created = true; state.vpsCreateCount++;
    return ok({ vps: created }, { path_params: [102] });
  });
  for (const row of [saved, created]) {
    read(`incident.vps.${row.id}`, `/v7.0/vpses/${row.id}`, 'vps', (req) => {
      const token = req.headers.authorization?.replace(/^Bearer /, '') || req.headers['x-haveapi-oauth2-token'];
      if (token === 'fixture-access-1') return row;
      if (token !== 'fixture-access-2') throw new Error('Undeclared VPS identity');
      const member = { ...row };
      for (const field of ['in_rescue_mode', 'autostart_enable', 'autostart_priority', 'map_mode', 'info', 'remind_after_date', 'incident_warning']) delete member[field];
      return member;
    }, queryFields('vps', {}, ['node__location__environment,user,os_template,pool', 'node__location', 'node,pool,user,os_template', 'node__location__environment,user,os_template,user_namespace_map']));
    read(`incident.policies.${row.id}`, `/v7.0/vpses/${row.id}/incident_policies`, 'incident_policies', (req) => localized(req, state.policies[row.id]));
  }
  read('incident.vpses', '/v7.0/vpses', 'vpses', (req) => [saved, ...(state.created ? [created] : [])].filter((row) => row.id > Number(req.query['vps[from_id]'] || 0)),
    queryFields('vps', { user: 2, limit: 25, from_id: [100, 101], object_state: 'active' }, ['user,node,dataset__dataset_expansion']));
  read('incident.catalog', '/v7.0/incident_policies', 'incident_policies', state.policies[102].map((row) => ({ ...row, _meta: { resolved: true, path_params: [row.key] } })));
  read('incident.policy.show', '/v7.0/vpses/102/incident_policies/fixture_alpha', 'incident_policy', () => state.policies[102][0]);
  write('incident.permission', 'PUT', '/v7.0/vpses/102', 'vps', { incident_enforcement_enabled: false }, () => { created.incident_enforcement_enabled = false; return ok({ vps: created }, { path_params: [102] }); }, ['incident.vps.create']);
  const settings = [[null, null], [5, null], [6, 12], [null, 12], [null, null]];
  settings.forEach(([warning, stop], index) => write(`incident.settings.${index}`, 'PUT', '/v7.0/vpses/102/incident_policies/fixture_alpha', 'incident_policy', { warning_limit_override: warning, stop_limit_override: stop }, () => {
    const row = state.policies[102][0]; Object.assign(row, { warning_limit_override: warning, stop_limit_override: stop, warning_limit: warning ?? 5, stop_limit: stop ?? 10 });
    return ok({ incident_policy: row }, { path_params: [102, 'fixture_alpha'] });
  }, index ? [`incident.settings.${index - 1}`] : ['incident.permission']));
  read('incident.list', '/v7.0/incident_reports', 'incident_reports', (req) => {
    const key = req.query['incident_report[policy_key]'];
    if (req.query['incident_report[vps]'] === '102') return [];
    return key === 'retired_fixture' ? [reports[205]] : key === 'fixture_alpha' ? [reports[201]] : Object.values(reports).filter((row) => row.id !== 207);
  }, queryFields('incident_report', { limit: 25, vps: [101, 102], user: 2, policy_key: ['fixture_alpha', 'retired_fixture'] }, ['user,vps,ip_address_assignment']));
  const role = (req) => req.headers.authorization === 'Bearer fixture-access-1' || req.headers['x-haveapi-oauth2-token'] === 'fixture-access-1';
  // Two authored response variants use the shared adapter's frozen synthetic
  // identities; this does not evaluate backend authorization.
  for (const [name, id] of Object.entries(reportIds)) {
    routes.push({ id: `incident.report.${name}`, method: 'GET', path: `/v7.0/incident_reports/${id}`, query: { '_meta[includes]': 'user,vps,ip_address_assignment' }, min: name === 'notice' || name === 'foreign' || name === 'auditOnly' || name === 'retired' ? 1 : 2, max: name === 'retired' ? 1 : 12,
      response: (req) => name === 'foreign' && !role(req) ? { status: 403, json: failure('Access forbidden') } : { json: ok({ incident_report: reports[id] }, { path_params: [id] }) } });
    if (name === 'notice' || name === 'foreign') continue;
    read(`incident.evaluations.${name}`, `/v7.0/incident_reports/${id}/policy_evaluations`, 'policy_evaluations', (req) => {
      if (['unmatched', 'error'].includes(name) && !role(req)) return [];
      const rows = name === 'retired' ? [{ ...state.policies[101][0], key: 'retired_fixture', label: 'Retired fixture policy' }] : state.policies[101];
      return rows.map((policy, index) => resourceRow(300 + id * 2 + index, { ...policy, policy_key: policy.key, matched: name === 'error' ? null : name !== 'unmatched',
        state: name === 'error' ? 'error' : name === 'auditOnly' ? 'audit_only' : 'recorded', count_7d: name === 'auditOnly' ? 2 : 1, count_30d: name === 'auditOnly' ? 2 : 1,
        decision: 'none', evaluated_at: stamp, error_stage: name === 'error' ? 'selection' : null, error_class: name === 'error' ? 'RuntimeError' : null }, [id, 300 + id * 2 + index]));
    }, {}, 1);
  }
  const actions = { ...base.actions, ...rendering.actions, vps: [...rendering.actions.vps, 'create'], user: ['show', 'available_ips'],
    location: ['index', 'show'], environment: ['index', 'show'], node: ['index', 'show', 'public_status'], os_template: ['index', 'show'], os_family: ['index', 'show'], default_object_cluster_resource: ['index'],
    incident_policy: ['index'], 'vps.incident_policy': ['index', 'show'], incident_report: ['index', 'show'], 'incident_report.policy_evaluation': ['index'] };
  for (const route of routes.filter((item) => item.method !== 'GET')) route.headers ||= { authorization: 'Bearer fixture-access-1' };
  return { fixtures, state, routes, session: { faviconMax: 2, identities: [fixtures.admin, fixtures.user], userRows, actionsByRole: { admin: { ...actions, mailbox: ['index'], 'vps.incident_policy': ['index', 'show', 'update'] }, user: { ...actions, user: [...actions.user, 'update'], language: ['index', 'show'], ip_address_assignment: ['index'] } } } };
}
module.exports = { incidentEscalation };
