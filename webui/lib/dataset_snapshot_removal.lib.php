<?php

// Validate the complete typed list before any review can be acknowledged.
// The API owns storage safety and the digest; the UI never constructs a delete set.
function dataset_snapshot_removal_validate($preview, int $dataset, array $options): array
{
    $invalid = static function () {
        throw new UnexpectedValueException(_('The snapshot list is incomplete or uses an unsupported format. Request a new preview.'));
    };
    $keys = static function ($value, array $expected) use ($invalid) {
        if (!is_array($value)) {
            $invalid();
        }
        $actual = array_keys($value);
        sort($actual);
        sort($expected);
        if ($actual !== $expected) {
            $invalid();
        }
    };
    $keys($preview, ['snapshots', 'meta']);
    $keys($options, ['recursive', 'disable_plans']);
    if ($preview['meta'] instanceof stdClass) {
        $preview['meta'] = (array) $preview['meta'];
    }
    $meta = $preview['meta'];
    if ($dataset < 1 || !is_bool($options['recursive']) || !is_bool($options['disable_plans'])
        || !is_array($meta) || !is_string($meta['manifest_digest'] ?? null) || !preg_match('/\Av3:[a-f0-9]{64}\z/', $meta['manifest_digest'])
        || !is_int($meta['plans_to_disable'] ?? null) || $meta['plans_to_disable'] < 0
        || (!$options['disable_plans'] && $meta['plans_to_disable'] !== 0)
        || !is_array($preview['snapshots']) || !array_is_list($preview['snapshots'])) {
        $invalid();
    }
    $snapshots = $datasets = [];
    $lastSnapshot = null;
    foreach ($preview['snapshots'] as $index => $row) {
        if ($row instanceof stdClass) {
            $row = (array) $row;
        }
        $keys($row, ['id', 'dataset_id', 'dataset_name', 'label', 'created_at']);
        if (!is_int($row['id']) || $row['id'] < 1 || isset($snapshots[$row['id']])
            || !is_int($row['dataset_id']) || $row['dataset_id'] < 1
            || (!$options['recursive'] && $row['dataset_id'] !== $dataset)
            || !is_string($row['dataset_name']) || ($row['label'] !== null && !is_string($row['label']))
            || (isset($datasets[$row['dataset_id']]) && $datasets[$row['dataset_id']] !== $row['dataset_name'])
            || ($row['created_at'] !== null && (!is_string($row['created_at'])
                || !preg_match('/\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)\z/', $row['created_at'])))) {
            $invalid();
        }
        if ($row['created_at'] !== null) {
            $date = date_parse($row['created_at']);
            if ($date['warning_count'] || $date['error_count']) {
                $invalid();
            }
        }
        $order = [$row['dataset_id'], $row['id']];
        if ($lastSnapshot !== null && $order <= $lastSnapshot) {
            $invalid();
        }
        $snapshots[$row['id']] = true;
        $datasets[$row['dataset_id']] = $row['dataset_name'];
        $lastSnapshot = $order;
        $preview['snapshots'][$index] = $row;
    }
    return $preview;
}

function dataset_snapshot_removal_available(): bool
{
    global $api;
    if (!isAdmin() || !$api->dataset->preview_snapshot_removal || !$api->dataset->remove_snapshots) {
        return false;
    }
    foreach (['preview_snapshot_removal', 'remove_snapshots'] as $name) {
        $action = $api->dataset->{$name};
        $input = $action->getParameters('input');
        if ($action->httpMethod() !== 'POST' || ($input->recursive->type ?? null) !== 'Boolean'
            || ($input->disable_plans->type ?? null) !== 'Boolean') {
            return false;
        }
    }
    $preview = $api->dataset->preview_snapshot_removal;
    $output = $preview->getParameters('output');
    $description = $api->getDescription()->resources->dataset->actions->preview_snapshot_removal;
    $meta = $description->meta->global->output->parameters ?? null;
    return $preview->layout('output') === 'hash_list'
        && ($description->blocking ?? null) === false
        && $preview->getNamespace('output') === 'snapshots'
        && ($output->id->type ?? null) === 'Integer'
        && ($output->dataset_id->type ?? null) === 'Integer'
        && ($output->dataset_name->type ?? null) === 'String'
        && ($output->created_at->type ?? null) === 'Datetime'
        && ($output->created_at->nullable ?? false) === true
        && ($output->label->type ?? null) === 'String'
        && ($output->label->nullable ?? false) === true
        && ($meta->manifest_digest->type ?? null) === 'String'
        && ($meta->plans_to_disable->type ?? null) === 'Integer'
        && ($api->dataset->remove_snapshots->getParameters('input')->manifest_digest->type ?? null) === 'String';
}

