<?php

require_once __DIR__ . '/vps_pressure_history.forms.php';

function vps_evidence_resource($vps_id = null)
{
    global $api;
    $resource = $vps_id === null ? $api->vps_evidence : $api->vps->evidence;
    if (!$resource || !$resource->index) {
        return null;
    }
    foreach (['signal', 'credit_us', 'configuration_valid', 'observation_state'] as $field) {
        if (!isset($resource->index->getParameters('output')->{$field})) {
            return null;
        }
    }
    return $vps_id === null ? $resource : $api->vps($vps_id)->evidence;
}

function vps_evidence_url(array $params = []): string
{
    return '?' . http_build_query(['page' => 'vps_evidence'] + $params, '', '&', PHP_QUERY_RFC3986);
}

function vps_evidence_sidebar(bool $withIcon = true): void
{
    global $xtpl;
    if (vps_evidence_resource()) {
        $label = h(_('VPS issues'));
        $xtpl->sbar_add(
            ($withIcon ? '<img src="template/icons/vps_ip_list.png" title="' . $label . '" /> ' : '') . $label,
            vps_evidence_url(),
            'vps-evidence.menu'
        );
    }
}

function vps_evidence_params($input = null): array
{
    $params = [];
    foreach (['user', 'vps', 'node', 'location', 'environment', 'offset', 'limit'] as $field) {
        if (!isset($_GET[$field]) || $_GET[$field] === '') {
            continue;
        }
        if (($input !== null && !isset($input->{$field})) || ($field === 'user' && !isAdmin())) {
            throw new InvalidArgumentException();
        }
        $value = $_GET[$field];
        // Nullable resource SELECTs use zero for their all-items option.
        if (in_array($field, ['node', 'location', 'environment'], true) && $value === '0') {
            continue;
        }
        if (!is_string($value) || !ctype_digit($value) || filter_var($value, FILTER_VALIDATE_INT) === false
            || (int) $value < ($field === 'offset' ? 0 : 1) || ($field === 'limit' && (int) $value > 100)) {
            throw new InvalidArgumentException();
        }
        $params[$field] = (int) $value;
    }
    if (isset($_GET['signal']) && $_GET['signal'] !== '') {
        if (($input !== null && !isset($input->signal)) || !is_string($_GET['signal']) || !preg_match('/\A[a-z][a-z0-9_]{0,63}\z/', $_GET['signal'])) {
            throw new InvalidArgumentException();
        }
        $params['signal'] = $_GET['signal'];
    }
    return $params;
}

function vps_evidence_date($value): string
{
    if ($value === null) {
        return h(_('Not available'));
    }
    return '<time datetime="' . h($value) . '">' . h(tolocaltz($value)) . '</time>';
}

function vps_evidence_bool($value): string
{
    return h($value === null ? _('Not available') : ($value ? _('Yes') : _('No')));
}

function vps_evidence_fact($label, $value): string
{
    return '<dt>' . h($label) . '</dt><dd>' . $value . '</dd>';
}

function vps_evidence_details(array $row): string
{
    $seconds = static fn($value) => $value === null ? h(_('Not available')) : h(sprintf(_('%s s'), $value));
    $facts = vps_evidence_fact(_('Recorded time'), vps_evidence_recorded_time($row))
        . vps_evidence_fact(_('Window start'), vps_evidence_date($row['window_from']))
        . vps_evidence_fact(_('Window end'), vps_evidence_date($row['window_to']))
        . vps_evidence_fact(_('Window length'), $seconds($row['window_seconds']))
        . vps_evidence_fact(_('Reporting threshold'), h(vps_evidence_threshold_text($row) ?? _('Unavailable')))
        . vps_evidence_fact(_('Repeat period'), $seconds($row['repeat_seconds']))
        . vps_evidence_fact(_('Last observed'), vps_evidence_date($row['last_observed_at']))
        . vps_evidence_fact(_('Incident reporting enabled'), vps_evidence_bool($row['reporting_enabled']))
        . vps_evidence_fact(_('Last incident'), vps_evidence_date($row['last_incident_at']));
    if ($row['configuration_valid'] !== true) {
        $facts .= vps_evidence_fact(_('Configuration'), h(_('Invalid configuration')));
    }
    $measurement = incident_evidence_measurement($row['measurement']);
    $quantity = incident_evidence_quantity($row['peak_value'], $row['peak_unit']);
    $peak = $measurement !== null && $quantity !== null
        ? sprintf(_('%s: %s'), $measurement, ($row['peak_is_lower_bound'] ? '≥' : '') . $quantity) : _('Not available');
    $facts .= vps_evidence_fact(_('Observed peak'), h($peak));
    $condition = incident_evidence_measurement($row['condition_measurement']);
    $quantity = incident_evidence_quantity($row['condition_value'], $row['condition_unit']);
    $operator = ['gt' => _('%s is greater than %s')][$row['condition_operator']] ?? null;
    $facts .= vps_evidence_fact(_('Condition'), h($condition !== null && $quantity !== null && $operator !== null
        ? sprintf($operator, $condition, $quantity) : _('Not available')));
    $vps = vps_incident_attributes($row['vps']);
    return '<details><summary>' . h(_('Details')) . '</summary><dl>' . $facts . '</dl>'
        . '<a href="' . h(vps_incident_history_url((object) ['id' => (int) $vps['id']])) . '">'
        . h(_('Incident history')) . '</a></details>';
}

