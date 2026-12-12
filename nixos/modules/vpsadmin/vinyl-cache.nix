{
  config,
  lib,
  ...
}:
let
  inherit (lib)
    concatStringsSep
    escapeShellArgs
    filterAttrs
    hasPrefix
    mapAttrsToList
    mkEnableOption
    mkIf
    mkOption
    optionalString
    types
    ;

  cfg = config.vpsadmin.vinyl-cache;
  unixSocket = hasPrefix "/" cfg.bind.address || hasPrefix "@" cfg.bind.address;
  unixListen = cfg.bind.address + optionalString (cfg.bind.mode != null) ",mode=${cfg.bind.mode}";

  appOpts =
    { config, ... }:
    {
      options = {
        enable = mkOption {
          type = types.bool;
          default = true;
          description = ''
            Enable this virtual host
          '';
        };

        domain = mkOption {
          type = types.str;
          description = ''
            Virtual host name
          '';
        };

        backend = {
          host = mkOption {
            type = types.nullOr types.str;
            default = null;
            description = ''
              Hostname or IP address
            '';
          };

          port = mkOption {
            type = types.nullOr types.int;
            default = null;
            description = ''
              Port number
            '';
          };

          path = mkOption {
            type = types.nullOr types.str;
            default = null;
            description = ''
              Path to UNIX socket
            '';
          };
        };
      };
    };

  enabledVhosts = vhosts: filterAttrs (name: vhost: vhost.enable) vhosts;

  appBackendDefs =
    app: vhosts:
    concatStringsSep "\n" (
      mapAttrsToList (name: vhost: ''
        backend ${app}_${name} {
          ${optionalString (!isNull vhost.backend.host) ".host = \"${vhost.backend.host}\";"}
          ${optionalString (!isNull vhost.backend.port) ".port = \"${toString vhost.backend.port}\";"}
          ${optionalString (!isNull vhost.backend.path) ".path = \"${vhost.backend.path}\";"}
        }
      '') (enabledVhosts vhosts)
    );

  apiVclRecv =
    vhosts:
    concatStringsSep "\n" (
      mapAttrsToList (name: vhost: ''
        if (req.http.host == "${vhost.domain}") {
          set req.backend_hint = api_${name};

          if (req.url !~ "^/metrics\?") {
            return(pass);
          }
        }
      '') (enabledVhosts vhosts)
    );

  apiVclBackendResponse =
    vhosts:
    concatStringsSep "\n" (
      mapAttrsToList (name: vhost: ''
        if (bereq.http.host == "${vhost.domain}") {
          if (bereq.url ~ "^/metrics\?") {
            set beresp.ttl = 60s;
          }
        }
      '') (enabledVhosts vhosts)
    );

  vcl = ''
    vcl 4.1;

    ${appBackendDefs "api" cfg.api}

    sub vcl_recv {
      ${apiVclRecv cfg.api}
    }

    sub vcl_backend_response {
      ${apiVclBackendResponse cfg.api}
    }
  '';
in
{
  # Keep priorities at the declared options so a partial group override affects only its values.
  imports =
    map
      (
        path:
        lib.mkRenamedOptionModule
          (
            [
              "vpsadmin"
              "varnish"
            ]
            ++ path
          )
          (
            [
              "vpsadmin"
              "vinyl-cache"
            ]
            ++ path
          )
      )
      [
        [ "enable" ]
        [
          "bind"
          "address"
        ]
        [
          "bind"
          "port"
        ]
        [
          "bind"
          "mode"
        ]
        [ "api" ]
      ];

  options = {
    vpsadmin.vinyl-cache = {
      enable = mkEnableOption "Vinyl Cache for vpsAdmin";

      bind = {
        address = mkOption {
          type = types.str;
          default = "0.0.0.0";
          description = "
            Address, hostname or UNIX socket to listen on. Passed to Vinyl Cache
            command-line option `-a`. See also {option}`services.vinyl-cache.listen.address`.
          ";
        };

        port = mkOption {
          type = types.nullOr types.int;
          default = null;
          description = ''
            Port to listen on. Must be null for UNIX sockets. See also
            {option}`services.vinyl-cache.listen.port`.
          '';
        };

        mode = mkOption {
          type = types.nullOr types.str;
          default = null;
          description = ''
            Permission of a filesystem socket. Must be null for abstract UNIX
            sockets. See also {option}`services.vinyl-cache.listen.mode`.
          '';
        };
      };

      api = mkOption {
        type = types.attrsOf (types.submodule appOpts);
        default = { };
        description = ''
          Virtual hosts for vpsAdmin API
        '';
      };
    };
  };

  config = mkIf cfg.enable {
    assertions = [
      {
        assertion = unixSocket -> cfg.bind.port == null;
        message = "vpsadmin.vinyl-cache.bind.port must be null for UNIX sockets";
      }
      {
        assertion = hasPrefix "@" cfg.bind.address -> cfg.bind.mode == null;
        message = "vpsadmin.vinyl-cache.bind.mode must be null for abstract UNIX sockets";
      }
    ];

    services.vinyl-cache = {
      enable = true;
      # NixOS 26.11's listen type requires a UNIX port that its assertions reject.
      # Use the daemon's supported -a interface for UNIX sockets; retain TCP checks.
      listen = if unixSocket then [ ] else [ { inherit (cfg.bind) address port mode; } ];
      extraCommandLine = optionalString unixSocket (escapeShellArgs [
        "-a"
        unixListen
      ]);
      config = vcl;
    };
  };
}
