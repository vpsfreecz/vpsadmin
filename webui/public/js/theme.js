(function () {
    'use strict';

    var storageKey = 'vpsadmin.webui.theme';
    var root = document.documentElement;
    var state = document.currentScript.dataset;
    var accountTheme = preference(state.accountTheme);
    var fallback = accountTheme || preference(state.loginTheme) || 'auto';
    var signedIn = state.signedIn === '1';
    var override = null;

    function preference(value) {
        return value === 'auto' || value === 'light' || value === 'dark' ? value : null;
    }

    function storeOverride(value) {
        if (override !== value) {
            override = value;
            try {
                if (value === null) localStorage.removeItem(storageKey);
                else localStorage.setItem(storageKey, value);
            } catch (e) {}
        }
    }

    function applyTheme() {
        var theme = override || fallback;
        if (theme === 'auto') root.removeAttribute('data-theme');
        else root.setAttribute('data-theme', theme);
        return theme;
    }

    // Resolve the initial source before CSS. A changed OAuth return is the
    // only handoff that can set a browser override.
    try {
        override = preference(localStorage.getItem(storageKey));
    } catch (e) {}
    var loginOverride = preference(state.loginOverride);
    if (loginOverride !== null) storeOverride(loginOverride);
    applyTheme();

    document.addEventListener('DOMContentLoaded', function () {
        var controls = document.getElementById('theme-controls');
        if (!controls) return;

        var radios = controls.querySelectorAll('input[name="webui-theme"]');
        var accountRadio = document.getElementById('webui-theme-account');
        var loginTheme = document.getElementById('login-theme');
        var overrideNotice = document.getElementById('account-theme-override');

        function render() {
            var theme = applyTheme();
            var choice = override || (accountRadio ? 'account' : theme);
            for (var i = 0; i < radios.length; i++) {
                radios[i].checked = radios[i].value === choice;
            }
            if (loginTheme) loginTheme.value = theme;
            if (overrideNotice) overrideNotice.hidden = override === null;
        }

        function choose(value) {
            fallback = accountTheme || 'auto';
            storeOverride(value);
            render();
        }

        function selectRadio(event) {
            var radio = event.target;
            if (radio.name !== 'webui-theme' || !radio.checked) return;
            if (radio.value === 'account' || (!signedIn && radio.value === 'auto')) {
                choose(null);
            } else {
                choose(preference(radio.value));
            }
        }

        controls.addEventListener('change', selectRadio);
        // A click can deliberately select a choice that is already checked.
        controls.addEventListener('click', selectRadio);
        if (overrideNotice) {
            overrideNotice.querySelector('button').addEventListener('click', function () {
                choose(null);
                (document.getElementById('account-theme-choice') || accountRadio).focus();
            });
        }
        window.addEventListener('storage', function (event) {
            if (event.key !== storageKey && event.key !== null) return;
            try {
                if (event.storageArea !== localStorage) return;
            } catch (e) {
                return;
            }
            fallback = accountTheme || 'auto';
            override = preference(event.newValue);
            render();
        });

        render();
        controls.hidden = false;
    });
}());
