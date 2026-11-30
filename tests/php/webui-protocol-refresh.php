<?php

// Reuse the OAuth token actually obtained by packaged PHP's HTTP callback,
// rather than substituting a database-seeded token. The services-only test uses
// one explicit session directory for PHP-FPM and this CLI component.
// Emit only finite test phases and bounded exception metadata. Exception
// messages, tokens, session contents and HTTP responses are never diagnostics.
$refreshPhase = 'bootstrap';
set_exception_handler(function (Throwable $error) use (&$refreshPhase) {
    $class = get_class($error);
    if (strlen($class) > 128 || !preg_match('/^[A-Za-z_][A-Za-z0-9_\\\\]*$/D', $class)) {
        $class = 'Throwable';
    }
    $code = $error->getCode();
    $record = [
        'phase' => $refreshPhase,
        'class' => $class,
        'code' => is_int($code) && $code >= -2147483648 && $code <= 2147483647 ? $code : 0,
        'file' => $error->getFile() === __FILE__ ? 'helper' : 'packaged-code',
        'line' => min(1000000, max(1, $error->getLine())),
    ];
    fwrite(STDERR, 'WEBUI_PROTOCOL_REFRESH_FAILURE ' . json_encode($record, JSON_THROW_ON_ERROR) . "\n");
    exit(1);
});
require '/etc/vpsadmin/config.php';
require WEBUI_ROOT . 'vendor/autoload.php';
require WEBUI_ROOT . 'lib/version.lib.php';

function refresh_assert($value, $message)
{
    if (!$value) {
        throw new RuntimeException($message);
    }
}

$refreshPhase = 'session';
session_save_path('/var/lib/webui-protocol-sessions');
session_id(getenv('VPSADMIN_PROTOCOL_SESSION_ID'));
session_start();
$old = $_SESSION['access_token'];
refresh_assert($_SESSION['auth_type'] === 'oauth2', 'Expected the real PHP OAuth callback session');
refresh_assert(!empty($old['refresh_token']), 'Real OAuth callback did not receive a refresh token');
$refreshPhase = 'current-token';
$api = new \HaveAPI\Client(INT_API_URL, API_VERSION, 'webui-protocol-refresh', [
    'oauth2_trusted_origins' => API_OAUTH2_TRUSTED_ORIGINS,
]);
$api->authenticate('oauth2', ['access_token' => $old]);
$userId = $api->user->current()->id;
$auth = $api->getDescription()->authentication->oauth2;
// League's IdentityProviderException code is an optional response-body field,
// not the HTTP status. Observe only the actual transport status for the strict
// replay/revocation assertions; never record tokens or response bodies.
$tokenResponseStatus = null;
$tokenHttpClient = new \GuzzleHttp\Client([
    'on_stats' => function (\GuzzleHttp\TransferStats $stats) use (&$tokenResponseStatus) {
        $tokenResponseStatus = $stats->getResponse()?->getStatusCode();
    },
]);
$provider = new \League\OAuth2\Client\Provider\GenericProvider([
    'clientId' => OAUTH2_CLIENT_ID, 'clientSecret' => OAUTH2_CLIENT_SECRET,
    'redirectUri' => 'http://webui.vpsadmin.test/?page=login&action=callback',
    'urlAuthorize' => $api->resolveOAuth2DescriptionUrl($auth->authorize_url, 'authorize_url'),
    'urlAccessToken' => $api->resolveOAuth2DescriptionUrl($auth->token_url, 'token_url'),
    'urlResourceOwnerDetails' => 'ENOTSUPPORTED',
], ['httpClient' => $tokenHttpClient]);
$refreshPhase = 'refresh';
$fresh = $provider->getAccessToken('refresh_token', ['refresh_token' => $old['refresh_token']])->jsonSerialize();
refresh_assert($fresh['access_token'] !== $old['access_token'], 'Refresh reused the old access token');
refresh_assert($fresh['refresh_token'] !== $old['refresh_token'], 'Refresh did not rotate the refresh token');
$refreshPhase = 'rotated-token';
$api->authenticate('oauth2', ['access_token' => $fresh]);
refresh_assert($api->user->current()->id === $userId, 'Refreshed PHP client changed identity');
$refreshPhase = 'replay';
$tokenResponseStatus = null;
try {
    $provider->getAccessToken('refresh_token', ['refresh_token' => $old['refresh_token']]);
    throw new RuntimeException('Consumed refresh token was accepted twice');
} catch (\League\OAuth2\Client\Provider\Exception\IdentityProviderException $error) {
    refresh_assert($tokenResponseStatus === 400, 'Unexpected refresh replay response status');
}
$refreshPhase = 'old-token';
try {
    $previous = new \HaveAPI\Client(INT_API_URL, API_VERSION, 'webui-protocol-old-access');
    $previous->authenticate('oauth2', ['access_token' => $old]);
    $previous->user->current();
    throw new RuntimeException('Refresh left the prior access token usable');
} catch (\HaveAPI\Client\Exception\AuthenticationFailed $error) {
}
$refreshPhase = 'revoke';
$api->getAuthenticationProvider()->revokeToken([
    'token' => $fresh['refresh_token'], 'token_type_hint' => 'refresh_token',
    'client_id' => OAUTH2_CLIENT_ID, 'client_secret' => OAUTH2_CLIENT_SECRET,
]);
$refreshPhase = 'revoked-token';
$tokenResponseStatus = null;
try {
    $provider->getAccessToken('refresh_token', ['refresh_token' => $fresh['refresh_token']]);
    throw new RuntimeException('Revoked refresh token was accepted');
} catch (\League\OAuth2\Client\Provider\Exception\IdentityProviderException $error) {
    refresh_assert($tokenResponseStatus === 400, 'Unexpected revoked refresh response status');
}
// Continue the normal PHP context/logout journey with the actual rotated token.
$refreshPhase = 'session-save';
$_SESSION['access_token'] = $fresh;
session_write_close();
echo "Real OAuth callback token refresh, rotation, replay refusal and old-access revocation passed\n";