function vps_evidence_recorded_time(array $row): string
{
    if ($row['configuration_valid'] !== true) {
        return h(_('Unavailable'));
    }
    if ($row['credit_us'] === 0 && $row['observation_state'] === 'no_data') {
        return h(_('No observations'));
    }
    return vps_evidence_duration($row['credit_us']);
}

function vps_evidence_duration($value): string
{
    return $value === null ? h(_('Unavailable'))
        : h(sprintf(_('%s s'), incident_evidence_seconds($value)));
}

function vps_evidence_period($seconds): string
{
    if ($seconds === null) {
        return h(_('Unavailable'));
    }
    return h($seconds % 86400 === 0
        ? format_ngettext('Last %s day', 'Last %s days', $seconds / 86400, $seconds / 86400)
        : sprintf(_('Last %s s'), $seconds));
}

function vps_evidence_threshold_text(array $row): ?string
{
    $threshold = $row['threshold_seconds'];
    if ($threshold === null || $threshold <= 0 || $row['credit_us'] === null || $row['configuration_valid'] !== true) {
        return null;
    }
    return sprintf(_('%s s'), incident_evidence_seconds($row['credit_us']) . '/' . $threshold);
}

function vps_evidence_threshold(array $row): string
{
    $value = vps_evidence_threshold_text($row);
    if ($value === null) {
        return h(_('Unavailable'));
    }
    $threshold = $row['threshold_seconds'];
    $duration = incident_evidence_seconds($row['credit_us']);
    if ($row['credit_us'] === 0 && $row['observation_state'] === 'no_data') {
        return h($value);
    }
    $label = sprintf(_('%s s recorded / %s s threshold; %s'), $duration, $threshold, strip_tags(vps_evidence_period($row['window_seconds'])));
    $ratio = min(1, max(0, $row['credit_us'] / ($threshold * 1000000)));
    $color = $ratio >= 0.8 ? 'danger' : 'warning';
    return '<meter class="vps-evidence-meter ' . $color . '" min="0" max="1" value="' . h((string) $ratio) . '" aria-label="' . h($label)
        . '" aria-valuetext="' . h($label) . '">' . h($label) . '</meter><br>' . h($value);
}

function vps_evidence_cells(array $row): array
{
    $vps = vps_incident_attributes($row['vps']);
    $id = (int) $vps['id'];
    $cells = [vps_link((object) ['id' => $id]) . ' ' . h($row['hostname'])];
    if (isAdmin()) {
        $user = isset($row['user']) ? vps_incident_attributes($row['user']) : null;
        $node = isset($row['node']) ? vps_incident_attributes($row['node']) : null;
        $cells[] = $user ? user_link((object) ['id' => (int) $user['id'], 'login' => h($user['login'] ?? '')]) : '-';
        $cells[] = $node ? node_link((object) ['id' => (int) $node['id'], 'domain_name' => h($node['domain_name'] ?? '')]) : '-';
    }
    $cells[] = '<span data-vpsadmin-doc-id="vps-evidence.signal">' . h($row['signal'] === 'rtnl_latency' ? _('Memory pressure') : $row['label']) . '</span>';
    $cells[] = vps_evidence_recorded_time($row);
    $cells[] = vps_evidence_period($row['window_seconds']);
    $cells[] = vps_evidence_threshold($row);
    return $cells;
}

