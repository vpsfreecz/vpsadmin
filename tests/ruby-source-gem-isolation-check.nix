{
  pkgs,
  nixpkgs,
  vpsadminos,
  source,
  system,
  # Full-source variants are prepared before evaluation, never through IFD.
  variantSources ? { },
}:
let
  inherit (pkgs) lib;
  helper = import ../packages/ruby-source-gem-config.nix { inherit lib; };
  packageNames = [
    "libnodectld"
    "nodectl"
    "nodectld"
  ];
  osGemNames = [
    "libosctl"
    "osctl"
    "osctl-exportfs"
  ];
  osSource = vpsadminos.outPath;
  osGemVersion = "${lib.removeSuffix "\n" (builtins.readFile (osSource + "/.version"))}.0";
  revision = "ruby-source-isolation-fixture";
  unrelatedOsSource = lib.cleanSourceWith {
    name = "nodectld-unrelated-os-source";
    src = toString osSource;
    filter = path: _: toString path != "${toString osSource}/os/configs/iso.nix";
  };
  unrelatedAdminSource = lib.cleanSourceWith {
    name = "nodectld-unrelated-admin-source";
    src = toString source;
    filter = path: _: toString path != "${toString source}/webui/composer.json";
  };
  common = {
    _module.args = {
      vpsadminRev = revision;
      vpsadminRevisionDirty = false;
    };
    system.stateVersion = "26.05";
    vpsadmin.rabbitmq.hosts = [ "127.0.0.1" ];
    vpsadmin.nodectld.enable = true;
  };
  makeSystem =
    root: osRoot: kind: extra:
    let
      modules = [
        (root + "/nixos/modules/${kind}-modules.nix")
        common
        { _module.args.vpsadminos = osRoot; }
      ]
      ++ extra;
    in
    if kind == "nixos" then
      import (nixpkgs.outPath + "/nixos/lib/eval-config.nix") {
        inherit system modules;
      }
    else
      import (osRoot + "/os") {
        inherit system modules;
        configuration = null;
        importedPkgs = pkgs;
        inherit (vpsadminos.inputs) ruby-lxc netlinkrb;
      };
  identity = package: {
    drv = builtins.unsafeDiscardStringContext package.drvPath;
    out = builtins.unsafeDiscardStringContext package.outPath;
  };
  describe =
    root: osRoot: extra:
    let
      nixos = makeSystem root osRoot "nixos" extra;
      os = makeSystem root osRoot "vpsadminos" extra;
      packages = lib.genAttrs packageNames (name: identity os.pkgs.${name});
      triggers = service: map toString (lib.flatten service.restartTriggers);
      run = os.config.environment.etc."runit/services/nodectld/run".source;
    in
    assert builtins.elem (toString os.pkgs.vpsadmin-nodectld-exportfs) (
      map toString os.config.runit.services.nodectld.path
    );
    {
      inherit packages;
      runitPath = map toString os.config.runit.services.nodectld.path;
      exportfs = identity os.pkgs.vpsadmin-nodectld-exportfs;
      bundles = lib.genAttrs packageNames (name: identity os.pkgs.${name}.basicEnv);
      confFiles = lib.genAttrs packageNames (name: identity os.pkgs.${name}.basicEnv.confFiles);
      nixosBundles = lib.genAttrs packageNames (name: identity nixos.pkgs.${name}.basicEnv);
      nixosConfFiles = lib.genAttrs packageNames (name: identity nixos.pkgs.${name}.basicEnv.confFiles);
      gemSources = lib.genAttrs (packageNames ++ osGemNames) (
        name:
        toString (if name == "nodectl" then os.pkgs.nodectl else os.pkgs.nodectld).basicEnv.gems.${name}.src
      );
      nixosPackages = lib.genAttrs packageNames (name: identity nixos.pkgs.${name});
      nodectl = "${os.pkgs.nodectl}/bin/nodectl";
      nodectld = "${os.pkgs.nodectld}/bin/nodectld";
      nixos = {
        execStart = nixos.config.systemd.services.vpsadmin-nodectld.serviceConfig.ExecStart;
        restartTriggers = triggers nixos.config.systemd.services.vpsadmin-nodectld;
        configuration = toString nixos.config.environment.etc."vpsadmin/nodectld.yml".source;
      };
      services.nodectld = {
        inherit run;
        identity = identity run;
        config = {
          inherit (os.config.runit.services.nodectld) onChange reloadMethod;
          restartTriggers = triggers os.config.runit.services.nodectld;
        };
      };
      configuration = toString os.config.environment.etc."vpsadmin/nodectld.yml".source;
    };
  baseline = describe source osSource [ ];
  negative =
    candidate:
    let
      changed = lib.filter (name: candidate.${name} != baseline.${name}) (builtins.attrNames baseline);
      differences = lib.genAttrs changed (name: {
        before = baseline.${name};
        after = candidate.${name};
      });
    in
    assert lib.assertMsg (
      candidate == baseline
    ) "unrelated input changed node package or service identity: ${builtins.toJSON differences}";
    candidate // { restart = [ ]; };
  configured = describe source osSource [ { vpsadmin.nodectld.settings.log.level = "debug"; } ];
  comparisons = {
    unrelated-admin-source = negative (describe (toString unrelatedAdminSource) osSource [ ]);
    unrelated-os-source = negative (describe source (toString unrelatedOsSource) [ ]);
    unrelated-configuration = negative (
      describe source osSource [ { environment.etc.ruby-isolation-unrelated.text = "unrelated\n"; } ]
    );
    nodectld-settings =
      assert configured.packages == baseline.packages;
      assert configured.bundles == baseline.bundles;
      assert configured.nodectl == baseline.nodectl;
      assert configured.nodectld == baseline.nodectld;
      assert configured.nixos.execStart == baseline.nixos.execStart;
      assert configured.nixos.restartTriggers != baseline.nixos.restartTriggers;
      assert
        configured.services.nodectld.config.restartTriggers
        != baseline.services.nodectld.config.restartTriggers;
      configured // { restart = [ "nodectld" ]; };
  }
  // lib.mapAttrs (
    label: variant:
    let
      candidate = describe variant.source (variant.vpsadminos or osSource) [ ];
      expect =
        field: actual: wanted:
        lib.assertMsg (
          actual == wanted
        ) "${label}: ${field}: observed ${builtins.toJSON actual}, expected ${builtins.toJSON wanted}";
      changed =
        field: part:
        lib.filter (
          name: baseline.${field}.${name}.${part} != candidate.${field}.${name}.${part}
        ) packageNames;
      identityChecks =
        lib.concatMap
          (
            field:
            map
              (
                part:
                expect "${field}.${part}" (changed field part) (
                  lib.sort builtins.lessThan (
                    if
                      builtins.elem field [
                        "confFiles"
                        "nixosConfFiles"
                      ]
                    then
                      variant.confChanges
                    else
                      variant.affected
                  )
                )
              )
              [
                "drv"
                "out"
              ]
          )
          [
            "packages"
            "bundles"
            "confFiles"
            "nixosPackages"
            "nixosBundles"
            "nixosConfFiles"
          ];
      checks = identityChecks ++ [
        (expect "partition" (lib.sort builtins.lessThan (variant.affected ++ variant.unaffected)) (
          lib.sort builtins.lessThan packageNames
        ))
        (expect "unique partition" (lib.length (lib.unique (variant.affected ++ variant.unaffected))) 3)
        (expect "gem source roots" (lib.filter
          (name: baseline.gemSources.${name} != candidate.gemSources.${name})
          (lib.sort builtins.lessThan (packageNames ++ osGemNames))
        ) (lib.sort builtins.lessThan variant.sourceChanges))
        (expect "nodectl command" (candidate.nodectl != baseline.nodectl) (
          builtins.elem "nodectl" variant.affected
        ))
        (expect "nodectld command" (candidate.nodectld != baseline.nodectld) (
          builtins.elem "nodectld" variant.affected
        ))
        (expect "NixOS ExecStart" (candidate.nixos.execStart != baseline.nixos.execStart) (
          builtins.elem "nodectld" variant.affected
        ))
        (expect "OS run" (candidate.services.nodectld.run != baseline.services.nodectld.run) (
          builtins.elem "nodectld" variant.restart
        ))
        (expect "OS settings trigger" candidate.services.nodectld.config.restartTriggers
          baseline.services.nodectld.config.restartTriggers
        )
        (expect "NixOS settings trigger" candidate.nixos.restartTriggers baseline.nixos.restartTriggers)
        (expect "OS YAML" candidate.configuration baseline.configuration)
        (expect "NixOS YAML" candidate.nixos.configuration baseline.nixos.configuration)
        (expect "scoped wrapper drv" (
          candidate.exportfs.drv != baseline.exportfs.drv
        ) variant.wrapperChanges)
        (expect "scoped wrapper out" (
          candidate.exportfs.out != baseline.exportfs.out
        ) variant.wrapperChanges)
      ];
    in
    assert lib.all (value: value) checks;
    candidate // { inherit (variant) restart; }
  ) variantSources;
  override = name: {
    nixpkgs.overlays = lib.mkAfter [
      (_final: previous: {
        ${name} = previous.${name}.overrideAttrs (old: {
          postInstall = (old.postInstall or "") + "\n# source-isolation downstream override\n";
        });
      })
    ];
  };
  daemonOverride = describe source osSource [ (override "nodectld") ];
  scopedOverride = describe source osSource [ (override "vpsadmin-nodectld-exportfs") ];
  globalOverrideSystem = makeSystem source osSource "vpsadminos" [ (override "osctl-exportfs") ];
  globalOverride = describe source osSource [ (override "osctl-exportfs") ];
  nullProviderPkgs = pkgs.extend (
    lib.composeManyExtensions (
      import ../nixos/overlays/default.nix {
        vpsadminRev = revision;
        vpsadminosPath = null;
      }
    )
  );
  overrideAssertions = [
    (daemonOverride.packages.nodectld != baseline.packages.nodectld)
    (daemonOverride.nixos.execStart != baseline.nixos.execStart)
    (daemonOverride.services.nodectld.run != baseline.services.nodectld.run)
    (scopedOverride.packages == baseline.packages)
    (scopedOverride.exportfs != baseline.exportfs)
    (scopedOverride.services.nodectld.run != baseline.services.nodectld.run)
    (globalOverride == baseline)
    (identity globalOverrideSystem.pkgs.osctl-exportfs != identity baselineSystem.pkgs.osctl-exportfs)
    (!(nullProviderPkgs ? vpsadmin-nodectld-exportfs))
  ];
  selectedSources = lib.genAttrs (packageNames ++ osGemNames) (
    name:
    (if name == "nodectl" then baselineSystem.pkgs.nodectl else baselineSystem.pkgs.nodectld)
    .basicEnv.gems.${name}.src
  );
  subtreeFiles =
    root:
    lib.concatMap (
      name:
      let
        path = root + "/${name}";
      in
      [ name ]
      ++ lib.optionals (builtins.readFileType path == "directory") (
        map (child: "${name}/${child}") (subtreeFiles path)
      )
    ) (builtins.attrNames (builtins.readDir root));
  sourceManifests = lib.mapAttrs (name: src: {
    root = toString src;
    originalRoot = toString (if builtins.elem name packageNames then source else osSource);
    gemDir = name;
    sharedFiles = [ ".ruby-version" ];
    extraFiles = lib.optional (name == "nodectld") "libnodectld/lib/nodectld/version.rb";
    files = subtreeFiles ((if builtins.elem name packageNames then source else osSource) + "/${name}");
  }) selectedSources;
  fixture =
    directory:
    helper.mkGemConfig {
      repoPath = ./ruby-source-gem-isolation/fixtures + "/${directory}";
      sharedFiles = [ ".ruby-version" ];
      gems = {
        alpha = {
          version = "1";
          extraFiles = [ "extra.txt" ];
        };
        beta = {
          version = "1";
          gemDir = "tools/beta";
        };
      };
    };
  fixtureSource = directory: name: toString ((fixture directory).${name} { }).src;
  refuses =
    options:
    !(builtins.tryEval (
      toString (
        (
          (helper.mkGemConfig (
            {
              repoPath = ./ruby-source-gem-isolation/fixtures/baseline;
              gems.alpha.version = "1";
            }
            // options
          )).alpha
            { }
        ).src
      )
    )).success;
  refusalAssertions =
    map (path: refuses { sharedFiles = [ path ]; }) [
      "../extra.txt"
      "/extra.txt"
      "missing"
      "alpha"
      ""
      "./extra.txt"
      "alpha//lib/alpha.rb"
    ]
    ++
      map
        (
          gemDir:
          refuses {
            gems.alpha = {
              version = "1";
              inherit gemDir;
            };
          }
        )
        [
          "../alpha"
          "/alpha"
          "missing"
          "extra.txt"
          ""
          "./alpha"
          "tools//beta"
        ];
  wholeSource =
    (
      (helper.mkGemConfig {
        repoPath = ./ruby-source-gem-isolation/fixtures/baseline;
        gems.whole = {
          version = "1";
          gemDir = ".";
        };
      }).whole
        { }
    ).src;
  assertions = [
    (fixtureSource "baseline" "alpha" == fixtureSource "unrelated" "alpha")
    (fixtureSource "baseline" "beta" == fixtureSource "unrelated" "beta")
    (fixtureSource "baseline" "alpha" != fixtureSource "gem-change" "alpha")
    (fixtureSource "baseline" "beta" == fixtureSource "gem-change" "beta")
    (fixtureSource "baseline" "alpha" != fixtureSource "shared-change" "alpha")
    (fixtureSource "baseline" "beta" != fixtureSource "shared-change" "beta")
    (builtins.pathExists (fixtureSource "baseline" "alpha" + "/alpha/lib/alpha.rb"))
    (builtins.pathExists (fixtureSource "gem-change" "alpha" + "/alpha/lib/new.rb"))
    (builtins.pathExists (wholeSource + "/unrelated.conf"))
  ];
  # Unbuilt control identities remain evidence, without becoming build inputs.
  evaluationManifest = pkgs.writeText "nodectld-source-isolation-evaluation.json" (
    builtins.unsafeDiscardStringContext (builtins.toJSON { inherit baseline comparisons; })
  );
  materializedComparisons = lib.filterAttrs (
    name: _:
    builtins.elem name [
      "unrelated-os-source"
      "unrelated-admin-source"
      "unrelated-configuration"
      "nodectld-settings"
      "nodectld-code"
      "nodectl-code"
    ]
  ) comparisons;
  manifest = pkgs.writeText "nodectld-source-isolation.json" (
    builtins.toJSON {
      inherit baseline;
      comparisons = materializedComparisons;
    }
  );
  sourcesManifest = pkgs.writeText "nodectld-source-manifests.json" (builtins.toJSON sourceManifests);
  baselineSystem = makeSystem source osSource "vpsadminos" [ ];
  exportfsRuntimePath = lib.concatMapStringsSep ":" (package: "${package}/bin") (
    with baselineSystem.pkgs;
    [
      bash
      coreutils
      iproute2
      nfs-utils
      nix
      rpcbind
      runit
      util-linux
    ]
  );
