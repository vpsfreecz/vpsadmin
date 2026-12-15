<?php

/*
    ./index.php

    vpsAdmin
    Web-admin interface for vpsAdminOS (see https://vpsadminos.org)
    Copyright (C) 2008-2009 Pavel Snajdr, snajpa@snajpa.net

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/
include '/etc/vpsadmin/config.php';
session_start();
define("CRON_MODE", false);
define("DEBUG", false);

// Include libraries
include WEBUI_ROOT . 'vendor/autoload.php';
include WEBUI_ROOT . 'lib/version.lib.php';
include WEBUI_ROOT . 'lib/xtemplate.lib.php';
include WEBUI_ROOT . 'lib/functions.lib.php';
include WEBUI_ROOT . 'lib/transact.lib.php';
include WEBUI_ROOT . 'lib/vps.lib.php';
include WEBUI_ROOT . 'lib/cluster.lib.php';
include WEBUI_ROOT . 'lib/mail.lib.php';
include WEBUI_ROOT . 'lib/helpbox.lib.php';
include WEBUI_ROOT . 'lib/tips.lib.php';
include WEBUI_ROOT . 'lib/security.lib.php';
include WEBUI_ROOT . 'lib/munin.lib.php';
include WEBUI_ROOT . 'lib/login.lib.php';
include WEBUI_ROOT . 'lib/theme.lib.php';
include WEBUI_ROOT . 'lib/pagination.lib.php';

include WEBUI_ROOT . 'forms/backup.forms.php';
include WEBUI_ROOT . 'forms/cluster.forms.php';
include WEBUI_ROOT . 'forms/dataset.forms.php';
include WEBUI_ROOT . 'forms/export.forms.php';
include WEBUI_ROOT . 'forms/vps.forms.php';
include WEBUI_ROOT . 'forms/incident_policy.forms.php';
include WEBUI_ROOT . 'forms/users.forms.php';
include WEBUI_ROOT . 'forms/lifetimes.forms.php';
include WEBUI_ROOT . 'forms/object_history.forms.php';
include WEBUI_ROOT . 'forms/networking.forms.php';
include WEBUI_ROOT . 'forms/outage.forms.php';
include WEBUI_ROOT . 'forms/security_advisory.forms.php';
include WEBUI_ROOT . 'forms/ip_release.forms.php';
include WEBUI_ROOT . 'forms/monitoring.forms.php';
include WEBUI_ROOT . 'forms/userns.forms.php';
include WEBUI_ROOT . 'forms/oom_reports.forms.php';
include WEBUI_ROOT . 'forms/node.forms.php';
include WEBUI_ROOT . 'forms/incidents.forms.php';
include WEBUI_ROOT . 'forms/admin_incidents.forms.php';
include WEBUI_ROOT . 'forms/dns.forms.php';
include WEBUI_ROOT . 'forms/userdata.forms.php';

include WEBUI_ROOT . 'lib/gettext_stream.lib.php';
include WEBUI_ROOT . 'lib/gettext_inc.lib.php';
include WEBUI_ROOT . 'lib/gettext_lang.lib.php';
// include configuration
include WEBUI_ROOT . 'config_cfg.php';

$webuiLocale = Lang::detect($langs);
Lang::activate($webuiLocale);
$api = new \HaveAPI\Client(
    INT_API_URL,
    API_VERSION,
    getClientIdentity(),
    getApiClientOptions(Lang::apiCodeForLocale($langs, $webuiLocale))
);
$api->registerDescriptionChangeFunc('api_description_changed');

if (isset($_SESSION["api_description"]) && $_SESSION["api_description"]) {
    $api->setDescription($_SESSION["api_description"]);
}

// Create a template class
$xtpl = new XTemplate(WEBUI_ROOT . 'template/template.html');
$xtpl->assign('VIEWPORT', 'width=1150');
// Create a langauge class
$lang = new Lang($langs, $xtpl, $api, $webuiLocale);

$xtpl->assign("VERSION", getVersionLink());
$xtpl->assign("L_VERSION", _("Version"));
$xtpl->assign("HTML_LANG", Lang::htmlLanguageForLocale($langs, $lang->get_current_lang()));
$xtpl->assign("L_LOGIN", _("Log in"));
$xtpl->assign("L_LOGGING_IN", _("Signing in..."));
$xtpl->assign("L_LOGOUT", _("Logout"));
$xtpl->assign("L_LOGOUT_SWITCH", _("Switch user"));
$xtpl->assign("L_LOGO", _("Logo"));
$xtpl->assign("L_NAVIGATION", _("Navigation"));
$xtpl->assign("L_LEGAL_INFO", _("legal info"));
$xtpl->assign("L_VPSADMIN_TEAM", _("vpsAdmin team"));
$xtpl->assign("L_THEME", h(_("Theme")));
$xtpl->assign("L_THEME_AUTO", h(_("Automatic theme")));
$xtpl->assign("L_THEME_LIGHT", h(_("Light theme")));
$xtpl->assign("L_THEME_DARK", h(_("Dark theme")));
$xtpl->assign("L_THEME_ACCOUNT", h(_("Use account theme")));
$xtpl->assign('YEAR', date('Y'));

$api_cluster = null;
$config = null;

try {
    if (isLoggedIn()) {
        savePastUserAccounts();

        switch ($_SESSION['auth_type']) {
            case 'oauth2':
                $api->authenticate('oauth2', ['access_token' => $_SESSION['access_token']], false);
                break;
            case 'token':
                $api->authenticate('token', ['token' => $_SESSION['session_token']], false);
                break;
            default:
                die("Unknown authentication method");
        }

        try {
            set_request_time_zone($_SESSION["user"]["time_zone"] ?? null);
            $api_cluster = $api->cluster->show();

            if (!isset($_SESSION["context_switch"]) || !$_SESSION["context_switch"]) {
                $api->user->touch($_SESSION["user"]["id"]);
            }

        } catch (\HaveAPI\Client\Exception\AuthenticationFailed $e) {
            unset($_SESSION);
            session_destroy();
            $_GET["page"] = "";
        }
    }

    $config = new SystemConfig($api);

    $_GET["page"] ??= false;

    if (($_GET["page"] != "login")
                    && ($_GET["page"] != "lang")
                    && ($_GET["page"] != "about")
                    && (!isAdmin())
                    && $api_cluster && $api_cluster->maintenance_lock) {
        $request_page = "";
        include WEBUI_ROOT . 'pages/page_index.php';
        $xtpl->perex(_("Maintenance mode"), _("vpsAdmin is currently in maintenance mode, any actions are disabled. <br />
											This is usually used during outage to prevent data corruption.<br />")
                                        . "<br>" . ($api_cluster->maintenance_lock_reason ? _('Reason') . ': ' . $api_cluster->maintenance_lock_reason . '<br><br>' : '')
                                        . _("Please be patient."));
    } else {
        show_notification();

        if (
            !isLoggedIn()
            && !isset($_SESSION['access_url'])
            && !in_array($_GET['page'], ['login', 'lang'], true)
        ) {
            $_SESSION["access_url"] = $_SERVER["REQUEST_URI"];
        }

        switch ($_GET["page"]) {
            case 'adminvps':
                include WEBUI_ROOT . 'pages/page_adminvps.php';
                break;
            case 'about':
                include WEBUI_ROOT . 'pages/page_about.php';
                break;
            case 'login':
                include WEBUI_ROOT . 'pages/page_login.php';
                break;
            case 'adminm':
                include WEBUI_ROOT . 'pages/page_adminm.php';
                break;
            case 'transactions':
                include WEBUI_ROOT . 'pages/page_transactions.php';
                break;
            case 'networking':
                include WEBUI_ROOT . 'pages/page_networking.php';
                break;
            case 'cluster':
                include WEBUI_ROOT . 'pages/page_cluster.php';
                break;
            case 'log':
                include WEBUI_ROOT . 'pages/page_log.php';
                break;
            case 'dataset':
                include WEBUI_ROOT . 'pages/page_dataset.php';
                break;
            case 'export':
                include WEBUI_ROOT . 'pages/page_export.php';
                break;
            case 'backup':
                include WEBUI_ROOT . 'pages/page_backup.php';
                break;
            case 'nas':
                include WEBUI_ROOT . 'pages/page_nas.php';
                break;
            case 'incidents':
                include WEBUI_ROOT . 'pages/page_incidents.php';
                break;
            case 'lang':
                if (isset($_GET['newlang'])) {
                    $lang->change($_GET['newlang']);
                }
                break;
            case 'console':
                include WEBUI_ROOT . 'pages/page_console.php';
                break;
            case 'jumpto':
                include WEBUI_ROOT . 'pages/page_jumpto.php';
                break;
            case 'lifetimes':
                include WEBUI_ROOT . 'pages/page_lifetimes.php';
                break;
            case 'reminder':
                include WEBUI_ROOT . 'pages/page_reminder.php';
                break;
            case 'history':
                include WEBUI_ROOT . 'pages/page_history.php';
                break;
            case 'redirect':
                include WEBUI_ROOT . 'pages/page_redirect.php';
                break;
            case 'outage':
                include WEBUI_ROOT . 'pages/page_outage.php';
                break;
            case 'ip_release':
                include WEBUI_ROOT . 'pages/page_ip_release.php';
                break;
            case 'security_advisory':
                include WEBUI_ROOT . 'pages/page_security_advisory.php';
                break;
            case 'monitoring':
                include WEBUI_ROOT . 'pages/page_monitoring.php';
                break;
            case 'userns':
                include WEBUI_ROOT . 'pages/page_userns.php';
                break;
            case 'oom_reports':
                include WEBUI_ROOT . 'pages/page_oom_reports.php';
                break;
            case 'node':
                include WEBUI_ROOT . 'pages/page_node.php';
                break;
            case 'dns':
                include WEBUI_ROOT . 'pages/page_dns.php';
                break;
            case 'userdata':
                include WEBUI_ROOT . 'pages/page_userdata.php';
                break;
            default:
                include WEBUI_ROOT . 'pages/page_index.php';
        }
        $request_page = $_GET["page"];
    }

} catch (\Httpful\Exception\ConnectionErrorException $e) {
    $xtpl->perex(_('Error occured'), _('Unable to connect to the API server. Please contact the support.'));

} catch (\HaveAPI\Client\Exception\ValidationError $e) {
    error_log((string) $e);
    $xtpl->perex(
        _('Invalid input'),
        h($e->getMessage()) . '<br>' . format_validation_errors($e->getErrors())
    );

} catch (\HaveAPI\Client\Exception\ActionFailed $e) {
    $xtpl->perex_format_errors(_('Action failed'), $e->getResponse());

} catch (\HaveAPI\Client\Exception\Base $e) {
    $xtpl->perex(_('Error occured'), _('An unhandled error occured in communication with the API. Please contact the support.'));
    throw $e;
} catch (\CsrfTokenInvalid $e) {
    $xtpl->perex(_('Token invalid'), _('Your security token is either invalid or expired. Please try to repeat the action, you will be given a new, valid token.'));
}

if (isLoggedIn()) {
    $xtpl->menu_add(_("Status"), '?page=', ($_GET["page"] == ''));
    $xtpl->menu_add(_("Members"), '?page=adminm', ($_GET["page"] == 'adminm'));
    $xtpl->menu_add(_("VPS"), '?page=adminvps', ($_GET["page"] == 'adminvps'), false, 'vps.menu');
    if (isAdmin()) {
        $xtpl->menu_add(_("Backups"), '?page=backup', ($_GET["page"] == 'backup'), false, 'backups.menu');

        if (NAS_PUBLIC || isAdmin()) {
            $xtpl->menu_add(_("NAS"), '?page=nas', ($_GET["page"] == 'nas'));
        }

        $xtpl->menu_add(_("Exports"), '?page=export', ($_GET["page"] == 'export'), false, 'exports.menu');
        $xtpl->menu_add(_("Networking"), '?page=networking', ($_GET["page"] == 'networking'), false, 'networking.menu');
        $xtpl->menu_add(_("DNS"), '?page=dns', ($_GET["page"] == 'dns'), false, 'dns.menu');
        $xtpl->menu_add(_("Cluster"), '?page=cluster', ($_GET["page"] == 'cluster'));
        $xtpl->menu_add(_("Transaction log"), '?page=transactions', ($_GET["page"] == 'transactions'), true);
    } else {
        $xtpl->menu_add(_("Backups"), '?page=backup', ($_GET["page"] == 'backup'), false, 'backups.menu');

        if (NAS_PUBLIC || isAdmin()) {
            $xtpl->menu_add(_("NAS"), '?page=nas', ($_GET["page"] == 'nas'));
        }

        if (isExportPublic()) {
            $xtpl->menu_add(_("Exports"), '?page=export', ($_GET["page"] == 'export'), false, 'exports.menu');
        }

        if (USERNS_PUBLIC) {
            $xtpl->menu_add(_("User namespaces"), '?page=userns', ($_GET["page"] == 'userns'));
        }

        $xtpl->menu_add(_("Networking"), '?page=networking', ($_GET["page"] == 'networking'), false, 'networking.menu');
        $xtpl->menu_add(_("DNS"), '?page=dns', ($_GET["page"] == 'dns'), false, 'dns.menu');
        $xtpl->menu_add(_("Transaction log"), '?page=transactions', ($_GET["page"] == 'transactions'), true);
    }

    try {
        list_transaction_chains();

    } catch (\HaveAPI\Client\Exception\AuthenticationFailed $e) {
        unset($_SESSION);
        session_destroy();
        $_GET["page"] = "";
    }

} else {
    $xtpl->menu_add(_("Status"), '?page=', ($_GET["page"] == ''));
    $xtpl->menu_add(_("About vpsAdmin"), '?page=about', ($_GET["page"] == 'about'), true);
}

$xtpl->logbox(
    isLoggedIn(),
    isset($_SESSION["user"]) ? $_SESSION["user"]["login"] : false,
    isAdmin(),
    $api_cluster ? $api_cluster->maintenance_lock : false
);

if ($config) {
    $xtpl->adminbox($config->getLocalized("webui", "sidebar"));
}

webui_render_sidebar_tips();

try {
    $help = get_helpbox();
} catch (\Httpful\Exception\ConnectionErrorException $e) {
}

if (isAdmin()) {
    $helpEditUrl = '?page=cluster&action=helpboxes_add'
        . '&help_page=' . rawurlencode($_GET["page"] ?? '')
        . '&help_action=' . rawurlencode($_GET["action"] ?? '');
    $help .= '<p><a href="' . h($helpEditUrl) . '" title="' . h(_("Edit")) . '"><img src="template/icons/edit.png" title="' . h(_("Edit")) . '">' . h(_("Edit help box")) . '</a></p>';
}

if ($help) {
    $xtpl->helpbox(_("Help"), nl2br($help));
}

$lang->lang_switcher();

if ($config) {
    $xtpl->assign('PAGE_TITLE', $config->get("webui", "document_title"));
}

if (defined('TRACKING_CODE')) {
    $xtpl->assign('TRACKING_CODE', TRACKING_CODE);
}
$accountTheme = webui_account_theme();
$handoff = consume_login_theme();
$xtpl->assign('V_ACCOUNT_THEME', h($accountTheme));
$xtpl->assign('V_LOGIN_THEME', h($handoff['initiating'] ?? $loginInitiatingTheme ?? null));
$xtpl->assign('V_LOGIN_THEME_OVERRIDE', h($handoff['override'] ?? null));
$xtpl->assign('V_THEME_SIGNED_IN', isLoggedIn() ? '1' : '0');
if ($accountTheme === 'light' || $accountTheme === 'dark') {
    $xtpl->assign('V_THEME_ATTRIBUTE', ' data-theme="' . h($accountTheme) . '"');
}
if (webui_theme_account_id() !== null) {
    $xtpl->parse('main.theme_account');
}
$xtpl->assign('API_SPENT_TIME', round($api->getSpentTime(), 3));
$xtpl->prepare_layout();
$xtpl->parse('main');
$xtpl->out('main');
