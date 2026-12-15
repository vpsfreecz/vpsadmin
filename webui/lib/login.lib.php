<?php

define('PAST_USER_ACCOUNTS_COOKIE', 'vpsAdmin-userAccounts');

function setupOAuth2ForLogin()
{
    global $api;

    $api->authenticate('oauth2', [
        'client_id' => OAUTH2_CLIENT_ID,
        'client_secret' => OAUTH2_CLIENT_SECRET,
        'redirect_uri' => getOAuth2RedirectUri(),
        'scope' => 'all',
    ]);
}

function getOAuth2RevokeParams($params = [])
{
    return array_merge($params, [
        'client_id' => OAUTH2_CLIENT_ID,
        'client_secret' => OAUTH2_CLIENT_SECRET,
    ]);
}

function post_login_redirect_target($accessUrl)
{
    $target = local_redirect_target($accessUrl, null);

    if (!$target) {
        return null;
    }

    $parts = parse_url($target);

    if ($parts === false) {
        return null;
    }

    $query = [];

    if (isset($parts['query'])) {
        parse_str($parts['query'], $query);
    }

    $page = $query['page'] ?? null;

    if (is_array($page) || in_array($page, ['login', 'jumpto', 'lang'], true)) {
        return null;
    }

    return $target;
}

function consume_login_theme()
{
    $handoff = $_SESSION['login_theme'] ?? null;
    unset($_SESSION['login_theme']);

    if (
        !isLoggedIn()
        || !is_array($handoff)
        || !is_int($handoff['expires_at'] ?? null)
        || $handoff['expires_at'] <= time()
    ) {
        return null;
    }

    $initiating = webui_theme_preference($handoff['initiating'] ?? null);
    if ($initiating === null) {
        return null;
    }
    $selected = webui_theme_preference($handoff['selected'] ?? null);

    return ['initiating' => $initiating, 'override' => $selected === $initiating ? null : $selected];
}

function loginUser($access_url, $initiatingTheme = null, $selectedTheme = null)
{
    global $xtpl, $api;

    session_destroy();
    session_start();
    unset($_SESSION['login_theme']);

    $m = $api->user->current();
    $languageCode = user_language_code($m);

    $_SESSION["user"]["id"] = $m->id;

    $_SESSION["logged_in"] = true;
    $_SESSION["auth_type"] = "oauth2";
    $_SESSION["access_token"] = $api->getAuthenticationProvider()->jsonSerialize();
    $_SESSION["user"] = [
        'id' => $m->id,
        'login' => $m->login,
        'session_length' => $m->preferred_session_length,
        'time_zone' => $m->time_zone ?? null,
        'language' => $languageCode,
    ];
    $api->setLanguage($languageCode);
    $api->setup(true);
    $_SESSION['api_description'] = $api->getDescription();
    set_request_time_zone($_SESSION["user"]["time_zone"]);
    $_SESSION["is_user"] =       ($m->level >= PRIV_USER) ? true : false;
    $_SESSION["is_poweruser"] =  ($m->level >= PRIV_POWERUSER) ? true : false;
    $_SESSION["is_admin"] =      ($m->level >= PRIV_ADMIN) ? true : false;
    $_SESSION["is_superadmin"] = ($m->level >= PRIV_SUPERADMIN) ? true : false;

    csrf_init();

    $api->user->touch($m->id);
    $initiatingTheme = webui_theme_preference($initiatingTheme);
    if ($initiatingTheme !== null) {
        $_SESSION['login_theme'] = [
            'initiating' => $initiatingTheme,
            'selected' => webui_theme_preference($selectedTheme),
            'expires_at' => time() + 120,
        ];
    }
    $redirectTarget = post_login_redirect_target($access_url);

    if ($redirectTarget) {

        redirect($redirectTarget);

    } elseif (isAdmin()) {
        redirect('?page=cluster');

    } else {
        redirect('?page=');
    }
}