in
assert builtins.pathExists (osSource + "/os/configs/iso.nix");
assert !(builtins.pathExists (unrelatedOsSource + "/os/configs/iso.nix"));
assert builtins.pathExists (source + "/webui/composer.json");
assert !(builtins.pathExists (unrelatedAdminSource + "/webui/composer.json"));
assert lib.all (value: value) (assertions ++ refusalAssertions ++ overrideAssertions);
pkgs.runCommand "nodectld-ruby-source-isolation"
  {
    nativeBuildInputs = [ pkgs.ruby ];
    passthru.evaluation = {
      inherit baseline comparisons sourceManifests;
      overrides = {
        daemon = daemonOverride;
        scoped = scopedOverride;
        global = globalOverride;
      };
    };
  }
  ''
    mkdir "$out"
    ruby ${./ruby-source-gem-isolation/restart.rb} \
      ${
        osSource + "/os/modules/system/activation/switch-to-configuration.rb"
      } ${manifest} > "$out/restarts.log"
    ruby ${./ruby-source-gem-isolation/sources.rb} ${sourcesManifest} > "$out/sources.log"
    export GEM_HOME=${baselineSystem.pkgs.nodectld.basicEnv}/${baselineSystem.pkgs.ruby_vpsadminos.gemPath}
    export GEM_PATH="$GEM_HOME"
    ${baselineSystem.pkgs.ruby_vpsadminos}/bin/ruby -r mysql2 -r libosctl/native -e 'puts "native extensions loaded"' > "$out/native.log"
    for bundle in ${
      lib.escapeShellArgs (
        map (name: toString baselineSystem.pkgs.${name}.basicEnv.confFiles) packageNames
      )
    }; do
      for gem in ${lib.escapeShellArgs osGemNames}; do
        grep -Fx "    $gem (${osGemVersion})" "$bundle/Gemfile.lock" >> "$out/os-gem-locks.log"
      done
    done
    ${baselineSystem.pkgs.nodectl}/bin/nodectl --help > "$out/nodectl-help.log"
    ${baselineSystem.pkgs.nodectld}/bin/nodectld --help > "$out/nodectld-help.log"
    ruby ${./ruby-source-gem-isolation/wrapper.rb} \
      ${baselineSystem.pkgs.vpsadmin-nodectld-exportfs}/bin/osctl-exportfs \
      ${lib.escapeShellArg exportfsRuntimePath} \
      ${baselineSystem.pkgs.ruby_vpsadminos}/bin/ruby > "$out/exportfs-wrapper.log"
    ${baselineSystem.pkgs.vpsadmin-nodectld-exportfs}/bin/osctl-exportfs --help > "$out/exportfs-help.log"
    cp ${evaluationManifest} "$out/evaluation-only.json"
    cp ${manifest} "$out/identities.json"
    cp ${sourcesManifest} "$out/source-manifests.json"
  ''
