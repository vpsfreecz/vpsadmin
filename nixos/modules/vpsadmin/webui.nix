{
  config,
  options,
  pkgs,
  lib,
  ...
}:
with lib;
let
  vpsadminCfg = config.vpsadmin;
  cfg = config.vpsadmin.webui;
  app = "vpsadmin-webui";
  structuredPhpOptions = options.services.phpfpm.phpOptions.type.check { };
  phpPackage = config.services.phpfpm.pools.${app}.phpPackage;
  phpScanDir = dirOf (phpPackage.phpIni or "${phpPackage}/lib/php.ini");
  phpExtensions = phpPackage.extensions or pkgs.phpExtensions;
  webuiPhpScanDir = pkgs.runCommandLocal "vpsadmin-webui-php-ini" { } ''
    # Keep the selected package's scan settings and load only missing extensions.
    export PHP_INI_SCAN_DIR=${escapeShellArg phpScanDir}
    ${phpPackage}/bin/php-fpm -c ${phpPackage}/etc/php.ini -m > modules
    mkdir -p "$out"
    {
      if ! grep -Fxq session modules; then
        printf '%s\n' 'extension=${phpExtensions.session}/lib/php/extensions/session.so'
      fi
      if ! grep -Fxq redis modules; then
        printf '%s\n' 'extension=${phpExtensions.redis}/lib/php/extensions/redis.so'
      fi
    } > "$out/vpsadmin-webui.ini"
  '';
  boolToPhp = v: if v then "true" else "false";
  softwareRevisionLinksPhp = concatStringsSep "\n" (
    mapAttrsToList (
      component: url: "${builtins.toJSON component} => ${builtins.toJSON url},"
    ) cfg.softwareRevisionLinks
  );
  rootDir = if isNull cfg.sourceCodeDir then cfg.package else cfg.sourceCodeDir;
  phpEntrypointConfig = ''
    fastcgi_split_path_info ^(.+\.php)(/.+)$;
    fastcgi_pass unix:${config.services.phpfpm.pools.${app}.socket};
    include ${pkgs.nginx}/conf/fastcgi_params;
    include ${pkgs.nginx}/conf/fastcgi.conf;

    fastcgi_index index.php;
    fastcgi_connect_timeout 60;
    fastcgi_send_timeout 180;
    fastcgi_read_timeout 180;
    fastcgi_buffer_size 128k;
    fastcgi_buffers 4 256k;
    fastcgi_busy_buffers_size 256k;
    fastcgi_temp_file_write_size 256k;
  '';
