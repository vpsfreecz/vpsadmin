const assert = require('node:assert/strict');
const { ok, resourceRow } = require('../http.cjs');
const { readonlyOverview, queryFields, stamp } = require('./navigation-readonly.cjs');

function submitted(namespace, expected) {
  return (body) => {
    assert.deepEqual(Object.keys(body || {}), [namespace]);
    assert.deepEqual(Object.keys(body[namespace]).sort(), Object.keys(expected).sort());
    for (const [key, value] of Object.entries(expected)) {
      const actual = body[namespace][key];
      if (typeof value === 'function') assert.notEqual(value(actual), false, key);
      else if (typeof value === 'boolean') assert.ok([value, String(value), value ? '1' : '0'].includes(actual), key);
      else assert.equal(String(actual ?? ''), String(value ?? ''), key);
    }
    return true;
  };
}

// One fixed support VPS. Its physical creation, status and ownership enforcement
// remain real API/node tests; these rows only feed actual PHP rendering.
function supportSeed() {
  const base = readonlyOverview();
  const { fixtures, node, userRows } = base;
  const template = resourceRow(31, { label: 'Fixture Linux', distribution: 'debian', version: '13', arch: 'x86_64', cgroup_version: 'cgroup_any', info: '', manage_hostname: true, manage_dns_resolver: true, hypervisor_type: 'vpsadminos', enabled: true });
  const pool = resourceRow(21, { name: 'fixture-tank', node, filesystem: 'tank/ct' });
  const vps = resourceRow(101, { hostname: 'support-vps.example.test', node, pool,
    user: userRows[2], os_template: template, created_at: stamp,
    object_state: 'active', expiration_date: null, remind_after_date: null, maintenance_lock: 'no', maintenance_lock_reason: '',
    is_running: true, uptime: 3600, cpu_idle: 99, used_memory: 64, used_swap: 0, used_diskspace: 32, diskspace: 1024,
    cpu: 1, memory: 128, swap: 0, dataset: resourceRow(41, { name: 'fixture-support', dataset_expansion: null }), enable_network: true, manage_hostname: true,
    dns_resolver: null, in_rescue_mode: false, loadavg1: 0, loadavg5: 0, loadavg15: 0, process_count: 1,
    enable_os_template_auto_update: false, autostart_enable: false, autostart_priority: 0, start_menu_timeout: 0,
    user_namespace_map: resourceRow(43, { label: 'Fixture namespace', user_namespace: resourceRow(44, { name: 'Fixture namespace' }) }), map_mode: 'native',
    cgroup_version: 'cgroup_any', info: '', incident_enforcement_enabled: true, incident_warning: false });
  fixtures.vps = { fixtures: { support: { id: vps.id, hostname: vps.hostname, nodeId: node.id } }, resources: { cpu: 1, memory: 128, swap: 0, diskspace: 1024, ipv4: 0, ipv4_private: 0, ipv6: 0 } };
  fixtures.osTemplates = { primary: { id: template.id, label: template.label } };
  return { ...base, vps, template, pool };
}

