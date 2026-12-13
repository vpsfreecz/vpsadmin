{
  vpsadminRev,
  vpsadminosPath ? null,
}:
[
  (
    self: super:
    let
      ruby = super.ruby_3_4;
      lib = super.lib;
      rubyGemConfig = import ../../packages/ruby-source-gem-config.nix {
        inherit lib;
      };
      vpsadminVersion = lib.removeSuffix "\n" (builtins.readFile ../../VERSION);
      # Connector/C 3.3.5 can segfault on malformed result metadata (CONC-709).
      # Remove this source override once pinned nixpkgs has version 3.4.9 or newer.
      mariadbConnector =
        if lib.versionAtLeast super.mariadb-connector-c.version "3.4.9" then
          super.mariadb-connector-c
        else
          super.mariadb-connector-c.overrideAttrs (oldAttrs: {
            version = "3.4.9";
            src = super.fetchFromGitHub {
              owner = "mariadb-corporation";
              repo = "mariadb-connector-c";
              rev = "v3.4.9";
              hash = "sha256-dcAEIjlp7M3NWXSI5FzL78tSdP39P8BC/C4Huci95Dw=";
            };
            patches = [ ];
            postPatch = oldAttrs.postPatch + ''
              substituteInPlace mariadb_config/mariadb_config.c.in \
                --replace-fail 'printf(CFLAGS, installation_dir, installation_dir);' 'printf("%s", CFLAGS);' \
                --replace-fail 'printf(INCLUDE, installation_dir, installation_dir);' 'printf("%s", INCLUDE);' \
                --replace-fail 'printf(LIBS, installation_dir);' 'printf("%s", LIBS);' \
                --replace-fail 'printf(PLUGIN_DIR, installation_dir);' 'printf("%s", PLUGIN_DIR);'
            '';
          });
      vpsadminosVersion =
        if vpsadminosPath == null then
          null
        else
          "${lib.removeSuffix "\n" (builtins.readFile (vpsadminosPath + "/.version"))}.0";
      osSourceGems = {
        libosctl.version = vpsadminosVersion;
        osctl.version = vpsadminosVersion;
        osctl-exportfs.version = vpsadminosVersion;
      };
      nodeSourceGemConfig =
        let
          vpsadminosGemEnv =
            _attrs:
            lib.optionalAttrs (vpsadminosVersion != null) {
              VPSADMINOS_GEM_VERSION = vpsadminosVersion;
            };
        in
        rubyGemConfig.mkGemConfig {
          repoPath = ../../.;
          sharedFiles = [ ".ruby-version" ];
          gems = {
            libnodectld = {
              version = vpsadminVersion;
              extraConfig = vpsadminosGemEnv;
            };
            nodectl = {
              version = vpsadminVersion;
              extraConfig = vpsadminosGemEnv;
            };
            nodectld = {
              version = vpsadminVersion;
              extraFiles = [ "libnodectld/lib/nodectld/version.rb" ];
              extraConfig = vpsadminosGemEnv;
            };
          };
        }
        // lib.optionalAttrs (vpsadminosPath != null) (
          rubyGemConfig.mkGemConfig {
            repoPath = vpsadminosPath;
            sharedFiles = [ ".ruby-version" ];
            gems = osSourceGems;
          }
        );
      nodeMysql2GemConfig = {
        mysql2 = attrs: {
          dontBuild = false;
          buildInputs = [
            mariadbConnector
            super.zlib
            super.openssl
          ];
          # mysql2 does not clear Connector/C 3.4's default certificate
          # verification for ssl_mode: :disabled. Remove this patch when a
          # mysql2 release makes the MariaDB compatibility path do so.
          patches = (attrs.patches or [ ]) ++ [ ./mysql2-mariadb-ssl-mode.patch ];
        };
      };
      nodeGemConfig = rubyGemConfig.mergeGemConfig super.defaultGemConfig nodeMysql2GemConfig;
      nodeRubyGemConfig = rubyGemConfig.mergeGemConfig nodeGemConfig nodeSourceGemConfig;
      # Bundler copies Gemfile/lock paths into confFiles. Isolate the owning
      # package directory as well as the six source gems, retaining its wrapper.
      packageSource =
        root: selected: name:
        lib.cleanSourceWith {
          inherit name;
          src = toString root;
          filter =
            path: type:
            let
              relative = lib.removePrefix "${toString root}/" (toString path);
            in
            toString path == toString root
            || relative == selected
            || lib.hasPrefix "${selected}/" relative
            || (type == "directory" && lib.hasPrefix "${relative}/" selected);
        };
      # gemConfig selects the source gems. Bundler also needs their versions in
      # the frozen lock it reads at startup.
      nodeLockfile =
        name: directory:
        let
          original = directory + "/Gemfile.lock";
          gemset = import (directory + "/gemset.nix");
          osGemNames = builtins.attrNames osSourceGems;
          lockedVersion = gemset.libosctl.version;
          lines = lib.splitString "\n" (builtins.readFile original);
          gemNames = lib.concatStringsSep "|" osGemNames;
          adaptLine =
            line:
            let
              entry = builtins.match "(    (${gemNames}) \\(|(      |  )(${gemNames}) \\(= )([^)]*)(\\)!?)" line;
            in
            if entry == null then
              line
            else
              assert lib.assertMsg (
                builtins.elemAt entry 4 == lockedVersion
              ) "${name}: inconsistent OS gem constraint in Gemfile.lock: ${line}";
              "${builtins.elemAt entry 0}${vpsadminosVersion}${builtins.elemAt entry 5}";
        in
        if vpsadminosVersion == null then
          original
        else
          assert lib.assertMsg (lib.all (
            gem: gemset.${gem}.version == lockedVersion && builtins.elem "    ${gem} (${lockedVersion})" lines
          ) osGemNames) "${name}: OS gem entries in Gemfile.lock must match gemset.nix";
          if vpsadminosVersion == lockedVersion then
            original
          else
            builtins.toFile "${name}-Gemfile.lock" (lib.concatStringsSep "\n" (map adaptLine lines));
      localNodePackage =
        name:
        let
          directory =
            (packageSource ../../. "packages/${name}" "vpsadmin-${name}-package-source") + "/packages/${name}";
          lockfile = nodeLockfile name directory;
        in
        super.callPackage directory (
          {
            ruby = self.ruby_vpsadminos;
            gemConfig = nodeRubyGemConfig;
          }
          // lib.optionalAttrs (lockfile != directory + "/Gemfile.lock") {
            bundlerApp = args: super.bundlerApp (args // { inherit lockfile; });
          }
        );
      exportfsPackageSource =
        packageSource vpsadminosPath "os/packages/osctl-exportfs"
          "vpsadmin-nodectld-exportfs-package-source";
      notificationTemplateTools = super.callPackage ../../packages/notification-templates { };
    in
    {
      vpsadmin-database = super.callPackage ../../packages/api/database.nix { inherit ruby; };
      vpsadmin-api = super.callPackage ../../packages/api/api.nix { inherit ruby; };
      vpsadmin-console-router = super.callPackage ../../packages/console-router { inherit ruby; };
      vpsadmin-download-mounter = super.callPackage ../../packages/download-mounter { inherit ruby; };
      vpsadmin-client = super.callPackage ../../packages/client { inherit ruby; };
      vpsadmin-source = super.callPackage ../../packages/source {
        vpsadminPath = ../../.;
        inherit vpsadminRev;
      };
      vpsadmin-notification-template-check = notificationTemplateTools.checker;
      vpsadmin-notification-template-tools = notificationTemplateTools;
      vpsadmin-supervisor = super.callPackage ../../packages/api/supervisor.nix { inherit ruby; };
      vpsadmin-webui = super.callPackage ../../packages/webui { };
      libnodectld = localNodePackage "libnodectld";
      nodectld = localNodePackage "nodectld";
      nodectl = localNodePackage "nodectl";
    }
    // lib.optionalAttrs (vpsadminosPath != null) {
      vpsadmin-nodectld-exportfs =
        self.callPackage (exportfsPackageSource + "/os/packages/osctl-exportfs")
          {
            ruby = self.ruby_vpsadminos;
            gemConfig = nodeRubyGemConfig;
          };
    }
  )
]
