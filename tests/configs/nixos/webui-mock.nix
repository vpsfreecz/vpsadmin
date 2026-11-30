{
  config,
  lib,
  pkgs,
  webuiPreparedSuite,
  ...
}:
let
  fixtureTree = webuiPreparedSuite;
  fixturePort = 18990;
  consoleAssets = pkgs.runCommand "webui-mock-console-assets" { } ''
    ${pkgs.ruby_3_4}/bin/ruby ${../../playwright/webui/render_console.rb} ${../../../console_router} "$out"
  '';
  fixtureProxy = {
    locations."/__fixture/".return = "404";
    locations."/" = {
      proxyPass = "http://127.0.0.1:${toString fixturePort}";
      extraConfig = ''
        proxy_set_header Host $host;
      '';
    };
  };
in
{
  imports = [ ../../../nixos/modules/nixos-modules.nix ];

  networking.hosts."127.0.0.1" = [
    "webui.vpsadmin.test"
    "api.vpsadmin.test"
    "auth.vpsadmin.test"
    "console.vpsadmin.test"
  ];
  time.timeZone = "UTC";
  virtualisation.memorySize = 2048;
  virtualisation.cores = 4;
  services.nginx.enable = true;
  services.nginx.virtualHosts = {
    "api.vpsadmin.test" = fixtureProxy;
    "auth.vpsadmin.test" = fixtureProxy;
    "console.vpsadmin.test" = fixtureProxy;
  };
  vpsadmin.webui = {
    enable = true;
    domain = "webui.vpsadmin.test";
    api.internalUrl = "http://api.vpsadmin.test";
    api.externalUrl = "http://api.vpsadmin.test";
    api.oauth2TrustedOrigins = [ "http://auth.vpsadmin.test" ];
    productionEnvironmentId = 1;
    usernsPublic = true;
    exportPublic = true;
    nasPublic = true;
    errorReporting = "E_ALL";
    extraConfig = ''
      define ('OAUTH2_CLIENT_ID', 'vpsadmin-webui-test');
      define ('OAUTH2_CLIENT_SECRET', 'synthetic-fixture-client');
    '';
  };

  # This service is deliberately separate from vpsadmin-services.nix. There is
  # no API, database, Redis, RabbitMQ, supervisor or container node in this VM.
  systemd.services.vpsadmin-webui-fixture = {
    description = "Strict scenario HTTP fixtures for the packaged PHP WebUI";
    wantedBy = [ "multi-user.target" ];
    serviceConfig = {
      Type = "simple";
      RuntimeDirectory = "vpsadmin-webui-fixture";
      RuntimeDirectoryMode = "0700";
      ExecStartPre = pkgs.writeShellScript "webui-fixture-control-token" ''
        umask 077
        ${pkgs.coreutils}/bin/head -c 32 /dev/urandom | ${pkgs.coreutils}/bin/od -An -tx1 | ${pkgs.coreutils}/bin/tr -d ' \n' > /run/vpsadmin-webui-fixture/token
      '';
      ExecStart = "${pkgs.nodejs}/bin/node ${fixtureTree}/lib/mock-server.cjs";
    };
    environment = {
      VPSADMIN_FIXTURE_PORT = toString fixturePort;
      VPSADMIN_FIXTURE_TOKEN_FILE = "/run/vpsadmin-webui-fixture/token";
      VPSADMIN_CONSOLE_FIXTURE_DIR = "${consoleAssets}";
    };
  };

  system.stateVersion = lib.trivial.release;
}