function supportVpsReads(base, { ids = [101] } = {}) {
  const { vps, template, userRows, fixtures, node, location, environment } = base;
  const routes = [];
  const actions = {
    vps: ['index', 'show', 'update', 'passwd', 'deploy_public_key', 'boot', 'reinstall', 'start', 'stop', 'restart', 'clone', 'swap_with', 'delete'],
    'vps.ssh_host_key': ['index'], 'vps.mount': ['index'], 'vps.feature': ['index'], 'vps.maintenance_window': ['index'],
    'user_namespace_map.entry': ['index'], user_namespace: ['show'], pool: ['show'], cluster_resource: ['show'], environment: ['show'], location: ['show'], node: ['show'], 'user.public_key': ['index'], 'user.cluster_resource': ['index'], user: ['show'], dataset: ['index', 'show'],
    network_interface: ['index'], network_interface_accounting: ['index'], dns_resolver: ['index'], host_ip_address: ['index'],
    os_template: ['index', 'show'], vps_user_data: ['index'], user_namespace_map: ['index', 'show'],
  };
  const empty = (id, path, namespace, query = {}) => routes.push({ id, method: 'GET', path, query, min: 0, max: 100, response: { json: ok({ [namespace]: [] }, { total_count: 0 }) } });
  for (const id of ids) {
    empty(`vps.${id}.keys`, `/v7.0/vpses/${id}/ssh_host_keys`, 'ssh_host_keys');
    empty(`vps.${id}.mounts`, `/v7.0/vpses/${id}/mounts`, 'mounts');
    empty(`vps.${id}.features`, `/v7.0/vpses/${id}/features`, 'features');
    const windows = Array.from({ length: 7 }, (_, weekday) => ({
      weekday, is_open: true, opens_at: 0, closes_at: 1440,
      _meta: { resolved: true, path_params: [id, id * 10 + weekday + 1] },
    }));
    routes.push({ id: `vps.${id}.maintenance`, method: 'GET', path: `/v7.0/vpses/${id}/maintenance_windows`,
      query: {}, min: 0, max: 100, response: { json: ok({ maintenance_windows: windows }, { total_count: 7, path_params: [id] }) } });
  }
  empty('vps.member-keys', '/v7.0/users/2/public_keys', 'public_keys');
  const resources = ['cpu', 'memory', 'swap', 'diskspace'].map((name, index) => resourceRow(31 + index, {
    environment, cluster_resource: resourceRow(31 + index, { name, label: name, min: 0, max: 8192, stepsize: 1 }),
    value: 8192, used: 0, free: 8192,
  }, [2, 31 + index]));
  routes.push({ id: 'vps.member-resources', method: 'GET', path: '/v7.0/users/2/cluster_resources', min: 0, max: 100,
    query: queryFields('cluster_resource', { environment: environment.id }, ['cluster_resource', 'environment,cluster_resource']), response: { json: ok({ cluster_resources: resources }) } });
  empty('vps.netifs', '/v7.0/network_interfaces', 'network_interfaces', queryFields('network_interface', { vps: ids }));
  empty('vps.accounting', '/v7.0/network_interface_accountings', 'network_interface_accountings', queryFields('network_interface_accounting', { vps: ids, year: String(new Date().getFullYear()), month: String(new Date().getMonth() + 1) }));
  empty('vps.host-addresses', '/v7.0/host_ip_addresses', 'host_ip_addresses', queryFields('host_ip_address', { vps: ids, assigned: ['true', '1'] }, ['ip_address__network']));
  empty('vps.datasets', '/v7.0/datasets', 'datasets', queryFields('dataset', { role: 'hypervisor', dataset: vps.dataset.id }));
  empty('vps.userdata', '/v7.0/vps_user_data', 'vps_user_data', queryFields('vps_user_data', { user: 2 }));
  empty('vps.namespace', '/v7.0/user_namespace_maps', 'user_namespace_maps', queryFields('user_namespace_map', { user: 2 }));
  routes.push({ id: 'vps.templates', method: 'GET', path: '/v7.0/os_templates', query: queryFields('os_template', { hypervisor_type: 'vpsadminos' }), min: 0, max: 100, response: { json: ok({ os_templates: [template] }) } });
  routes.push({ id: 'vps.dns', method: 'GET', path: '/v7.0/dns_resolvers', query: queryFields('dns_resolver', { vps: ids }), min: 0, max: 100, response: { json: ok({ dns_resolvers: [] }) } });
  empty('vps.namespace-entries', '/v7.0/user_namespace_maps/43/entries', 'entries');
  return { routes, actions };
}

