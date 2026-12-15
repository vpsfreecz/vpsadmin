<?php

// Nonbrowser contract against the isolated services VM, using the same
// generated configuration and Composer client as the packaged PHP interface.
require '/etc/vpsadmin/config.php';
require WEBUI_ROOT . 'vendor/autoload.php';
require WEBUI_ROOT . 'lib/version.lib.php';

function protocol_assert($condition, $message)
{
    if (!$condition) {
        throw new RuntimeException($message);
    }
}

$api = new \HaveAPI\Client(INT_API_URL, API_VERSION, 'webui-php-protocol-contract', [
    'language' => 'en',
    'oauth2_trusted_origins' => API_OAUTH2_TRUSTED_ORIGINS,
]);
$api->setup();
$anonymous = $api->getDescription();
protocol_assert(isset($anonymous->resources->system_config->actions->index), 'Missing anonymous configuration metadata');
$configuration = $api->system_config->index();
protocol_assert($configuration instanceof \HaveAPI\Client\ResourceInstanceList, 'Real typed configuration list decoding failed');

$api->authenticate('basic', [
    'user' => getenv('VPSADMIN_PROTOCOL_ADMIN_LOGIN'),
    'password' => getenv('VPSADMIN_PROTOCOL_ADMIN_PASSWORD'),
]);
$admin = $api->user->current();
protocol_assert($admin->id > 0, 'Current-user decoding failed');
$description = $api->getDescription();
protocol_assert(isset($description->resources->user->actions->update), 'Missing authenticated update metadata');
protocol_assert(isset($api->user->update->getParameters('input')->time_zone), 'Missing consumed time-zone parameter');

$savedTheme = $api->webui_user_setting->set('ui', 'theme', ['value' => 'dark']);
protocol_assert(
    $savedTheme->namespace === 'ui' && $savedTheme->key === 'theme'
    && $savedTheme->user_id === $admin->id && $savedTheme->value === 'dark',
    'PHP theme Set receipt lost its identity or raw scalar'
);
$themes = $api->webui_user_setting->list(['namespace' => 'ui', 'key' => 'theme', 'limit' => 64]);
protocol_assert(count($themes) === 1 && $themes->first()->value === 'dark', 'PHP theme Index did not return the saved scalar');

$api->user->update($admin->id, ['time_zone' => 'Europe/Prague']);
protocol_assert($api->user->show($admin->id)->time_zone === 'Europe/Prague', 'Real PHP write/read roundtrip failed');
$api->setLanguage('cs');
try {
    $api->user->update($admin->id, ['time_zone' => 'invalid/time-zone']);
    throw new RuntimeException('Invalid input was accepted');
} catch (\HaveAPI\Client\Exception\ValidationError $e) {
    protocol_assert(array_key_exists('time_zone', (array) $e->getErrors()), 'Validation field decoding failed');
} catch (\HaveAPI\Client\Exception\ActionFailed $e) {
    protocol_assert(array_key_exists('time_zone', (array) $e->getResponse()->getErrors()), 'Server validation field decoding failed');
}
protocol_assert($api->user->show($admin->id)->time_zone === 'Europe/Prague', 'Rejected write changed the database');
$api->setLanguage('en');

// The existing services topology includes its mailer, but no VPS nodes. User
// creation supplies a real action receipt; inspect its chain/state over HTTP.
$created = $api->user->create([
    'login' => 'webui-protocol-created', 'full_name' => 'Protocol Created User',
    'email' => 'webui-protocol-created@example.test', 'address' => 'Fixture address',
    'password' => 'synthetic-created-user-password', 'level' => 1,
    'language' => 1, 'vps' => false, 'mailer_enabled' => true,
]);
$receipt = $created->getApiResponse()->getMeta();
protocol_assert(is_int($receipt->action_state_id) && $receipt->action_state_id > 0, 'Real action receipt was not decoded');
$chain = $api->transaction_chain->show($receipt->action_state_id);
protocol_assert($chain->id === $receipt->action_state_id && $chain->label === 'Create user', 'Receipt is not linked to the actual chain');
$state = $api->action_state->poll($receipt->action_state_id, ['timeout' => 0]);
protocol_assert($state['id'] === $receipt->action_state_id && $state['unit'] === 'transactions', 'PHP state-poll identity/progress decoding failed');
protocol_assert(is_bool($state['finished']) && is_bool($state['status']), 'PHP receipt state lost boolean types');
protocol_assert($api->user->show($created->id)->login === 'webui-protocol-created', 'Created-user receipt has no real resource readback');

$token = $api->user_session->create([
    'user' => (int) getenv('VPSADMIN_PROTOCOL_USER_ID'),
    'label' => 'webui-php-protocol-context',
    'token_lifetime' => 'renewable_auto',
    'token_interval' => 1200,
]);
protocol_assert(is_string($token->token_full) && $token->token_full !== '', 'Real context token decoding failed');
$borrowed = new \HaveAPI\Client(INT_API_URL, API_VERSION, 'webui-php-protocol-context');
$borrowed->authenticate('token', ['token' => $token->token_full]);
protocol_assert($borrowed->user->current()->id === (int) getenv('VPSADMIN_PROTOCOL_USER_ID'), 'Context token has wrong identity');
try {
    $borrowed->user->show($admin->id);
    throw new RuntimeException('Context token accessed another account');
} catch (\HaveAPI\Client\Exception\ActionFailed $e) {
    // Real owner isolation, not a synthetic denied response.
}
$borrowed->logout();
$invalid = new \HaveAPI\Client(INT_API_URL, API_VERSION, 'webui-php-protocol-revoked');
try {
    $invalid->authenticate('token', ['token' => $token->token_full]);
    $invalid->user->current();
    throw new RuntimeException('Closed context token remained usable');
} catch (\HaveAPI\Client\Exception\AuthenticationFailed $e) {
}

$api->user->update($admin->id, ['time_zone' => 'UTC']);
echo "PHP metadata, real read/write/validation, receipt/chain/state, language and context-token contracts passed\n";
