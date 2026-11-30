{ pkgs }:
let
  inherit (pkgs) lib;
  source = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../VERSION
      ../api/lib
      ../api/models
      ../api/config/dataset_properties.rb
      ../api/config/dataset_plans.rb
      ../api/db/schema.rb
      ../api/spec/spec_helper.rb
      ../api/spec/support
      ../plugins
      ../packages/api/Gemfile
      ../packages/api/Gemfile.lock
      ../packages/api/gemset.nix
      ../tests/playwright/webui
      ../tests/php/webui-metadata.php
      ../webui/composer.lock
      ./webui-prepared-suite.nix
    ];
  };
  gems = pkgs.bundlerEnv {
    name = "webui-fixture-test-gems";
    ruby = pkgs.ruby_3_4;
    gemdir = ../packages/api;
    groups = [
      "default"
      "test"
      "development"
    ];
  };
  application = import ../webui {
    inherit pkgs;
    noDev = true;
  };
  productSource = pkgs.linkFarm "webui-auth-product-source" [
    {
      name = "api/lib/vpsadmin/api/authentication";
      path = ../api/lib/vpsadmin/api/authentication;
    }
    {
      name = "api/lib/vpsadmin/api/locales";
      path = ../api/lib/vpsadmin/api/locales;
    }
  ];
  makeSuite =
    reproducibility:
    pkgs.runCommand
      (if reproducibility then "webui-prepared-suite-reproducibility" else "webui-prepared-suite")
      {
        nativeBuildInputs = [
          gems
          gems.wrappedRuby
          pkgs.mariadb
          pkgs.nodejs
          pkgs.php
        ];
        passthru = lib.optionalAttrs (!reproducibility) {
          reproducibilityCheck = makeSuite true;
        };
      }
      ''
        set -euo pipefail
        export HOME="$TMPDIR/home"
        mkdir -p "$HOME" "$TMPDIR/db"
        socket="$TMPDIR/db/mysql.sock"
        db_pid=
        cleanup() {
          if [ -n "$db_pid" ]; then
            mariadb-admin --no-defaults --protocol=socket --socket="$socket" -u root shutdown || kill "$db_pid" || true
            wait "$db_pid" || true
          fi
        }
        trap cleanup EXIT
        trap 'exit 130' INT
        trap 'exit 143' TERM
        mariadb-install-db --no-defaults --datadir="$TMPDIR/db/data" --auth-root-authentication-method=normal --skip-test-db >/dev/null
        mariadbd --no-defaults --datadir="$TMPDIR/db/data" --socket="$socket" \
          --pid-file="$TMPDIR/db/mysql.pid" --log-error="$TMPDIR/db/mysql.log" \
          --skip-networking --transaction-isolation=REPEATABLE-READ \
          --innodb-snapshot-isolation=OFF &
        db_pid=$!
        for attempt in $(seq 1 60); do
          if mariadb-admin --no-defaults --protocol=socket --socket="$socket" -u root ping >/dev/null 2>&1; then break; fi
          kill -0 "$db_pid" || { cat "$TMPDIR/db/mysql.log"; exit 1; }
          sleep 1
        done
        mariadb-admin --no-defaults --protocol=socket --socket="$socket" -u root ping

        export RACK_ENV=test VPSADMIN_PLUGINS=all VPSADMIN_TEST_DB_AUTO=0
        export BUNDLE_FROZEN=true
        export VPSADMIN_WEBUI_DEPENDENCY_ID=${
          lib.escapeShellArg (
            builtins.hashString "sha256" (
              lib.concatStringsSep "\n" (
                map toString [
                  gems
                  pkgs.php
                  application
                  pkgs.nodejs
                  pkgs.mariadb
                ]
              )
            )
          )
        }
        export VPSADMIN_WEBUI_MARIADB_VERSION=${lib.escapeShellArg pkgs.mariadb.version}
        export VPSADMIN_WEBUI_PHP_VERSION=${lib.escapeShellArg pkgs.php.version}
        export VPSADMIN_WEBUI_NODE_VERSION=${lib.escapeShellArg pkgs.nodejs.version}
        export VPSADMIN_WEBUI_SOURCE_ID=${lib.escapeShellArg (builtins.hashString "sha256" (toString source))}
        export VPSADMIN_WEBUI_AUTH_SOURCE_ROOT=${productSource}
        for generation in ${if reproducibility then "1 2" else "1"}; do
          stage="$TMPDIR/stage-$generation"
          mkdir -p "$stage"
          cp -R ${source}/. "$stage/"
          chmod -R u+w "$stage"
          database="webui_fixture_$generation"
          mariadb --no-defaults --protocol=socket --socket="$socket" -u root \
            -e "CREATE DATABASE $database CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci"
          # SpecDbSetup also exports DATABASE_URL for Rack. Supply the socket
          # explicitly so that this hand-off cannot lose the YAML socket path.
          export DATABASE_URL="mysql2://root@localhost/$database?socket=$socket&encoding=utf8mb3&collation=utf8mb3_unicode_ci"
          cat > "$stage/api/config/database.yml" <<YAML
        test:
          adapter: mysql2
          username: root
          database: $database
          socket: $socket
          encoding: utf8mb3
          collation: utf8mb3_unicode_ci
        YAML
          export VPSADMIN_WEBUI_AUTH_RENDER_DIR="$stage/tests/playwright/webui/lib/mock/auth-views"
          export VPSADMIN_WEBUI_CAPTURE_DIR="$TMPDIR/raw-$generation"
          cd "$stage/api"
          ${gems.wrappedRuby}/bin/ruby ../tests/playwright/webui/prepare_fixtures.rb
          suite="$stage/tests/playwright/webui"
          node "$suite/lib/project-metadata.cjs" "$VPSADMIN_WEBUI_CAPTURE_DIR" "$suite/lib/mock/metadata"
          mkdir -p "$suite/php"
          cp "$stage/tests/php/webui-metadata.php" "$suite/php/"
          ln -s ${productSource} "$suite/product-source"
          ${pkgs.php}/bin/php "$suite/php/webui-metadata.php" ${application}/vendor/autoload.php "$suite/lib/mock/metadata"
          ${gems.wrappedRuby}/bin/ruby ../tests/playwright/webui/prepare_fixtures.rb --bootstrap-check
          cd "$TMPDIR"
        done
        ${lib.optionalString reproducibility ''
          node "$TMPDIR/stage-1/tests/playwright/webui/lib/project-metadata.cjs" \
            --compare "$TMPDIR/stage-1/tests/playwright/webui" "$TMPDIR/stage-2/tests/playwright/webui"
        ''}
        mkdir -p "$out"
        cp -R "$TMPDIR/stage-1/tests/playwright/webui/." "$out/"
        # Only the prepared frontend suite is a guest dependency, not builder DB
        # state, raw full descriptions, the API runtime or its Ruby test bundle.
        rm "$out/capture_metadata.rb" "$out/render_auth.rb" "$out/render_webauthn.rb" \
          "$out/render_recovery.rb" "$out/prepare_fixtures.rb"
      '';
in
makeSuite false