function destroySession()
{
    $_SESSION["logged_in"] = false;
    $_SESSION["auth_type"] = null;
    $_SESSION["access_token"] = null;
    $_SESSION["session_token"] = null;
    unset($_SESSION["user"]);

    session_destroy();
}

function isSessionTimeoutLogout()
{
    return isset($_GET['timeout']) && $_GET['timeout'];
}

function showLogoutMessage($sessionExpired = false)
{
    global $xtpl;

    if ($sessionExpired) {
        $xtpl->perex(
            _("Session ended"),
            _("You have been logged out due to inactivity. Please sign in again to continue.")
        );
    } else {
        $xtpl->perex(_("Goodbye"), _("Logout successful"));
    }
}

function logoutUser()
{
    global $api;

    $sessionExpired = isSessionTimeoutLogout();

    if (!isLoggedIn()) {
        destroySession();
        showLogoutMessage(true);
        return;
    }

    csrf_check();
    $authType = $_SESSION["auth_type"] ?? null;
    destroySession();

    if ($authType == 'oauth2') {
        $api->getAuthenticationProvider()->revokeAccessToken(getOAuth2RevokeParams());
    } else {
        $api->logout();
    }

    showLogoutMessage($sessionExpired);
}

function logoutAndSwitchUser()
{
    global $xtpl, $api;

    if (!isLoggedIn()) {
        $redirectPath = '?page=login&action=login';

        if (isset($_GET['user']) && $_GET['user']) {
            $redirectPath .= '&user=' . urlencode($_GET['user']);
        }

        destroySession();
        redirect($redirectPath);
    }

    csrf_check();

    if ($_SESSION["auth_type"] != "oauth2") {
        $xtpl->perex(_('Unable to switch user while impersonating user'), '');
        return;
    }

    destroySession();

    $api->getAuthenticationProvider()->revokeAccessToken(
        getOAuth2RevokeParams(['close_sso' => '1'])
    );

    $redirectPath = '?page=login&action=login';

    if (isset($_GET['user']) && $_GET['user']) {
        $redirectPath .= '&user=' . urlencode($_GET['user']);
    }

    redirect($redirectPath);
}

function switchUserContext($target_user_id)
{
    global $xtpl, $api;

    $admin = $_SESSION;

    try {
        $user = $api->user->show($target_user_id);

        // Get a token for target user
        $new_session = $api->user_session->create([
            'user' => $user->id,
            'label' => getClientIdentity() . '(context switch)',
            'token_lifetime' => 'renewable_auto',
            'token_interval' => 20 * 60,
        ]);

        session_destroy();
        session_start();

        // Do this to reload description from the API
        $api->authenticate('token', ['token' => $new_session->token_full]);
        $languageCode = user_language_code($user);

        $_SESSION["logged_in"] = true;
        $_SESSION["auth_type"] = "token";
        $_SESSION["session_token"] = $new_session->token_full;
        $_SESSION["borrowed_token"] = true;
        $_SESSION["user"] = [
            'id' => $user->id,
            'login' => $user->login,
            'session_length' => 20 * 60,
            'time_zone' => $user->time_zone ?? null,
            'language' => $languageCode,
        ];
        $api->setLanguage($languageCode);
        $api->setup(true);
        $_SESSION['api_description'] = $api->getDescription();
        set_request_time_zone($_SESSION["user"]["time_zone"]);
        $_SESSION["is_user"] =       ($user->level >= PRIV_USER) ? true : false;
        $_SESSION["is_poweruser"] =  ($user->level >= PRIV_POWERUSER) ? true : false;
        $_SESSION["is_admin"] =      ($user->level >= PRIV_ADMIN) ? true : false;
        $_SESSION["is_superadmin"] = ($user->level >= PRIV_SUPERADMIN) ? true : false;

        $_SESSION["context_switch"] = true;
        $_SESSION["original_admin"] = $admin;

        notify_user(
            _("Change to") . ' ' . $user->login . ' ' . _('was successful'),
            _("Your privilege level:")
                . ' ' . $cfg_privlevel[$user->level]
        );

        redirect($_POST["next"] ?? $_GET["next"] ?? '?page=');

    } catch (\HaveAPI\Client\Exception\ActionFailed $e) {
        $xtpl->perex_format_errors(_('Failed to switch context'), $e->getResponse());
    }
}

