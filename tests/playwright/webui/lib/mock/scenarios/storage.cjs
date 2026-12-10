const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { accounts, apiUser } = require('../accounts.cjs');
const { ok, failure, resourceRow } = require('../http.cjs');

// Finite responses for storage-backup-export.spec.cjs, authored from the actual
// PHP page/form readers. These are UI receipts, not storage execution or auth
// proof: the resource specs and real-node storage parents own those guarantees.
function storage() {
  const identity = accounts();
  const resolved = (row, ...pathParams) => resourceRow(row.id, row, pathParams);
  const owner = resolved(apiUser(identity.user, { language: resolved({ id: 1, code: 'en', label: 'English' }, 1) }), 2);
  const languages = [resolved({ id: 1, code: 'en', label: 'English' }, 1), resolved({ id: 2, code: 'cs', label: 'Česky' }, 2)];
  const admin = resolved(apiUser(identity.admin, { language: languages[0] }), 1);
  const environment = resolved({ id: 1, label: 'Fixture environment' }, 1);
  const location = resolved({ id: 1, label: 'Fixture location', environment }, 1);
  const node = resolved({ id: 1, domain_name: 'fixture-node.example.test', location, hypervisor_type: 'vpsadminos', cgroup_version: 'cgroup_v2' }, 1);
  const template = resolved({ id: 1, label: 'Fixture Debian', distribution: 'debian', enabled: true, info: '', hypervisor_type: 'vpsadminos', cgroup_version: 'cgroup_v2' }, 1);
  const datasets = Object.fromEntries([
    ['nas_list', 101], ['snapshot_create', 102], ['restore', 103],
    ['download_create', 104], ['snapshot_destroy', 105], ['user_edit', 106],
    ['export_selector', 107], ['export_create', 108], ['export_snapshot', 109],
  ].map(([name, id]) => [name, { id, name: `fixture-${name.replaceAll('_', '-')}` }]));
  const snapshots = Object.fromEntries([
    ['vps_backup', 301], ['nas_list', 302], ['restore', 303],
    ['download_create', 304], ['snapshot_destroy', 305], ['export_snapshot', 306],
  ].map(([name, id]) => [name, { id, label: `Fixture ${name.replaceAll('_', ' ')}` }]));
  const vps = {
    backup: { id: 41, hostname: 'fixture-backup', datasetId: 201, childDatasetId: 202, childDatasetName: 'fixture-backup-child' },
    user_mount_create: { id: 42, hostname: 'fixture-mount', datasetId: 203, childDatasetId: 204, childDatasetName: 'fixture-mount-child' },
  };
  const exports = {
    list: { id: 501, datasetName: datasets.nas_list.name },
    ...Object.fromEntries([
      ['edit', 502], ['enable', 503], ['disable', 504], ['destroy', 505],
      ['host_add', 506], ['host_edit', 507], ['host_delete', 508],
    ].map(([name, id]) => [name, { id, hostId: id + 100 }])),
  };
  const mounts = {
    user_edit: { id: 601, vpsId: 41 }, user_toggle: { id: 602, vpsId: 41 },
    user_destroy: { id: 603, vpsId: 41 },
  };
  const downloads = { show: { id: 401, fileName: 'fixture-snapshot.tar.gz' }, destroy: { id: 402 } };
  const ipAddress = resolved({ id: 71, addr: '198.51.100.41', prefix: 32 }, 71);
  const fixtures = { ...identity, storage: { datasets, snapshots, vps, mounts, exports, downloads, ipAddresses: { assignedHost: { id: ipAddress.id } } } };

  const datasetRow = (row, role = 'primary') => resolved({
    ...row, role, user: owner, environment,
    parent: null, export: null, dataset_expansion: null,
    used: 16, referenced: 16, avail: 1024, quota: 1024, refquota: 1024,
    compressratio: 1, refcompressratio: 1, compression: true,
    recordsize: 131072, atime: false, relatime: false, sync: 'standard',
  }, row.id);
  const primaryRows = Object.values(datasets).map((row) => datasetRow(row));
  const datasetRows = [...primaryRows, ...Object.values(vps).flatMap((row) => [
    datasetRow({ id: row.datasetId, name: `${row.hostname}-root` }, 'hypervisor'),
    datasetRow({ id: row.childDatasetId, name: row.childDatasetName }, 'hypervisor'),
  ])];
  const datasetById = (id) => datasetRows.find((row) => row.id === id);
  const snapshotRow = (snapshot, datasetId) => resolved({
    ...snapshot, dataset: datasetById(datasetId), history_id: 1,
    created_at: '2026-11-01T12:00:00Z', export: null,
  }, datasetId, snapshot.id);
  const snapshotRows = [
    snapshotRow(snapshots.vps_backup, 201), snapshotRow(snapshots.nas_list, 101),
    snapshotRow(snapshots.restore, 103), snapshotRow(snapshots.download_create, 104),
    snapshotRow(snapshots.snapshot_destroy, 105), snapshotRow(snapshots.export_snapshot, 109),
  ];
  const vpsRows = Object.values(vps).map((row) => resolved({
    id: row.id, hostname: row.hostname, dataset: datasetById(row.datasetId), user: owner,
    node, pool: resolved({ id: 1, name: 'fixture-pool' }, 1), os_template: template,
    user_namespace_map: resolved({ id: 1, label: 'Fixture map', user_namespace: resolved({ id: 1 }, 1) }, 1),
    created_at: '2026-11-01T12:00:00Z', object_state: 'active', expiration_date: null,
    maintenance_lock: 'no', is_running: false, enable_network: true,
    process_count: 0, used_memory: 0, used_swap: 0, used_diskspace: 16, diskspace: 1024,
    memory: 512, cpu: 1, swap: 0, dns_resolver: null, manage_hostname: true,
    enable_os_template_auto_update: true, start_menu_timeout: 5,
    cgroup_version: 'cgroup_any', allow_admin_modifications: true,
  }, row.id));
  const mountRow = (row) => resolved({
    ...row, dataset: datasetById(202), mountpoint: `/mnt/fixture-${row.id}`,
    on_start_fail: 'mount_later', current_state: 'mounted', expiration_date: null,
    master_enabled: true, enabled: true, mode: 'rw',
  }, row.vpsId, row.id);
  const defaultFlags = { all_vps: true, rw: true, sync: true, subtree_check: false, root_squash: false };
  const exportRow = (id, datasetId = 101, snapshot = null) => resolved({
    id, dataset: datasetById(datasetId), user: owner,
    snapshot, host_ip_address: resolved({ id: 81, addr: '198.51.100.90' }, 81),
    path: `/exports/${id}`, expiration_date: null, threads: 2, ...defaultFlags,
    enabled: id !== exports.enable.id,
  }, id);
  const hostRow = (id) => resolved({ id, ip_address: ipAddress, rw: true, sync: true, subtree_check: false, root_squash: false }, id - 100, id);
  const downloadRow = (id, fileName) => resolved({
    id, file_name: fileName,
    snapshot: snapshotRows.find((row) => row.id === snapshots.download_create.id),
    user: owner, size: 16, ready: true,
    expiration_date: '2099-12-31T12:00:00Z', url: `http://downloads.example.test/${id}/${fileName}`,
  }, id);
  const state = {
    snapshots: snapshotRows,
    downloads: [downloadRow(401, downloads.show.fileName), downloadRow(402, 'fixture-remove.tar.gz')],
    mounts: Object.values(mounts).map(mountRow),
    exports: Object.values(exports).map((row) => exportRow(row.id)),
    hosts: { 506: [], 507: [hostRow(607)], 508: [hostRow(608)] },
  };
  // No wildcard resources: loops below declare only the finite fixture IDs.
  const routes = [];
  routes.push({ id: 'storage.preference.languages', method: 'GET', path: '/v7.0/languages', query: {},
    headers: { authorization: 'Bearer fixture-access-1' }, min: 10, max: 10,
    response: { json: ok({ languages }, { total_count: languages.length }) } });
  routes.push({ id: 'storage.bootstrap.member-languages', method: 'GET', path: '/v7.0/languages', query: {},
    headers: { authorization: 'Bearer fixture-access-2' }, min: 2, max: 2,
    response: { json: ok({ languages }, { total_count: languages.length }) } });
  routes.push({ id: 'storage.preference.admin', method: 'GET', path: '/v7.0/users/1', query: {},
    headers: { authorization: 'Bearer fixture-access-1' }, min: 8, max: 8,
    response: () => ({ json: ok({ user: admin }, { path_params: [admin.id] }) }) });
  for (const [index, languageId] of [1, 2, 1, 1, 2, 1, 2, 1].entries()) {
    routes.push({ id: `storage.preference.language-${index}`, method: 'PUT', path: '/v7.0/users/1', query: {},
      headers: { authorization: 'Bearer fixture-access-1' }, body: { user: { language: languageId } }, min: 1, max: 1,
      after: index ? [`storage.preference.language-${index - 1}`] : [], response: () => {
        admin.language = languages.find((language) => language.id === languageId);
        return { json: ok({ user: admin }, { path_params: [admin.id] }) };
      } });
  }
  const userHeader = { authorization: 'Bearer fixture-access-2' };
  const eitherHeader = { authorization: (value) => ['Bearer fixture-access-1', 'Bearer fixture-access-2'].includes(value) };
  function read(id, path, query, response, { min = 1, max = 16, headers = userHeader, after = [] } = {}) {
    routes.push({ id: `storage.read.${id}`, method: 'GET', path, query, headers, min, max, after,
      response: (req, current) => {
        const rows = typeof response === 'function' ? response(req, current) : response;
        const value = Object.values(rows)[0];
        return { json: ok(rows, Array.isArray(value) ? { total_count: value.length } : value?._meta || {}) };
      } });
  }
  function mutate(id, method, path, body, response, after = []) {
    routes.push({ id: `storage.mutate.${id}`, method, path, body, headers: userHeader, after,
      response: (req, current) => {
        const rows = response(req, current);
        return { json: ok(rows, { ...(Object.values(rows)[0]?._meta || {}), action_state_id: 701 }) };
      } });
  }
  read('datasets.all', '/v7.0/datasets', {}, { datasets: datasetRows }, { max: 2 });
  read('datasets.primary', '/v7.0/datasets', { 'dataset[role]': 'primary' }, { datasets: primaryRows }, { max: 4 });
  for (const row of datasetRows) {
    read(`dataset.${row.id}`, `/v7.0/datasets/${row.id}`, {}, { dataset: row }, { min: [102, 103, 104, 105, 106, 107, 108, 109, 201, 204].includes(row.id) ? 1 : 0, headers: eitherHeader, max: row.id === 102 ? 19 : 16 });
  }
  for (const row of primaryRows) {
    read(`snapshots.${row.id}`, `/v7.0/datasets/${row.id}/snapshots`, { '_meta[includes]': 'mount' },
      (_req, current) => ({ snapshots: current.snapshots.filter((snapshot) => snapshot.dataset.id === row.id) }), { max: 3 });
  }
  for (const row of snapshotRows) {
    read(`snapshot.${row.id}`, `/v7.0/datasets/${row.dataset.id}/snapshots/${row.id}`, {},
      (_req, current) => ({ snapshot: current.snapshots.find((snapshot) => snapshot.id === row.id) }), { min: [303, 304, 305, 306].includes(row.id) ? 1 : 0, max: 4 });
  }
  read('downloads.list', '/v7.0/snapshot_downloads', { '_meta[includes]': 'snapshot__dataset,user' },
    (_req, current) => ({ snapshot_downloads: current.downloads }), { max: 3 });
  read('download.show', '/v7.0/snapshot_downloads/401', { '_meta[includes]': 'snapshot__dataset,user' }, { snapshot_download: state.downloads[0] }, { max: 1 });
  read('download.destroy', '/v7.0/snapshot_downloads/402', {}, { snapshot_download: state.downloads[1] }, { max: 1 });
  mutate('snapshot.create', 'POST', '/v7.0/datasets/102/snapshots', { snapshot: { label: 'Webui user snapshot create' } }, (_req, current) => {
    const row = snapshotRow({ id: 307, label: 'Webui user snapshot create' }, 102);
    current.snapshots.push(row);
    return { snapshot: row };
  }, ['storage.read.dataset.102']);
  routes.push({ id: 'storage.mutate.snapshot.reject', method: 'POST', path: '/v7.0/datasets/102/snapshots',
    body: { snapshot: { label: 'Rejected fixture snapshot' } }, headers: userHeader,
    after: ['storage.mutate.snapshot.create'], response: { status: 422, json: failure('Fixture snapshot rejected', { label: ['Fixture rejection'] }) } });
  mutate('snapshot.restore', 'POST', '/v7.0/datasets/103/snapshots/303/rollback', {},
    () => ({ snapshot: snapshotRows.find((row) => row.id === 303) }), ['storage.read.snapshot.303']);
  mutate('download.create', 'POST', '/v7.0/snapshot_downloads', { snapshot_download: { snapshot: 304, format: 'archive' } }, (_req, current) => {
    const row = { ...downloadRow(403, 'fixture-new.tar.gz'), ready: false, url: null };
    current.downloads.push(row);
    return { snapshot_download: row };
  }, ['storage.read.snapshot.304']);
  mutate('snapshot.destroy', 'DELETE', '/v7.0/datasets/105/snapshots/305', {}, (_req, current) => {
    current.snapshots = current.snapshots.filter((row) => row.id !== 305);
    return {};
  }, ['storage.read.snapshot.305']);
  mutate('download.destroy', 'DELETE', '/v7.0/snapshot_downloads/402', {}, (_req, current) => {
    current.downloads = current.downloads.filter((row) => row.id !== 402);
    return {};
  }, ['storage.read.download.destroy']);

  read('dataset.removal-plans', '/v7.0/datasets/102/plans', {}, { plans: [] },
    { headers: { authorization: 'Bearer fixture-access-1' }, min: 8, max: 8 });
  // The actual PHP client sends typed options. Preview is a read-only receipt,
  // separate from the storage effect journal; final removal is forbidden here.
  for (const recursive of [false, true]) {
    routes.push({ id: `storage.preview.removal.${recursive ? 'recursive' : 'root'}`, method: 'POST', path: '/v7.0/datasets/102/preview_snapshot_removal', query: {},
      headers: { authorization: 'Bearer fixture-access-1' }, body: { dataset: { recursive, disable_plans: true } },
      min: 2, max: 2, after: [recursive ? 'storage.preview.removal.root' : 'storage.mutate.snapshot.create'], response: (_req, current) => {
        const snapshot = current.snapshots.find((row) => row.id === 307);
        assert.ok(snapshot, 'The earlier snapshot creation must be visible in the reviewed list');
        const snapshots = [{ id: snapshot.id, dataset_id: 102, dataset_name: datasets.snapshot_create.name,
          label: snapshot.label, created_at: snapshot.created_at }];
        if (recursive) {
          snapshots.push({ id: 308, dataset_id: 110, dataset_name: `${datasets.snapshot_create.name}/child`,
            label: 'Child snapshot', created_at: snapshot.created_at });
        }
        // A finite UI receipt only; real API specs prove the private-authority digest,
        // including selected empty datasets that are deliberately absent from rows.
        const manifest_digest = `v3:${createHash('sha256').update(JSON.stringify({ dataset: 102, recursive, snapshots })).digest('hex')}`;
        return { json: ok({ snapshots }, { manifest_digest, plans_to_disable: 0 }) };
      } });
  }
  routes.push({ id: 'storage.mutate.removal', method: 'POST', path: '/v7.0/datasets/102/remove_snapshots',
    body: () => true, min: 0, max: 0, response: { json: failure('Removal must not be submitted') } });
  read('dataset.plans', '/v7.0/datasets/106/plans', {}, { plans: [] }, { headers: eitherHeader, max: 8 });
  read('environment.plans', '/v7.0/environments/1/dataset_plans', {}, { dataset_plans: [resolved({ id: 1, label: 'Fixture daily plan' }, 1, 1)] }, { headers: eitherHeader, max: 16 });
  // The original administrator journey intentionally never submits cleanup.
  routes.push({ id: 'storage.mutate.cleanup', method: 'POST', path: (path) => /^\/v7\.0\/datasets\/(106|201)\/disable_backups$/.test(path),
    body: () => true, min: 0, max: 0, response: { json: failure('Cleanup must not be submitted') } });

  read('vps.backup-list', '/v7.0/vpses', {}, { vpses: vpsRows }, { max: 2 });
  read('vps.host-list', '/v7.0/vpses', { 'vps[limit]': '1000' }, { vpses: vpsRows }, { max: 1 });
  read('vps.return-list', '/v7.0/vpses', { '_meta[count]': 'true', '_meta[includes]': 'user,node,dataset__dataset_expansion' }, { vpses: vpsRows }, { max: 4 });
  read('user.environments', '/v7.0/users/2/environment_configs', {}, { environment_configs: [resolved({ environment, can_destroy_vps: true }, 2, 1)] }, { max: 4 });
  for (const row of vpsRows) {
    read(`vps.${row.id}`, `/v7.0/vpses/${row.id}`, {}, { vps: row }, { headers: eitherHeader, max: 8 });
    read(`vps.detail.${row.id}`, `/v7.0/vpses/${row.id}`, { '_meta[includes]': 'node__location__environment,user,os_template,user_namespace_map' }, { vps: row }, { max: 4 });
    read(`vps.backup.${row.id}`, '/v7.0/datasets', { 'dataset[dataset]': String(row.dataset.id) }, { datasets: [datasetById(row.dataset.id)] }, { max: 2 });
    read(`vps.datasets.${row.id}`, '/v7.0/datasets', { 'dataset[role]': 'hypervisor', 'dataset[dataset]': String(row.dataset.id) },
      { datasets: [datasetById(row.dataset.id + 1)] }, { max: 4 });
    read(`vps.snapshots.${row.id}`, `/v7.0/datasets/${row.dataset.id}/snapshots`, { '_meta[includes]': 'mount' },
      (_req, current) => ({ snapshots: current.snapshots.filter((snapshot) => snapshot.dataset.id === row.dataset.id) }), { headers: eitherHeader, max: 4 });
    read(`vps.mounts.${row.id}`, `/v7.0/vpses/${row.id}/mounts`, {},
      (_req, current) => ({ mounts: current.mounts.filter((mount) => mount.vpsId === row.id) }), { max: 4 });
    read(`vps.addresses.${row.id}`, '/v7.0/host_ip_addresses', { 'host_ip_address[vps]': String(row.id), 'host_ip_address[assigned]': 'true', '_meta[includes]': 'ip_address__network' }, { host_ip_addresses: [] }, { max: 4 });
    read(`vps.ssh.${row.id}`, `/v7.0/vpses/${row.id}/ssh_host_keys`, {}, { ssh_host_keys: [] }, { max: 4 });
    read(`vps.interfaces.${row.id}`, '/v7.0/network_interfaces', { 'network_interface[vps]': String(row.id) }, { network_interfaces: [] }, { max: 4 });
    read(`vps.accounting.${row.id}`, '/v7.0/network_interface_accountings', (query) => {
      assert.deepEqual(Object.keys(query).sort(), ['network_interface_accounting[month]', 'network_interface_accounting[vps]', 'network_interface_accounting[year]']);
      assert.equal(query['network_interface_accounting[vps]'], String(row.id));
      assert.match(query['network_interface_accounting[year]'], /^\d{4}$/);
      assert.match(query['network_interface_accounting[month]'], /^(?:[1-9]|1[0-2])$/);
    }, { network_interface_accountings: [] }, { max: 4 });
    read(`vps.resolvers.${row.id}`, '/v7.0/dns_resolvers', { 'dns_resolver[vps]': String(row.id) }, { dns_resolvers: [] }, { max: 4 });
    read(`vps.features.${row.id}`, `/v7.0/vpses/${row.id}/features`, {}, { features: [] }, { max: 4 });
    read(`vps.windows.${row.id}`, `/v7.0/vpses/${row.id}/maintenance_windows`, {}, { maintenance_windows: Array.from({ length: 7 }, (_, weekday) => ({ weekday, is_open: true, opens_at: 0, closes_at: 1439 })) }, { max: 4 });
    read(`vps.ips.${row.id}`, '/v7.0/ip_addresses', { 'ip_address[version]': '4', 'ip_address[vps]': String(row.id), 'ip_address[limit]': '50' }, { ip_addresses: row.id === 41 ? [ipAddress] : [] }, { max: 1 });
  }
  read('vps.admin-backup', '/v7.0/datasets', { 'dataset[dataset]': '201', 'dataset[limit]': '1' }, { datasets: [datasetById(201)] }, { headers: { authorization: 'Bearer fixture-access-1' }, max: 2 });
  read('user.keys', '/v7.0/users/2/public_keys', {}, { public_keys: [] }, { max: 8 });
  read('vps.templates', '/v7.0/os_templates', {}, { os_templates: [template] }, { max: 8 });
  read('vps.user-data', '/v7.0/vps_user_data', { 'vps_user_data[user]': '2' }, { vps_user_data: [] }, { max: 8 });
  read('user.resources', '/v7.0/users/2/cluster_resources', { 'cluster_resource[environment]': '1', '_meta[includes]': 'environment,cluster_resource' }, {
    cluster_resources: ['memory', 'cpu', 'swap'].map((name, index) => (resolved({ id: index + 1, value: 8192, free: 4096, environment, cluster_resource: resolved({ id: index + 1, name, label: name, min: 0, max: 8192, stepsize: 1 }, index + 1) }, 2, index + 1))),
  }, { max: 8 });
  read('user.maps', '/v7.0/user_namespace_maps', { 'user_namespace_map[user]': '2' }, { user_namespace_maps: [resolved({ id: 1, label: 'Fixture map' }, 1)] }, { min: 0, max: 8 });
  read('user.map-entries', '/v7.0/user_namespace_maps/1/entries', {}, { entries: [] }, { min: 0, max: 8 });
  for (const row of state.mounts) {
    read(`mount.${row.id}`, `/v7.0/vpses/41/mounts/${row.id}`, {}, (_req, current) => ({ mount: current.mounts.find((mount) => mount.id === row.id) }), { min: row.id === 602 ? 0 : 1, max: 2 });
  }
  mutate('mount.edit', 'PUT', '/v7.0/vpses/41/mounts/601', { mount: { on_start_fail: 'skip' } }, (_req, current) => {
    const row = current.mounts.find((mount) => mount.id === 601); row.on_start_fail = 'skip'; return { mount: row };
  }, ['storage.read.mount.601']);
  mutate('mount.toggle', 'PUT', '/v7.0/vpses/41/mounts/602', { mount: { enabled: false } }, (_req, current) => {
    const row = current.mounts.find((mount) => mount.id === 602); row.enabled = false; row.current_state = 'unmounted'; return { mount: row };
  }, ['storage.read.vps.mounts.41']);
  mutate('mount.destroy', 'DELETE', '/v7.0/vpses/41/mounts/603', {}, (_req, current) => {
    current.mounts = current.mounts.filter((mount) => mount.id !== 603); return {};
  }, ['storage.read.mount.603']);
  mutate('mount.create', 'POST', '/v7.0/vpses/42/mounts', { mount: { dataset: 204, mountpoint: '/mnt/fixture-mount', mode: 'rw', on_start_fail: 'skip' } }, (_req, current) => {
    const row = { ...mountRow({ id: 604, vpsId: 42 }), dataset: datasetById(204), mountpoint: '/mnt/fixture-mount', on_start_fail: 'skip' };
    current.mounts.push(row); return { mount: row };
  }, ['storage.read.vps.datasets.42', 'storage.read.dataset.204']);

  read('exports.list', '/v7.0/exports', { '_meta[includes]': 'dataset,snapshot,host_ip_address,user' }, (_req, current) => ({ exports: current.exports }), { max: 3 });
  for (const row of state.exports.concat([exportRow(509, 108), exportRow(510, 109, snapshotRows.find((snapshot) => snapshot.id === 306))])) {
    const created = row.id >= 509;
    read(`export.${row.id}`, `/v7.0/exports/${row.id}`, {}, (_req, current) => ({ export: current.exports.find((entry) => entry.id === row.id) }),
      { min: row.id === 501 ? 0 : 1, max: 6, after: created ? [`storage.mutate.export.create.${row.id === 509 ? 'current' : 'snapshot'}`] : [] });
    read(`hosts.${row.id}`, `/v7.0/exports/${row.id}/hosts`, {}, (_req, current) => ({ hosts: current.hosts[row.id] || [] }),
      { min: [501, 505].includes(row.id) ? 0 : 1, max: 5, after: created ? [`storage.mutate.export.create.${row.id === 509 ? 'current' : 'snapshot'}`] : [] });
  }
  for (const [id, datasetId, snapshot] of [[509, 108, null], [510, 109, snapshotRows.find((row) => row.id === 306)]]) {
    mutate(`export.create.${id === 509 ? 'current' : 'snapshot'}`, 'POST', '/v7.0/exports', { export: { [snapshot ? 'snapshot' : 'dataset']: snapshot?.id || datasetId, ...defaultFlags, enabled: true } }, (_req, current) => {
      const row = exportRow(id, datasetId, snapshot); current.exports.push(row); return { export: row };
    }, [`storage.read.dataset.${datasetId}`]);
  }
  mutate('export.edit', 'PUT', '/v7.0/exports/502', { export: { ...defaultFlags, rw: false, root_squash: true } }, (_req, current) => {
    const row = current.exports.find((entry) => entry.id === 502); row.rw = false; row.root_squash = true; return { export: row };
  }, ['storage.read.export.502']);
  for (const [name, id, enabled] of [['enable', 503, true], ['disable', 504, false]]) {
    mutate(`export.${name}`, 'PUT', `/v7.0/exports/${id}`, { export: { enabled } }, (_req, current) => {
      const row = current.exports.find((entry) => entry.id === id); row.enabled = enabled; return { export: row };
    }, [`storage.read.export.${id}`]);
  }
  mutate('export.destroy', 'DELETE', '/v7.0/exports/505', {}, (_req, current) => {
    current.exports = current.exports.filter((row) => row.id !== 505); return {};
  }, ['storage.read.export.505']);
  mutate('host.add', 'POST', '/v7.0/exports/506/hosts', { host: { ip_address: 71, rw: true, sync: true, subtree_check: false, root_squash: false } }, (_req, current) => {
    const row = hostRow(606); current.hosts[506].push(row); return { host: row };
  }, ['storage.read.vps.ips.41']);
  read('host.edit', '/v7.0/exports/507/hosts/607', {}, (_req, current) => ({ host: current.hosts[507][0] }), { max: 1 });
  mutate('host.edit', 'PUT', '/v7.0/exports/507/hosts/607', { host: { rw: false, sync: true, subtree_check: false, root_squash: true } }, (_req, current) => {
    const row = current.hosts[507][0]; row.rw = false; row.root_squash = true; return { host: row };
  }, ['storage.read.host.edit']);
  mutate('host.delete', 'DELETE', '/v7.0/exports/508/hosts/608', {}, (_req, current) => {
    current.hosts[508] = []; return {};
  }, ['storage.read.hosts.508']);

  const actions = {
    dataset: ['index', 'show', 'update'], 'dataset.snapshot': ['index', 'show', 'create', 'delete', 'rollback'],
    snapshot_download: ['index', 'show', 'create', 'delete'],
    export: ['index', 'show', 'create', 'update', 'delete'], 'export.host': ['index', 'show', 'create', 'update', 'delete'],
    'vps.mount': ['index', 'show', 'create', 'update', 'delete'], vps: ['index', 'show', 'update', 'reinstall'],
    'dataset.plan': ['index'], 'environment.dataset_plan': ['index', 'show'],
    environment: ['show'], cluster_resource: ['show'], language: ['show'], node: ['show'], location: ['show'], pool: ['show'],
    user: ['show'], 'user.public_key': ['index'], 'user.cluster_resource': ['index'], 'user.environment_config': ['index'],
    host_ip_address: ['index', 'show'], ip_address: ['index', 'show'], network_interface: ['index'], network_interface_accounting: ['index'],
    dns_resolver: ['index'], os_template: ['index', 'show'], vps_user_data: ['index'],
    'vps.ssh_host_key': ['index'], 'vps.feature': ['index'], 'vps.maintenance_window': ['index'],
    user_namespace: ['show'], user_namespace_map: ['index', 'show'], 'user_namespace_map.entry': ['index'],
  };
  return { fixtures, state, routes, session: { faviconMax: 4, identities: Object.values(identity), userRows: { 1: admin, 2: owner },
    actionsByRole: { user: actions, admin: { ...actions, dataset: [...actions.dataset, 'disable_backups', 'preview_snapshot_removal', 'remove_snapshots'], language: ['index', 'show'], user: ['show', 'update'] } } } };
}

module.exports = { storage };