function vps_evidence_filter_form($input, array $params): void
{
    global $xtpl;
    $xtpl->table_title(_('Filters'));
    $xtpl->form_create('', 'get', 'vps-evidence-filter', false);
    $xtpl->form_set_hidden_fields(['page' => 'vps_evidence']);
    foreach (['user' => _('User ID'), 'vps' => _('VPS ID')] as $field => $label) {
        if (isset($input->{$field}) && ($field !== 'user' || isAdmin())) {
            $xtpl->form_add_input($label . ':', 'text', '30', $field, $params[$field] ?? '', '');
        }
    }
    foreach (['node', 'location', 'environment'] as $field) {
        if (isset($input->{$field})) {
            api_param_to_form($field, $input->{$field}, $params[$field] ?? null);
        }
    }
    if (isset($input->signal)) {
        $signal = clone $input->signal;
        $signal->label = _('Issue');
        $choices = api_param_choices($signal, null, true);
        if ($choices === null) {
            api_param_to_form('signal', $signal, $params['signal'] ?? null);
        } else {
            if (array_key_exists('rtnl_latency', $choices)) {
                $choices['rtnl_latency'] = _('Memory pressure');
            }
            $xtpl->form_add_select(_('Issue') . ':', 'signal', $choices, $params['signal'] ?? '');
        }
    }
    if (isset($input->limit)) {
        $xtpl->form_add_input(_('Limit') . ':', 'text', '30', 'limit', $params['limit'] ?? 25, '');
    }
    $xtpl->form_out(_('Show'));
}

// Offset metadata is authoritative; Pagination\System uses a different keyset contract.
function vps_evidence_footer(array $meta, array $params, int $columns): void
{
    global $xtpl;
    $links = [];
    if ($meta['offset'] > 0) {
        $links[] = '<a class="pagination-link" href="' . h(vps_evidence_url(array_replace($params, ['offset' => max(0, $meta['offset'] - $meta['limit'])]))) . '">' . h(_('Previous')) . '</a>';
    }
    if ($meta['next_offset'] !== null) {
        $links[] = '<a class="pagination-link" href="' . h(vps_evidence_url(array_replace($params, ['offset' => $meta['next_offset']]))) . '">' . h(_('Next')) . '</a>';
    }
    $xtpl->table_td('<div class="pagination-controls">' . h(sprintf(_('Total: %d'), $meta['total_count'])) . ' ' . implode(' | ', $links) . '</div>', false, false, $columns);
    $xtpl->table_tr(false, 'pagination-row', 'pagination-row');
}

function vps_evidence_page($vps = null): void
{
    global $xtpl;
    $xtpl->title(_('VPS issues'));
    $resource = vps_evidence_resource($vps === null ? null : $vps->id);
    if (!$resource) {
        $xtpl->perex(_('VPS issue data is unavailable.'), '');
        return;
    }
    try {
        $params = $vps === null ? vps_evidence_params($resource->index->getParameters('input')) : [];
        $rows = $resource->index($params);
        $meta = (array) $rows->getMeta();
        foreach (['read_at', 'configuration_valid', 'unavailable_signals'] as $field) {
            if (!array_key_exists($field, $meta)) {
                throw new RuntimeException();
            }
        }
        $xtpl->parsed_blocks['main.table'] = ($xtpl->parsed_blocks['main.table'] ?? '')
            . '<section data-vpsadmin-doc-id="' . ($vps === null ? 'vps-evidence.overview' : 'vps.evidence.page') . '">';
        if ($vps === null) {
            vps_evidence_filter_form($resource->index->getParameters('input'), $params);
        }
        $xtpl->table_title(_('VPS issues'));
        $headers = [_('VPS')];
        if (isAdmin()) {
            $headers[] = _('User');
            $headers[] = _('Node');
        }
        array_push($headers, _('Issue'), _('Recorded time'), _('Period'), _('Reporting threshold'));
        foreach ($headers as $label) {
            $xtpl->table_add_category(h($label));
        }
        foreach ($rows as $row) {
            $attributes = vps_incident_attributes($row);
            foreach (vps_evidence_cells($attributes) as $cell) {
                $xtpl->table_td($cell);
            }
            $xtpl->table_tr();
            $xtpl->table_td(vps_evidence_details($attributes), false, false, count($headers));
            $xtpl->table_tr(false, 'vps-evidence-details-row', 'vps-evidence-details-row');
        }
        if (count($rows) === 0) {
            $xtpl->table_td(h($meta['configuration_valid'] === true ? _('No recorded time matches these filters.') : _('Invalid configuration')), false, false, count($headers));
            $xtpl->table_tr();
        }
        if ($vps === null) {
            vps_evidence_footer($meta, $params, count($headers));
        }
        $xtpl->table_out();
        $xtpl->parsed_blocks['main.table'] .= '<p>' . h(_('Time zone')) . ': ' . h(date_default_timezone_get()) . '</p>';
        $xtpl->parsed_blocks['main.table'] .= '</section>';
        if ($vps !== null) {
            vps_pressure_history_page($vps);
        }
    } catch (InvalidArgumentException $e) {
        $xtpl->perex(_('Invalid filter value.'), '');
    } catch (\HaveAPI\Client\Exception\Base|RuntimeException $e) {
        $xtpl->perex(_('Unable to load VPS issue data.'), '');
    }
}
