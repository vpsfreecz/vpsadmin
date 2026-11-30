<?php

// The actual packaged client crosses a real loopback socket. No API/DB,
// application configuration or browser is needed for this transport seam.
require $argv[1];
set_error_handler(function ($severity, $message, $file, $line) {
    throw new ErrorException($message, 0, $severity, $file, $line);
});
$api = new \HaveAPI\Client($argv[2], '7.0', 'webui-fixture-component', ['language' => 'en']);
$api->setup();
if (!is_array($api->system_config->index()->asArray())) {
    throw new RuntimeException('Configuration list transport failed');
}
$api->authenticate('oauth2', ['access_token' => [
    'access_token' => 'fixture-access-2', 'expires' => time() + 3600,
]]);
$current = $api->user->current();
if ($current->id !== 2 || $current->language->code !== 'en') {
    throw new RuntimeException('Shared current-user transport failed');
}
$api->user->touch(2);
$users = $api->user->index(['limit' => 1, 'meta' => ['count' => true]]);
if (count($users) !== 1) {
    throw new RuntimeException('List/meta transport failed');
}
$api->user->update(2, ['full_name' => 'Fixture updated']);
if ($api->user->show(2)->full_name !== 'Fixture updated') {
    throw new RuntimeException('Typed write/read transport failed');
}
try {
    $api->user->update(2, ['full_name' => 'Rejected fixture']);
    throw new RuntimeException('Fixture rejection was accepted');
} catch (\HaveAPI\Client\Exception\ActionFailed $error) {
    if (!isset($error->getResponse()->getErrors()->full_name)) {
        throw new RuntimeException('Error-field transport failed');
    }
}
echo "Actual packaged PHP HTTP metadata, auth header, list/meta, current/touch, write/read and error decoding passed\n";
