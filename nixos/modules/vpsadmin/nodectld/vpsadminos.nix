{
  config,
  lib,
  pkgs,
  vpsadminos ? null,
  vpsadminRev,
  ...
}:
with lib;
let
  cfg = config.vpsadmin.nodectld;
  vpsadminosPath =
    if vpsadminos == null then
      null
    else if builtins.isAttrs vpsadminos && vpsadminos ? outPath then
      vpsadminos.outPath
    else
      vpsadminos;
  nodeExportfs =
    assert lib.assertMsg (vpsadminosPath != null && pkgs ? vpsadmin-nodectld-exportfs)
      "vpsadmin.nodectld requires the vpsAdminOS source input to build its wrapped osctl-exportfs application";
    pkgs.vpsadmin-nodectld-exportfs;
  rubyCrashReportTemplate = config.system.vpsadminos.rubyCrashReportTemplate;
in
{
  imports = [
    ./options.nix
  ];

  config = mkIf cfg.enable {
    nixpkgs.overlays = import ../../../overlays { inherit vpsadminRev vpsadminosPath; };

    boot.postBootCommands = ''
      mkdir -m 0700 /run/nodectl
      ln -sfn /run/current-system/sw/bin/nodectl /run/nodectl/nodectl
    '';

    runit.services.nodectld = {
      restartTriggers = [ config.environment.etc."vpsadmin/nodectld.yml".source ];
      path = [
        # Prefer the wrapped osctl-exportfs package. The Ruby dependency also
        # exposes an unwrapped executable without nfs-utils in PATH.
        nodeExportfs
        pkgs.nfs-utils
      ];
      run = ''
        ulimit -c unlimited
        export HOME=${config.users.extraUsers.root.home}
        export LANG=en_US.UTF-8
        export LOCALE_ARCHIVE=/run/current-system/sw/lib/locale/locale-archive
        export VPSADMIN_REVISION=${escapeShellArg (toString vpsadminRev)}
        ${optionalString (!isNull rubyCrashReportTemplate) ''
          export RUBY_CRASH_REPORT=${escapeShellArg rubyCrashReportTemplate}
        ''}
        exec 2>&1
        exec ${pkgs.nodectld}/bin/nodectld --log syslog --log-facility local3
      '';
      killMode = "process";
    };

    runit.halt.reasonTemplates."10-vpsadmin-outages".source = pkgs.writeScript "vpsadmin-outages.sh" ''
      #!${pkgs.bash}/bin/bash

      if [ $# != 0 ] ; then
        echo "Usage: $0"
        exit 1
      fi

      cat >> "$HALT_REASON_FILE" <<EOF
      #
      ### vpsAdmin Outage Reports for $(hostname)
      #
      EOF

      nodectl halt-reason >> "$HALT_REASON_FILE"
    '';

    environment.systemPackages = with pkgs; [
      mbuffer
      nfs-utils
      nodectl
      openssh
    ];
  };
}