function dataset_snapshot_removal_url(int $dataset, string $return = ''): string
{
    return '?page=dataset&action=remove_snapshots&id=' . $dataset . '&return=' . rawurlencode(local_redirect_target($return, '?page=dataset&action=edit&role=hypervisor&id=' . $dataset));
}

function dataset_snapshot_removal_options(array $values): array
{
    $options = [];
    foreach (['recursive' => '0', 'disable_plans' => '1'] as $key => $default) {
        $value = $values[$key] ?? $default;
        if (!in_array($value, ['0', '1'], true)) {
            throw new InvalidArgumentException(_('Invalid form value.'));
        }
        $options[$key] = $value === '1';
    }
    return $options;
}

function dataset_snapshot_removal_context(): string
{
    return hash('sha256', (string) ($_SESSION['user']['id'] ?? '') . ':' . ($_SESSION['csrf_base'] ?? ''));
}

function dataset_snapshot_removal_page(): void
{
    global $api, $xtpl;
    $dataset = filter_var($_GET['id'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
    if (!$dataset || !dataset_snapshot_removal_available()) {
        unset($_SESSION['dataset_snapshot_removal']);
        $xtpl->perex(_('Snapshot removal is unavailable'), '');
        return;
    }
    $return = local_redirect_target($_GET['return'] ?? '', '?page=dataset&action=edit&role=hypervisor&id=' . $dataset);
    $options = ['recursive' => false, 'disable_plans' => true];
    $state = $_SESSION['dataset_snapshot_removal'] ?? null;
    try {
        if ($state !== null) {
            if (!is_array($state) || ($state['dataset'] ?? null) !== $dataset
                || ($state['context'] ?? null) !== dataset_snapshot_removal_context()
                || !is_array($state['options'] ?? null)
                || !in_array($state['stage'] ?? null, ['review', 'final'], true)
                || !is_string($state['nonce'] ?? null) || $state['nonce'] === '') {
                throw new InvalidArgumentException(_('The review has changed. Request a new preview and confirm it again.'));
            }
            // Old or incomplete saved reviews must never render or advance under a new contract.
            $state['preview'] = dataset_snapshot_removal_validate($state['preview'] ?? null, $dataset, $state['options']);
        }
        if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
            unset($_SESSION['dataset_snapshot_removal']);
            $state = null;
        } else {
            if (!is_string($_POST['csrf_token'] ?? null) || $_POST['csrf_token'] === '') {
                throw new CsrfTokenInvalid();
            }
            $options = dataset_snapshot_removal_options($_POST);
            $phase = isset($_POST['change_options']) ? 'options' : (isset($_POST['return_review']) ? 'back' : ($_POST['phase'] ?? ''));
            if ($phase === 'preview') {
                csrf_check('dataset_snapshot_removal:preview:' . $dataset);
                unset($_SESSION['dataset_snapshot_removal']);
                $state = null;
                $response = $api->dataset($dataset)->preview_snapshot_removal($options);
                // Missing namespaces in the PHP client raise property warnings; treat
                // them as an invalid preview with ordinary feedback instead.
                $preview = ['snapshots' => @$response->getResponse(), 'meta' => @$response->getMeta()];
                $preview = dataset_snapshot_removal_validate($preview, $dataset, $options);
                $state = ['dataset' => $dataset, 'context' => dataset_snapshot_removal_context(),
                    'options' => $options, 'preview' => $preview, 'stage' => 'review', 'nonce' => bin2hex(random_bytes(16))];
            } else {
                if (!$state || $state['dataset'] !== $dataset || $state['context'] !== dataset_snapshot_removal_context()
                    || $state['options'] !== $options || !is_string($_POST['manifest_digest'] ?? null)
                    || !hash_equals($state['preview']['meta']['manifest_digest'], $_POST['manifest_digest'])) {
                    throw new InvalidArgumentException(_('The review has changed. Request a new preview and confirm it again.'));
                }
                $scope = 'dataset_snapshot_removal:' . $state['nonce'] . ':' . $state['stage'];
                csrf_check($scope);
                if ($phase === 'options') {
                    unset($_SESSION['dataset_snapshot_removal']);
                    $state = null;
                } elseif ($phase === 'continue' && $state['stage'] === 'review' && ($_POST['acknowledge'] ?? '') === '1') {
                    $state['stage'] = 'final';
                } elseif ($phase === 'back' && $state['stage'] === 'final') {
                    $state['stage'] = 'review';
                } elseif ($phase === 'remove' && $state['stage'] === 'final' && ($_POST['confirm'] ?? '') === '1') {
                    // Consume progression before submitting, including when transport/receipt is uncertain.
                    unset($_SESSION['dataset_snapshot_removal']);
                    $state = null;
                    $result = $api->dataset($dataset)->remove_snapshots($options + ['manifest_digest' => $_POST['manifest_digest']]);
                    $receipt = $result->getApiResponse()->getMeta()->action_state_id ?? null;
                    if (!is_int($receipt) || $receipt < 1) {
                        throw new UnexpectedValueException(_('The submission outcome is unknown. Check the existing tasks and remaining snapshots before trying again.'));
                    }
                    notify_user(_('Snapshot and backup removal has been queued.'));
                    redirect($return);
                    return;
                } else {
                    throw new InvalidArgumentException(_('Confirm the snapshot list before continuing.'));
                }
            }
            if ($state) {
                $_SESSION['dataset_snapshot_removal'] = $state;
            }
        }
    } catch (\HaveAPI\Client\Exception\ActionFailed $e) {
        $errors = $e->getResponse()->getErrors();
        if (in_array('stale_preview', $errors->manifest_digest ?? [], true)) {
            $xtpl->perex(_('Cannot remove snapshots'), _('The review is no longer current. Request a new preview and confirm it again.'));
        } else {
            $xtpl->perex_format_errors(_('Cannot remove snapshots'), $e->getResponse());
        }
        unset($_SESSION['dataset_snapshot_removal']);
        $state = null;
    } catch (\InvalidArgumentException|\UnexpectedValueException $e) {
        unset($_SESSION['dataset_snapshot_removal']);
        $state = null;
        $xtpl->perex(_('Cannot remove snapshots'), h($e->getMessage()));
    }
    $xtpl->title(_('Remove snapshots and backups'));
    if ($state) {
        dataset_snapshot_removal_review_form($state, $return);
    } else {
        dataset_snapshot_removal_options_form($dataset, $return, $options);
    }
    $xtpl->sbar_add(_('Back'), $return);
    $xtpl->sbar_out(_('Dataset'));
}

function dataset_snapshot_removal_options_form(int $dataset, string $return, array $options = ['recursive' => false, 'disable_plans' => true]): void
{
    global $xtpl;
    $xtpl->table_title(_('Remove snapshots and backups'));
    $xtpl->form_create(dataset_snapshot_removal_url($dataset, $return), 'post');
    $scope = 'dataset_snapshot_removal:preview:' . $dataset;
    csrf_token($scope, 1);
    $xtpl->form_csrf($scope);
    $xtpl->form_set_hidden_fields(['phase' => 'preview', 'recursive' => '0', 'disable_plans' => '0']);
    $xtpl->table_td('<p>' . h(_('Permanently remove the listed snapshots and their backups. Datasets and their files are preserved.')) . '</p>', false, false, '2');
    $xtpl->table_tr();
    $xtpl->form_add_checkbox(_('Include subdatasets'), 'recursive', '1', $options['recursive']);
    $xtpl->form_add_checkbox(_('Remove selected datasets from backup plans'), 'disable_plans', '1', $options['disable_plans']);
    $xtpl->form_out(_('Preview snapshot removal'));
}

function dataset_snapshot_removal_review_form(array $state, string $return): void
{
    global $xtpl;
    $preview = $state['preview'];
    $xtpl->table_title(_('Snapshots'));
    foreach ([_('Dataset'), _('Snapshot'), _('Label')] as $header) {
        $xtpl->table_add_category(h($header));
    }
    foreach ($preview['snapshots'] as $snapshot) {
        $xtpl->table_td('<span title="' . h(_('Dataset') . ' #' . $snapshot['dataset_id']) . '">' . h($snapshot['dataset_name']) . '</span>');
        $xtpl->table_td('<span title="' . h(_('Snapshot') . ' #' . $snapshot['id']) . '">' . h(tolocaltz($snapshot['created_at'], 'Y-m-d H:i')) . '</span>');
        $xtpl->table_td(h($snapshot['label'] ?? '-'));
        $xtpl->table_tr();
    }
    if (!$preview['snapshots']) {
        $xtpl->table_td(h(_('None')), false, false, '3');
        $xtpl->table_tr();
    }
    $xtpl->table_out();
    $final = $state['stage'] === 'final';
    $xtpl->table_title($final ? _('Permanently remove these snapshots?') : _('Review snapshot removal'));
    $xtpl->form_create(dataset_snapshot_removal_url($state['dataset'], $return), 'post');
    $scope = 'dataset_snapshot_removal:' . $state['nonce'] . ':' . $state['stage'];
    csrf_token($scope, 1);
    $xtpl->form_csrf($scope);
    $xtpl->form_set_hidden_fields(['phase' => $final ? 'remove' : 'continue',
        'recursive' => $state['options']['recursive'] ? '1' : '0',
        'disable_plans' => $state['options']['disable_plans'] ? '1' : '0',
        'manifest_digest' => $preview['meta']['manifest_digest']]);
    $xtpl->table_td(h(_('Scope') . ': ') . '<span title="' . h(_('Dataset') . ' #' . $state['dataset']) . '">'
        . h($state['options']['recursive'] ? _('This dataset and its subdatasets') : _('This dataset only')) . '</span>', false, false, '2');
    $xtpl->table_tr();
    $xtpl->table_td(h(_('Snapshots to remove') . ': ' . count($preview['snapshots'])), false, false, '2');
    $xtpl->table_tr();
    $xtpl->table_td(h($state['options']['disable_plans']
        ? _('Backup plan assignments to remove') . ': ' . $preview['meta']['plans_to_disable']
        : _('Backup plans remain enabled. They may create new snapshots and backups; the next backup may take longer.')), false, false, '2');
    $xtpl->table_tr();
    if ($final) {
        $xtpl->table_td(h(_('Permanently remove the listed snapshots and their backups. Datasets and their files are preserved.')), false, false, '2');
        $xtpl->table_tr();
        $xtpl->table_td(h(_('Removing snapshots cannot be undone. If the task fails, some snapshots may already be gone.')), false, false, '2');
        $xtpl->table_tr();
    } else {
        $xtpl->table_td('<label for="snapshot-removal-acknowledge">' . h(_('I have reviewed the snapshot list.')) . '</label>');
        $xtpl->table_td('<input type="checkbox" id="snapshot-removal-acknowledge" name="acknowledge" value="1" required>');
        $xtpl->table_tr();
    }
    $buttons = '<button type="submit" name="change_options" value="1" class="button" formnovalidate>' . h(_('Change options')) . '</button> ';
    if ($final) {
        $buttons .= '<button type="submit" name="return_review" value="1" class="button" formnovalidate>' . h(_('Back to review')) . '</button> ';
        $buttons .= '<button type="submit" name="confirm" value="1" class="button">' . h(_('Remove snapshots and backups')) . '</button>';
    } else {
        $buttons .= '<input type="submit" value="' . h(_('Continue to final confirmation')) . '" class="button">';
    }
    $xtpl->table_td($buttons, false, false, '2');
    $xtpl->table_tr(false, 'nodrag nodrop');
    $xtpl->form_out_raw();
}
