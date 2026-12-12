<?php

function setup_console()
{
    global $xtpl, $api;

    try {
        $vps = $api->vps->find($_GET['veid'], [
            'meta' => ['includes', 'node__location'],
        ]);

    } catch (\HaveAPI\Client\Exception\ActionFailed $e) {
        $xtpl->perex_format_errors(_('VPS not found'), $e->getResponse());
        return;
    }

    try {
        $t = $vps->console_token->create();

    } catch (\HaveAPI\Client\Exception\ActionFailed $e) {
        $xtpl->perex_format_errors(_('Unable to acquire console token'), $e->getResponse());
        return;
    }

    $server = $vps->node->location->remote_console_server;

    if (!$server) {
        $xtpl->perex(_('No console server available'), _('There is no console server for this location.'));
        return;
    }

    $console_url = $server . '/console/' . $vps->id . '?' . http_build_query(
        ['session' => $t->token],
        '',
        '&',
        PHP_QUERY_RFC3986
    );

    $xtpl->perex(
        _('Remote Console for VPS') . ' <a href="?page=adminvps&action=info&veid=' . $vps->id . '">#' . $vps->id . '</a>',
        '<iframe data-console-url="' . htmlspecialchars($console_url, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8') . '" width="100%" height="900px" border="1" id="vpsadmin-console-frame"></iframe>
<script type="text/javascript">
(function () {
    var frame = document.getElementById("vpsadmin-console-frame");
    var url = new URL(frame.dataset.consoleUrl, document.baseURI);
    frame.removeAttribute("data-console-url");

    if (url.protocol === "http:" || url.protocol === "https:") {
        url.searchParams.set("parent_origin", window.location.origin);
        var root = document.documentElement;
        var media = window.matchMedia("(prefers-color-scheme: dark)");

        function sendTheme() {
            var theme = root.getAttribute("data-theme");
            if (theme !== "light" && theme !== "dark") {
                theme = media.matches ? "dark" : "light";
            }
            frame.contentWindow.postMessage({type: "vpsadmin-console-theme", theme: theme}, url.origin);
        }

        var observer = new MutationObserver(sendTheme);
        observer.observe(root, {attributeFilter: ["data-theme"]});
        frame.addEventListener("load", sendTheme);
        if (media.addEventListener) media.addEventListener("change", sendTheme);
        else media.addListener(sendTheme);
        window.addEventListener("pagehide", function (event) {
            if (event.persisted) return;
            observer.disconnect();
            frame.removeEventListener("load", sendTheme);
            if (media.removeEventListener) media.removeEventListener("change", sendTheme);
            else media.removeListener(sendTheme);
        });
    }

    frame.src = url.href;
}());
</script>
'
    );

    $jsString = function ($value) {
        return json_encode($value, JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT);
    };
    $htmlAttr = function ($value) {
        return htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
    };

    $xtpl->assign('AJAX_SCRIPT', ($xtpl->vars['AJAX_SCRIPT'] ?? '') . '
<script type="text/javascript">
function vps_action_label(cmd) {
	var labels = {
		start: ' . $jsString(_('Start')) . ',
		stop: ' . $jsString(_('Shutdown')) . ',
		restart: ' . $jsString(_('Restart')) . ',
		force_restart: ' . $jsString(_('Reset')) . ',
		force_stop: ' . $jsString(_('Poweroff')) . '
	};

	return labels[cmd] || cmd;
}
function vps_action_status(text) {
	$("#vps-action-status").text(text);
}
function vps_do(cmd) {
	var originalCmd = cmd;
	var label = vps_action_label(cmd);

	vps_action_status(label + "...");

	apiClient.after("authenticated", function() {
		var params = {};
		if (cmd === "force_restart" || cmd === "force_stop") {
			params.force = true;
			cmd = cmd === "force_restart" ? "restart" : "stop";
		}

		apiClient.vps[cmd](
			' . $vps->id . ',
			{
				params: params,
				onReply: function(c, reply) {
					if (reply.isOk()) {
						vps_action_status(label + " ' . _('planned') . '");
					} else {
						vps_action_status(label + " ' . _('failed') . '");
						alert(cmd + " failed: " + reply.apiResponse().message());
					}
				},
				onDone: function(c, reply) {
					if (reply.isOk()) {
						vps_action_status(label + " ' . _('done') . '");
					} else {
						vps_action_status(label + " ' . _('failed') . '");
						alert(originalCmd + " failed: " + reply.apiResponse().message());
					}
				}
			}
		);
	});
}
function vps_passwd(cmd) {
	apiClient.after("authenticated", function() {
		apiClient.vps.passwd(
			' . $vps->id . ',
			{
				params: {type: "simple"},
				onReply: function(c, reply) {
					if (reply.isOk()) {
						$("#root-password").text("configuring password...");
					} else {
						alert("Password change failed: " + reply.message());
					}
				},
				onDone: function(c, reply) {
					if (reply.isOk()) {
						$("#root-password").text(reply.response().password);
					} else {
						alert("Password change failed: " + reply.message());
					}
				},
			}
		);
	});
}
function vps_boot(cmd) {
	apiClient.after("authenticated", function() {
		var tpl = $("select[name=\"os_template\"]").val();
		var mnt = $("input[name=\"root_mountpoint\"]").val();

		apiClient.vps.boot(
			' . $vps->id . ',
			{
				params: {os_template: tpl, mount_root_dataset: mnt},
				onReply: function(c, reply) {
					if (reply.isOk()) {
						$("#boot-button").text("' . _('Booting...') . '")
					} else {
						alert("Boot failed: " + reply.apiResponse().message());
					}
				},
				onDone: function(c, reply) {
					if (reply.isOk()) {
						$("#boot-button").text("' . _('Boot') . '")
					} else {
						alert("Boot failed: " + reply.apiResponse().message());
					}
				},
			}
		);
	});
}
</script>
');
    $xtpl->sbar_add_trusted('<img src="template/icons/vps_start.png"  title="' . _("Start") . '" /> ' . _("Start"), "javascript:vps_do('start');");
    $xtpl->sbar_add_trusted('<img src="template/icons/vps_stop.png"  title="' . $htmlAttr(_("Ask the VPS to shut down the system gracefully.")) . '" /> ' . _("Shutdown"), "javascript:vps_do('stop');");
    $xtpl->sbar_add_trusted('<img src="template/icons/vps_restart.png"  title="' . _("Restart") . '" /> ' . _("Restart"), "javascript:vps_do('restart');");
    $xtpl->sbar_add_trusted('<img src="template/icons/vps_reset.png"  title="' . _("Reset") . '" /> ' . _("Reset"), "javascript:vps_do('force_restart');");
    $xtpl->sbar_add_trusted('<img src="template/icons/vps_poweroff.png"  title="' . $htmlAttr(_("Immediately power off the VPS without waiting for the system to shut down.")) . '" /> ' . _("Poweroff"), "javascript:vps_do('force_stop');");
    $xtpl->sbar_add_fragment('<p id="vps-action-status" role="status"></p>');

    $xtpl->sbar_add_fragment(
        '<h3>' . _('Set password') . '</h3>'
        . '<table>'
        . '<tr><td>' . _('User') . ': </td><td>root</td></tr>'
        . '<tr>'
        . '<td>' . _('Password') . ': </td>'
        . '<td><span id="root-password">' . _('will be generated') . '</span></td>'
        . '</tr><tr><td colspan="2"><strong>' . _('Change the password to something secure when finished!') . '</strong></td></tr>'
        . '<tr>'
        . '<td></td><td><button onclick="vps_passwd();">' . _('Generate password') . '</button></td>'
        . '</tr></table>'
    );

    $os_templates = list_templates($vps);

    $xtpl->sbar_add_fragment(
        '<h3>' . _('Rescue mode') . '</h3>'
        . '<table class="console-rescue">'
        . '<tr>'
        . '<td>' . _('Distribution') . ': </td>'
        . '<td>' . $xtpl->form_select_html('os_template', $os_templates, $vps->os_template_id) . '</td>'
        . '</tr><tr>'
        . '<td>' . _('Root dataset mountpoint') . ': </td>'
        . '<td><input type="text" name="root_mountpoint" value="/mnt/vps" size="12"></td>'
        . '</tr><tr>'
        . '<td></td><td><button id="boot-button" onclick="vps_boot();">' . _('Boot') . '</button></td>'
        . '</tr></table>'
    );

    $xtpl->sbar_out(_("Manage VPS"));
}

if (isLoggedIn()) {
    csrf_check();
    setup_console();

} else {
    $xtpl->perex(_("Access forbidden"), _("You have to log in to be able to access vpsAdmin's functions"));
}
