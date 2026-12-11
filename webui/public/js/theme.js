(function () {
    'use strict';

    // Keep this key in sync with the early reader in template.html.
    // Automatic mode has no stored value or root attribute: CSS follows the OS.
    var storageKey = 'vpsadmin.webui.theme';
    var controls = document.getElementById('theme-controls');

    if (!controls) return;

    var radios = controls.querySelectorAll('input[name="webui-theme"]');

    function applyTheme(theme) {
        if (theme === 'light' || theme === 'dark') {
            document.documentElement.setAttribute('data-theme', theme);
        } else {
            theme = 'auto';
            document.documentElement.removeAttribute('data-theme');
        }

        for (var i = 0; i < radios.length; i++) {
            radios[i].checked = radios[i].value === theme;
        }
        var loginTheme = document.getElementById('login-theme');
        if (loginTheme) loginTheme.value = theme;
    }

    // The early reader already applied the handoff, even if storage denied it.
    applyTheme(document.documentElement.getAttribute('data-theme'));

    controls.addEventListener('change', function (event) {
        var radio = event.target;
        if (radio.name !== 'webui-theme' || !radio.checked) return;
        if (radio.value !== 'auto' && radio.value !== 'light' && radio.value !== 'dark') return;

        // Switching still works for this page when browser storage is blocked.
        applyTheme(radio.value);
        try {
            if (radio.value === 'auto') {
                localStorage.removeItem(storageKey);
            } else {
                localStorage.setItem(storageKey, radio.value);
            }
        } catch (e) {}
    });

    window.addEventListener('storage', function (event) {
        if (event.key !== storageKey && event.key !== null) return;
        try {
            if (event.storageArea !== localStorage) return;
        } catch (e) {
            return;
        }
        applyTheme(event.newValue);
    });

    controls.hidden = false;
}());