function regainAdminUser()
{
    global $api;

    $admin = $_SESSION["original_admin"];

    if ($_SESSION["borrowed_token"] ?? false) {
        try {
            $api->logout();
            $api->authenticate('oauth2', ['access_token' => $admin['access_token']]);

        } catch (\HaveAPI\Client\Exception\ActionFailed $e) {
            notify_user(_('Failed to destroy borrowed token'), $e->getResponse());
        }
    }

    session_destroy();
    session_start();

    $_SESSION = $admin;

    redirect($_GET["next"]);
}

function getOAuth2RedirectUri()
{
    return getSelfUri() . '/?page=login&action=callback';
}

function isHttps()
{
    return ($_SERVER['HTTPS'] ?? false) || (isset($_SERVER['HTTP_X_FORWARDED_PROTO']) && $_SERVER['HTTP_X_FORWARDED_PROTO'] == 'https');
}

function sanitizedRequestHost($host)
{
    if (!is_string($host) || $host === '') {
        return null;
    }

    $host = trim(explode(',', $host)[0]);

    if (
        preg_match('/^\[[0-9a-f:.]+\](?::[0-9]{1,5})?$/i', $host)
        || preg_match('/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/', $host)
    ) {
        return $host;
    }

    return null;
}

function getSelfUri()
{
    $ret = 'http';

    if (isHttps()) {
        $ret .= 's';
    }

    $ret .= '://';

    $host = sanitizedRequestHost($_SERVER['HTTP_X_FORWARDED_HOST'] ?? null);
    if ($host) {
        return $ret . $host;
    }

    $host = sanitizedRequestHost($_SERVER['HTTP_HOST'] ?? null);
    if ($host) {
        return $ret . $host;
    }

    $serverName = sanitizedRequestHost($_SERVER['SERVER_NAME'] ?? null) ?? 'localhost';
    $serverPort = $_SERVER['SERVER_PORT'] ?? '80';

    if ($serverPort != '80') {
        $ret .= $serverName . ':' . $serverPort;
    } else {
        $ret .= $serverName;
    }

    return $ret;
}

function getWebAuthnNewRegistrationUrl()
{
    global $config;

    $url = $config->get('core', 'auth_url');

    if (!$url) {
        $url = $config->get('core', 'api_url');
    }

    if (!str_ends_with($url, '/')) {
        $url .= '/';
    }

    $url .= 'webauthn/registration/new';

    return $url;
}

function getAuthenticationToken()
{
    global $api;

    $provider = $api->getAuthenticationProvider();

    switch ($_SESSION['auth_type']) {
        case 'oauth2':
            return $provider->jsonSerialize()['access_token'];
        case 'token':
            return $provider->getToken();
        default:
            throw "Unknown authentication type";
    }
}

function savePastUserAccounts()
{
    $userAccounts = [];
    $hasCookie = isset($_COOKIE[PAST_USER_ACCOUNTS_COOKIE]);

    if ($hasCookie) {
        $userAccounts = explode(',', $_COOKIE[PAST_USER_ACCOUNTS_COOKIE]);
    }

    if (isset($_SESSION["context_switch"]) && $_SESSION["context_switch"]) {
        $isSaved = true;
    } else {
        $isSaved = in_array($_SESSION['user']['login'], $userAccounts);
    }

    if (!$isSaved) {
        $userAccounts[] = $_SESSION['user']['login'];
        sort($userAccounts);
    }

    $_SESSION['user_accounts'] = $userAccounts;

    if ($hasCookie && $isSaved) {
        return;
    }

    setcookie(
        PAST_USER_ACCOUNTS_COOKIE,
        implode(',', $userAccounts),
        [
            'expires' => time() + 7 * 24 * 60 * 60,
            'secure' => isHttps(),
        ]
    );
}

function getPastUserAccounts()
{
    return $_SESSION['user_accounts'];
}