function supportPages() {
  const base = supportSeed();
  const { fixtures, node, environment, location, userRows, vps } = base;
  const mailbox = { id: 201, label: 'Fixture support mailbox' };
  const assignment = { id: 202, ip_addr: '198.51.100.101', ip_prefix: 32, vps, user: userRows[2], created_at: stamp, assigned_at: stamp };
  const incident = { id: 203, subject: 'Support incident fixture', codename: 'FIXTURE-SUPPORT', text: 'Authored support incident details.',
    user: userRows[2], vps, mailbox, ip_address_assignment: assignment,
    created_at: stamp, detected_at: stamp, reported_at: stamp, filed_by: userRows[1], vps_action: 'none', cpu_limit: null, notice_kind: null };
  const rule = { id: 204, vps, action: 'notify', cgroup_pattern: '/fixture/support', label: 'Support rule', created_at: stamp, updated_at: stamp, hit_count: 1 };
  const oom = { id: 205, vps, cgroup: rule.cgroup_pattern, count: 1, created_at: stamp, reported_at: stamp, oom_report_rule: rule,
    invoked_by_name: 'fixture-process', invoked_by_pid: 10, killed_name: 'fixture-killed', killed_pid: 11 };
  const outages = Object.fromEntries([['public', 301, 'Webui Support Public Outage', 'planned_outage', 'announced', 'network'],
    ['admin', 302, 'Webui Support Admin Outage', 'unplanned_outage', 'announced', 'performance'],
    ['staged', 303, 'Webui Support Staged Outage', 'planned_outage', 'staged', 'network']].map(([key, id, summary, type, state, impact]) => [key, {
    id, en_summary: summary, cs_summary: key === 'public' ? 'Veřejný výpadek pro test WebUI' : summary,
    en_description: `${summary} details`, cs_description: `${summary} details`, type, state, impact, duration: 30,
    begins_at: stamp, finished_at: null, affected: true, auto_resolve: false, affected_direct_vps_count: 1,
    affected_indirect_vps_count: 0, affected_export_count: 1, affected_user_count: 1,
  }]));
  const monitoring = Object.fromEntries(['user_show', 'user_ack', 'user_ignore', 'admin_ack', 'admin_ignore'].map((key, index) => [key, {
    id: 401 + index, monitor: `webui support ${key === 'user_show' ? 'show' : key} event`, label: `webui support ${key === 'user_show' ? 'show' : key} event`,
    issue: `webui support ${key === 'user_show' ? 'show' : key} event`, object_name: 'Vps', object_id: vps.id,
    state: 'confirmed', user: userRows[2], created_at: stamp, updated_at: stamp, duration: 60, saved_until: null,
  }]));
  fixtures.support = {
    vps: { id: vps.id, hostname: vps.hostname, ipAddress: assignment.ip_addr, assignmentId: assignment.id }, mailbox,
    incidentReport: { id: incident.id, subject: incident.subject, codename: incident.codename, text: incident.text, ipAddress: assignment.ip_addr },
    oomReport: { id: oom.id, ruleId: rule.id, cgroup: oom.cgroup, killedName: oom.killed_name },
    outages: Object.fromEntries(Object.entries(outages).map(([key, row]) => [key, { id: row.id, summary: row.en_summary, summaryCs: row.cs_summary,
      vpsId: vps.id, vpsHostname: vps.hostname, exportId: 501, exportPath: '/fixture/support-export' }])),
    monitoring: Object.fromEntries(Object.entries(monitoring).map(([key, row]) => [key, { id: row.id, monitor: row.monitor, label: row.label, issue: row.issue, objectName: row.object_name, objectId: row.object_id, state: row.state }])),
  };
  for (const row of [mailbox, assignment, incident, rule, oom, ...Object.values(outages), ...Object.values(monitoring)]) Object.assign(row, resourceRow(row.id, row));
  const state = { rules: [rule], updates: [], languageReads: 0, languageChanges: 0 };
  const rendering = supportVpsReads(base);
  const routes = [...base.routes, ...rendering.routes];
  const read = (id, path, namespace, value, query = {}, options = {}) => routes.push({ id, method: 'GET', path, query,
    min: 1, max: 40, response: () => { const raw = typeof value === 'function' ? value() : value; const rows = Array.isArray(raw) ? raw.map((row) => resourceRow(row.id, row)) : resourceRow(raw.id, raw); return { json: ok({ [namespace]: rows }, Array.isArray(rows) ? { total_count: rows.length } : { path_params: [rows.id] }) }; }, ...options });
  const write = (id, method, path, namespace, expected, response, options = {}) => routes.push({ id, method, path,
    body: namespace ? submitted(namespace, expected) : {}, min: 1, max: 1,
    response: (req) => ({ json: response(req.body[namespace]) }), ...options });
  const languages = [resourceRow(1, { code: 'en', label: 'English' }), resourceRow(2, { code: 'cs', label: 'Česky' })];
  const lists = [
    ['nodes', 'node', [node]], ['locations', 'location', [location]], ['environments', 'environment', [environment]],
    ['components', 'component', [{ id: 1, label: 'API' }]], ['languages', 'language', languages],
    ['mailboxes', 'mailbox', [mailbox]], ['vpses', 'vps', [vps]],
  ];
  for (const [path, namespace, rows] of lists) read(`support.${path}`, `/v7.0/${path}`, path, rows,
    queryFields(namespace, { limit: [0, 25], user: 2, vps: vps.id, state: 'active', type: 'node' }, ['node__location__environment,user,os_template']), { min: 0 });
  // The outage and monitoring cases each persist Czech, then restore English.
  read('language.user.show', '/v7.0/users/2', 'user', () => { state.languageReads += 1; return userRows[2]; }, {},
    { min: 4, max: 4, headers: { authorization: 'Bearer fixture-access-2' } });
  for (const language of languages) {
    write(`language.user.${language.code}`, 'PUT', '/v7.0/users/2', 'user', { language: language.id }, () => {
      userRows[2].language = language;
      state.languageChanges += 1;
      return ok({ user: userRows[2] }, { path_params: [2] });
    }, { min: 2, max: 2, match: () => state.languageReads === state.languageChanges + 1
      && [2, 1, 2, 1][state.languageChanges] === language.id });
  }
  read('support.admin-users', '/v7.0/users', 'users', [userRows[1]], { 'user[admin]': 'true' }, { min: 0 });
  const memberVps = { ...vps };
  for (const field of ['in_rescue_mode', 'autostart_enable', 'autostart_priority', 'map_mode', 'info', 'remind_after_date']) delete memberVps[field];
  read('support.vps', `/v7.0/vpses/${vps.id}`, 'vps', vps, queryFields('vps', {}, ['node__location__environment,user,os_template,pool', 'node__location', 'node,pool,user,os_template', 'node__location__environment,user,os_template,user_namespace_map']), {
    response: (req) => {
      const token = req.headers.authorization?.replace(/^Bearer /, '') || req.headers['x-haveapi-oauth2-token'];
      assert.ok(['fixture-access-1', 'fixture-access-2'].includes(token), 'support.vps requires an authored identity');
      const row = token === 'fixture-access-2' ? memberVps : vps;
      return { json: ok({ vps: resourceRow(row.id, row) }, { path_params: [row.id] }) };
    },
  });
  read('support.incidents', '/v7.0/incident_reports', 'incident_reports', [incident], queryFields('incident_report', { limit: 25, user: 2, vps: vps.id, mailbox: mailbox.id, codename: incident.codename }, ['user,vps,ip_address_assignment']));
  read('support.incident', `/v7.0/incident_reports/${incident.id}`, 'incident_report', incident, { '_meta[includes]': 'user,vps,ip_address_assignment' });
  read('support.assignments', '/v7.0/ip_address_assignments', 'ip_address_assignments', [assignment], queryFields('ip_address_assignment', { vps: vps.id, active: true }), { min: 0 });
  read('support.ooms', '/v7.0/oom_reports', 'oom_reports', [oom], queryFields('oom_report', { limit: 25, user: 2, vps: vps.id, oom_report_rule: rule.id }, ['vps__node,vps__user']));
  read('support.oom', `/v7.0/oom_reports/${oom.id}`, 'oom_report', oom, { '_meta[includes]': 'vps__node,oom_report_rule' });
  // Finite snapshots from this authored report, not empty fallback lists.
  const oomTasks = [
    resourceRow(206, { name: oom.invoked_by_name, host_pid: oom.invoked_by_pid, vps_pid: 10, vps_uid: 0, tgid: 10,
      total_vm: 4096, rss: 1024, rss_anon: 512, rss_file: 512, rss_shmem: 0, pgtables_bytes: 4096, swapents: 0, oom_score_adj: 0 }, [oom.id, 206]),
    resourceRow(207, { name: oom.killed_name, host_pid: oom.killed_pid, vps_pid: 11, vps_uid: 0, tgid: 11,
      total_vm: 8192, rss: 2048, rss_anon: 1024, rss_file: 1024, rss_shmem: 0, pgtables_bytes: 8192, swapents: 0, oom_score_adj: 0 }, [oom.id, 207]),
  ];
  const oomUsage = [resourceRow(208, { memtype: 'memory', usage: 65536, limit: 131072, failcnt: 1 }, [oom.id, 208])];
  const oomStats = [resourceRow(209, { parameter: 'rss', value: 67108864 }, [oom.id, 209])];
  for (const [namespace, rows] of [['tasks', oomTasks], ['usages', oomUsage], ['stats', oomStats]]) {
    routes.push({ id: `support.oom.${namespace}`, method: 'GET', path: `/v7.0/oom_reports/${oom.id}/${namespace}`,
      min: 1, max: 40, response: { json: ok({ [namespace]: rows }, { total_count: rows.length, path_params: [oom.id] }) } });
  }
  read('support.rules', '/v7.0/oom_report_rules', 'oom_report_rules', () => state.rules, { 'oom_report_rule[vps]': String(vps.id) });
  for (const [name, id, action, editedAction] of [['user', 211, 'ignore', 'notify'], ['admin', 212, 'ignore', 'notify']]) {
    const pattern = `/webui-playwright-${name}-rule`;
    write(`rule.${name}.create`, 'POST', '/v7.0/oom_report_rules', 'oom_report_rule', { vps: vps.id, action, cgroup_pattern: pattern }, (fields) => {
      const row = resourceRow(id, { ...rule, ...fields, id, vps }); state.rules.push(row); return ok({ oom_report_rule: row }, { path_params: [id] });
    });
    read(`rule.${name}.show`, `/v7.0/oom_report_rules/${id}`, 'oom_report_rule', () => state.rules.find((row) => row.id === id), {}, { after: [`rule.${name}.create`] });
    write(`rule.${name}.edit`, 'PUT', `/v7.0/oom_report_rules/${id}`, 'oom_report_rule', { action: editedAction, cgroup_pattern: `${pattern}-edited` }, (fields) => { Object.assign(state.rules.find((row) => row.id === id), fields); return ok({ oom_report_rule: state.rules.find((row) => row.id === id) }, { path_params: [id] }); }, { after: [`rule.${name}.create`] });
    write(`rule.${name}.delete`, 'DELETE', `/v7.0/oom_report_rules/${id}`, null, {}, () => { state.rules = state.rules.filter((row) => row.id !== id); return ok({}); }, { after: [`rule.${name}.edit`] });
  }
  read('support.outages', '/v7.0/outages', 'outages', () => Object.values(outages), queryFields('outage', { limit: [3, 5, 25], state: ['announced', 'staged'], type: ['planned_outage', 'unplanned_outage'], impact: ['network', 'performance'], affected: ['true', '1'], user: 2, vps: vps.id, entity_name: 'Node', entity_id: node.id }));
  // Both the Czech homepage and English-restore redirect render this read.
  read('support.recent-outages', '/v7.0/outages', 'outages', () => Object.values(outages), (query) => {
    assert.deepEqual(Object.keys(query).sort(), ['outage[order]', 'outage[recent_since]']);
    assert.equal(query['outage[order]'], 'oldest');
    const since = query['outage[recent_since]'];
    assert.match(since, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    assert.ok(Number.isFinite(Date.parse(since)));
    assert.equal(new Date(`${since.slice(0, 19)}Z`).toISOString().slice(0, 19), since.slice(0, 19));
    return true;
  }, { min: 2, max: 2 });
  for (const row of Object.values(outages)) {
    read(`outage.${row.id}`, `/v7.0/outages/${row.id}`, 'outage', row);
    read(`outage.${row.id}.entities`, `/v7.0/outages/${row.id}/entities`, 'entities', [{ id: 1, name: 'Node', entity_id: node.id, label: node.domain_name }], {}, { min: 0 });
    read(`outage.${row.id}.handlers`, `/v7.0/outages/${row.id}/handlers`, 'handlers', [], {}, { min: 0 });
  }
  read('support.outage-updates', '/v7.0/outage_updates', 'outage_updates', () => state.updates, queryFields('outage_update', { outage: Object.values(outages).map((row) => row.id), limit: [25, 100] }), { min: 0 });
  const affected = { id: 501, outage: outages.public, user: userRows[2], vps, direct: true, node, location, environment };
  const exportRow = { id: 501, path: '/fixture/support-export', dataset: resourceRow(41, { name: 'support-data' }), user: userRows[2],
    host_ip_address: resourceRow(502, { addr: '203.0.113.50' }) };
  Object.assign(affected, resourceRow(affected.id, affected));
  Object.assign(exportRow, resourceRow(exportRow.id, exportRow));
  read('support.affected-vps', '/v7.0/vps_outages', 'vps_outages', [affected], queryFields('vps_outage', { outage: Object.values(outages).map((row) => row.id), user: 2, limit: 25 }, ['vps', 'vps,user', 'vps__node__location__environment,user', 'vps,user,environment,location,node']));
  read('support.affected-exports', '/v7.0/export_outages', 'export_outages', [{ ...affected, vps: undefined, export: exportRow }], queryFields('export_outage', { outage: Object.values(outages).map((row) => row.id), user: 2, limit: 25 }, ['export', 'export,user', 'export__dataset,user', 'export,user,environment,location,node']));
  read('support.affected-users', '/v7.0/user_outages', 'user_outages', [{ id: 1, outage: outages.admin, user: userRows[2], vps_count: 1, export_count: 1 }], queryFields('user_outage', { outage: 302, limit: 25 }, ['user']));
  write('outage.attributes', 'PUT', '/v7.0/outages/302', 'outage', { duration: 35, en_summary: 'Webui Support Admin Outage Edited', en_description: outages.admin.en_description, cs_summary: outages.admin.cs_summary, cs_description: outages.admin.cs_description,
    begins_at: (value) => typeof value === 'string', finished_at: null, impact: 'performance', type: 'unplanned_outage', auto_resolve: false }, (fields) => { Object.assign(outages.admin, fields); return ok({ outage: outages.admin }, { path_params: [302] }); });
  write('outage.rebuild', 'POST', '/v7.0/outages/302/rebuild_affected_vps', null, {}, () => ok({}));
  write('outage.update', 'POST', '/v7.0/outage_updates', 'outage_update', { outage: 302, send_mail: false, en_summary: 'Webui Support Admin Update', en_description: 'Deterministic browser update.' }, (fields) => { state.updates.push(resourceRow(304, { ...fields, outage: outages.admin, created_at: stamp, reporter_name: fixtures.admin.username, reported_by: userRows[1] })); return ok({ outage_update: state.updates.at(-1) }, { path_params: [304] }); });
  write('outage.announce', 'POST', '/v7.0/outage_updates', 'outage_update', { outage: 303, send_mail: false, state: 'announced' }, () => { outages.staged.state = 'announced'; return ok({ outage_update: resourceRow(305, { outage: outages.staged }) }, { path_params: [305] }); });
  read('support.monitors', '/v7.0/monitored_events', 'monitored_events', () => Object.values(monitoring), queryFields('monitored_event', { limit: 25, monitor: Object.values(monitoring).map((row) => row.monitor), object_name: 'Vps', object_id: vps.id, state: 'confirmed', user: 2, order: ['latest', 'oldest', 'longest', 'shortest'] }));
  for (const [name, row] of Object.entries(monitoring)) {
    read(`monitor.${name}`, `/v7.0/monitored_events/${row.id}`, 'monitored_event', row, {}, { min: name === 'user_show' || name === 'admin_ack' ? 1 : 0 });
    const logs = [resourceRow(601 + row.id, { passed: false, value: { issue: row.issue, state: 'confirmed' }, created_at: stamp }, [row.id, 601 + row.id])];
    routes.push({ id: `monitor.${name}.logs`, method: 'GET', path: `/v7.0/monitored_events/${row.id}/logs`,
      query: queryFields('log', { limit: 25 }), min: name === 'user_show' || name === 'admin_ack' ? 1 : 0, max: 40,
      response: { json: ok({ logs }, { total_count: logs.length, path_params: [row.id] }) } });
    if (name === 'user_show') continue;
    const operation = name.endsWith('ack') ? 'acknowledge' : 'ignore';
    write(`monitor.${name}.${operation}`, 'POST', `/v7.0/monitored_events/${row.id}/${operation}`, null, {}, () => { row.state = operation === 'ignore' ? 'ignored' : 'acknowledged'; return ok({ monitored_event: row }, { path_params: [row.id] }); });
  }
  const readActions = { ...base.actions, ...rendering.actions, vps: rendering.actions.vps, node: ['index', 'show', 'public_status'], location: ['index', 'show'], environment: ['index', 'show'],
    user: ['show', 'update'], component: ['index'], host_ip_address: ['index', 'show'], language: ['index', 'show'], ip_address_assignment: ['index', 'show'], incident_report: ['index', 'show'], oom_report: ['index', 'show'], oom_report_rule: ['index', 'show', 'create', 'update', 'delete'],
    export: ['show'], outage: ['index', 'show'], outage_update: ['index'], vps_outage: ['index'], export_outage: ['index'],
    'outage.entity': ['index'], 'outage.handler': ['index'], 'oom_report.task': ['index'], 'oom_report.usage': ['index'], 'oom_report.stat': ['index'], 'monitored_event.log': ['index'], monitored_event: ['index', 'show', 'acknowledge', 'ignore'] };
  const adminActions = { ...readActions, incident_report: ['index', 'show', 'create'], mailbox: ['index', 'show'], ip_address_assignment: ['index', 'show'], user: ['index', 'show'], component: ['index'],
    outage: ['index', 'show', 'create', 'update', 'rebuild_affected_vps'], outage_update: ['index', 'create'], user_outage: ['index'] };
  for (const route of routes.filter((item) => item.method !== 'GET')) route.headers = { authorization: `Bearer fixture-access-${route.id.startsWith('rule.user.') || route.id.startsWith('monitor.user_') || route.id.startsWith('language.user.') ? 2 : 1}` };
  return { fixtures, state, routes, session: { identities: [fixtures.admin, fixtures.user], userRows, faviconMax: 8,
    actionsByRole: { anonymous: { ...base.actions, outage: ['index', 'show'], 'outage.entity': ['index'], 'outage.handler': ['index'], outage_update: ['index'], language: ['index'] }, admin: adminActions, user: readActions } } };
}

module.exports = { supportPages, supportSeed, supportVpsReads, submitted };