in
{
  options = {
    vpsadmin.webui = {
      enable = mkEnableOption "Enable vpsAdmin web interface";

      domain = mkOption {
        type = types.str;
      };

      package = mkOption {
        default = pkgs.vpsadmin-webui pkgs;
        description = ''
          Which vpsAdmin webui package to use. The package path is the
          application root and must contain the public/ document root.
        '';
      };

      sourceCodeDir = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = ''
          Instead of the packaged app, run the webui from the application root
          mounted at a configured path. The directory must contain public/.
        '';
      };

      stateDirectory = mkOption {
        type = types.str;
        default = "${vpsadminCfg.stateDirectory}/webui";
        description = "The state directory";
      };

      timeZone = mkOption {
        type = types.str;
        description = ''
          Time zone, defaults to the system time zone

          See https://www.php.net/manual/en/timezones.php
        '';
      };

      supportedLocales = mkOption {
        type = types.listOf types.str;
        default = [
          "en_US.UTF-8/UTF-8"
          "cs_CZ.UTF-8/UTF-8"
        ];
        description = ''
          System locales required by PHP gettext for enabled WebUI
          translations.
        '';
      };

      errorReporting = mkOption {
        type = types.str;
        default = "E_ALL & ~E_NOTICE & ~E_STRICT & ~E_DEPRECATED";
        description = ''
          See https://www.php.net/manual/en/errorfunc.configuration.php#ini.error-reporting
        '';
      };

      api.externalUrl = mkOption {
        type = types.str;
        description = ''
          URL to the API server that must be accessible from the outside, as it
          is passed to the client.
        '';
      };

      api.internalUrl = mkOption {
        type = types.str;
        description = ''
          URL to the API server which is used internally,
          i.e. from the server-side.
        '';
      };

      api.oauth2TrustedOrigins = mkOption {
        type = types.listOf types.str;
        default = [ ];
        description = ''
          OAuth2 endpoint origins that the web UI clients may trust in
          addition to the configured API origin.
        '';
      };

      productionEnvironmentId = mkOption {
        type = types.int;
        description = ''
          ID of the production environment
        '';
      };

      usernsPublic = mkOption {
        type = types.bool;
        default = true;
      };

      exportPublic = mkOption {
        type = types.bool;
        default = true;
      };

      nasPublic = mkOption {
        type = types.bool;
        default = true;
      };

      softwareRevisionLinks = mkOption {
        type = types.attrsOf types.str;
        default = { };
        description = ''
          Commit URL prefixes keyed by Node software component. Components not
          present in this mapping are rendered without a revision link.
        '';
      };

      extraConfig = mkOption {
        type = types.lines;
        default = "";
        description = ''
          Lines appended to /etc/vpsadmin/config.php

          Note that in order to run multiple instances of the web UI, you need
          to configure access to redis for session handling. Since connecting
          to redis requires a password, it cannot be done from Nix configuration.
          Instead, use this option to require a hidden file which configures
          access to redis, e.g.

          <literal>
          require "/secret/vpsadmin-webui.config.php";
          </literal>

          and the file would contain the following:

          <literal>
          <?php
          ini_set("session.save_handler", "redis");
          ini_set("session.save_path", "tcp://1.2.3.4:6379?auth=your-password");
          </literal>

          On NixOS 26.11, add PHP-FPM pool settings as attributes, for example
          `services.phpfpm.pools.vpsadmin-webui.phpOptions."session.save_path" = "/var/lib/webui-sessions";`.
          With the Nixpkgs PHP wrapper, remove a custom `PHP_INI_SCAN_DIR` on
          `phpfpm-vpsadmin-webui` to use the module defaults. If you keep the
          override, retain the package's INI scan directories and load session
          before Redis.
        '';
      };

      allowedIPv4Ranges = mkOption {
        type = types.listOf types.str;
        default = [ ];
        description = ''
          List of IPv4 ranges to be allowed access to the server within the firewall
        '';
      };

      allowedIPv6Ranges = mkOption {
        type = types.listOf types.str;
        default = [ ];
        description = ''
          List of IPv6 ranges to be allowed access to the server within the firewall
        '';
      };
    };
  };

  config = mkIf cfg.enable {
    vpsadmin = {
      enableOverlay = true;
      enableStateDirectory = true;
      webui = {
        timeZone = mkDefault config.time.timeZone;
        softwareRevisionLinks = {
          nixpkgs = mkDefault "https://github.com/NixOS/nixpkgs/commit/";
          vpsadmin = mkDefault "https://github.com/vpsfreecz/vpsadmin/commit/";
          vpsadminos = mkDefault "https://github.com/vpsfreecz/vpsadminos/commit/";
        };
      };
    };

    systemd.tmpfiles.rules = [
      "d '${cfg.stateDirectory}' 0750 ${app} ${app} - -"
    ];

    i18n.supportedLocales = mkAfter cfg.supportedLocales;

    services.phpfpm.pools.${app} = {
      user = app;
      settings = {
        "listen.owner" = config.services.nginx.user;
        "pm" = "dynamic";
        "pm.max_children" = 32;
        "pm.max_requests" = 500;
        "pm.start_servers" = 2;
        "pm.min_spare_servers" = 2;
        "pm.max_spare_servers" = 5;
        "php_admin_value[error_log]" = mkDefault "syslog";
        "php_admin_flag[log_errors]" = true;
        "catch_workers_output" = true;
      };
      phpEnv = {
        PATH = lib.makeBinPath (
          with pkgs;
          [
            git
            php
          ]
        );
        LOCALE_ARCHIVE = "${config.i18n.glibcLocales}/lib/locale/locale-archive";
      };
      # On newer NixOS, migrate additional pool phpOptions fragments to
      # attribute sets as well. The same pool cannot merge lines and attributes.
      phpOptions =
        if structuredPhpOptions then
          {
            "error_reporting" = mkDefault cfg.errorReporting;
            "date.timezone" = mkDefault cfg.timeZone;
          }
        else
          # The PHP-FPM module on older NixOS releases only accepts lines.
          ''
            error_reporting = ${cfg.errorReporting}
            date.timezone = ${cfg.timeZone}
            extension=${pkgs.phpExtensions.session}/lib/php/extensions/session.so
            extension=${pkgs.phpExtensions.redis}/lib/php/extensions/redis.so
          '';
    };

    # Redis must load after session. Append the WebUI scan directory to the
    # selected package's scan directory without rebuilding the package.
    systemd.services."phpfpm-${app}".environment.PHP_INI_SCAN_DIR = mkIf structuredPhpOptions (
      mkDefault "${phpScanDir}:${webuiPhpScanDir}"
    );

    networking.firewall.extraCommands = concatStringsSep "\n" (
      (map (ip: ''
        iptables -A nixos-fw -p tcp -m tcp -s ${ip} --dport 80 -j nixos-fw-accept
      '') cfg.allowedIPv4Ranges)
      ++ (map (ip: ''
        ip6tables -A nixos-fw -p tcp -m tcp -s ${ip} --dport 80 -j nixos-fw-accept
      '') cfg.allowedIPv6Ranges)
    );

    services.nginx = {
      enable = true;

      virtualHosts.${cfg.domain} = {
        root = "${rootDir}/public";

        locations."= /index.php".extraConfig = phpEntrypointConfig;
        locations."= /config.js.php".extraConfig = phpEntrypointConfig;
        locations."= /keepalive.php".extraConfig = phpEntrypointConfig;
        locations."= /session-time-zone.php".extraConfig = phpEntrypointConfig;

        locations."~ \\.php$".extraConfig = ''
          return 404;
        '';

        # Deny access to hidden files
        locations."~ /\\.".extraConfig = ''
          deny all;
          access_log off;
          log_not_found off;
        '';

        extraConfig = ''
          access_log /var/log/nginx/vpsadmin-webui.log vpsadmin;
          error_log /dev/null crit;
          fastcgi_hide_header Referrer-Policy;
          add_header Referrer-Policy strict-origin always;

          autoindex off;
          index index.php;

          client_max_body_size 15m;
          client_body_buffer_size 128k;
        '';
      };
    };

    users.users.${app} = {
      isSystemUser = true;
      home = cfg.stateDirectory;
      group = app;
    };
    users.groups.${app} = { };

    environment.etc."vpsadmin/config.php".text = ''
      <?php
      define ('EXT_API_URL', '${cfg.api.externalUrl}');
      define ('INT_API_URL', '${cfg.api.internalUrl}');
      define ('API_OAUTH2_TRUSTED_ORIGINS', ${builtins.toJSON cfg.api.oauth2TrustedOrigins});
      define ('ENV_VPS_PRODUCTION_ID', ${toString cfg.productionEnvironmentId});

      define ('PRIV_POORUSER', 1);
      define ('PRIV_USER', 2);
      define ('PRIV_POWERUSER', 3);
      define ('PRIV_ADMIN', 21);
      define ('PRIV_SUPERADMIN', 90);
      define ('PRIV_GOD', 99);

      define ('USERNS_PUBLIC', ${boolToPhp cfg.usernsPublic});
      define ('EXPORT_PUBLIC', ${boolToPhp cfg.exportPublic});
      define ('NAS_PUBLIC', ${boolToPhp cfg.nasPublic});
      define ('SOFTWARE_REVISION_LINKS', [
        ${softwareRevisionLinksPhp}
      ]);

      define ('WEBUI_ROOT', '${rootDir}/');

      ${cfg.extraConfig}
    '';
  };
}
