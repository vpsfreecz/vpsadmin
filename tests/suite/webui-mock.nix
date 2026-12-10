import ../make-test.nix (
  { pkgs, ... }:
  let
    playwrightBrowsers = pkgs.playwright-driver.browsers-chromium;
    playwrightNodeModules = pkgs.runCommand "vpsadmin-webui-mock-node-modules" { } ''
      mkdir -p "$out/lib"
      cp -R ${pkgs.playwright-test}/lib/node_modules "$out/lib/node_modules"
    '';
    suite = import ../webui-prepared-suite.nix { inherit pkgs; };
    scripts = {
      incident-escalation = [ "incident-escalation" ];
      auth = [ "auth" ];
      theme = [ "theme" ];
      userns = [ "userns" ];
      vps-lifecycle = [ "vps-lifecycle" ];
      vps-user-core = [ "vps-user-core" ];
      vps-user-ops = [ "vps-user-ops" ];
      vps-admin-core = [ "vps-admin-core" ];
      vps-admin-ops = [ "vps-admin-ops" ];
      users-self-service = [ "users-self-service" ];
      users-admin = [ "users-admin" ];
      storage-backup-export = [ "storage-backup-export" ];
      networking-dns = [
        "networking"
        "dns"
      ];
      support-pages = [ "support-pages" ];
      security-advisories = [ "security-advisories" ];
      misc-pages = [ "misc-pages" ];
      admin-cluster = [ "admin-cluster" ];
      navigation-readonly = [ "navigation-readonly" ];
      jumpto = [ "jumpto" ];
      transactions = [ "transactions" ];
    };
    common = ''
      require 'shellwords'
      require 'securerandom'
      require 'tmpdir'
      require 'json'
      require 'fileutils'

      before(:suite) do
        fixture.start unless fixture.running?
        fixture.wait_for_service('nginx.service')
        fixture.wait_for_service('phpfpm-vpsadmin-webui.service')
        fixture.wait_for_service('vpsadmin-webui-fixture.service')
        fixture.wait_until_succeeds('${pkgs.curl}/bin/curl --fail --silent http://127.0.0.1:18990/__fixture/health')
      end
    '';
    run =
      name: specs:
      common
      + ''
        describe 'mock-backed PHP browser ${name}' do
          it 'preserves browser assertions and strict HTTP scenario contracts' do
            # Private capture stays outside Playwright output and SharedDir.
            private_guest_dir = "/tmp/webui-private-#{SecureRandom.hex(12)}"
            private_guest = File.join(private_guest_dir, 'rejections.jsonl')
            original_failure = nil
            capture_complete = false
            artifact_failure = nil
            begin
              fixture.succeeds(<<~SH)
                set -euo pipefail
                unset VPSADMIN_FIXTURE_PRIVATE_RECEIPT
                export NODE_PATH=${playwrightNodeModules}/lib/node_modules
                export CI=1
                export PLAYWRIGHT_BROWSERS_PATH=${playwrightBrowsers}
                export WEBUI_BASE_URL=http://webui.vpsadmin.test
                export VPSADMIN_WEBUI_MOCK=1
                export VPSADMIN_WEBUI_AUTH_SOURCE_ROOT=${suite}/product-source
                export VPSADMIN_FIXTURE_TOKEN_FILE=/run/vpsadmin-webui-fixture/token
                export VPSADMIN_WEBUI_REVISION="$(${pkgs.jq}/bin/jq --raw-output .revision /etc/vpsadmin/build-info.json)"
                export VPSADMIN_WEBUI_VERSION="$(${pkgs.jq}/bin/jq --raw-output .version /etc/vpsadmin/build-info.json)"
                cd ${suite}
                ${pkgs.nodejs}/bin/node --test lib/mock-api.test.cjs lib/mock-session.test.cjs lib/mock-auth.test.cjs
                webui_autoload="$(${pkgs.php}/bin/php -r '
                  require "/etc/vpsadmin/config.php";
                  if (!defined("WEBUI_ROOT") || !is_string(WEBUI_ROOT) || !str_starts_with(WEBUI_ROOT, "/")) {
                    throw new RuntimeException("Invalid configured WEBUI_ROOT");
                  }
                  $autoload = WEBUI_ROOT . "vendor/autoload.php";
                  if (!is_file($autoload) || !is_readable($autoload)) {
                    throw new RuntimeException("Configured WebUI autoload is unavailable");
                  }
                  echo $autoload;
                ')"
                ${pkgs.php}/bin/php ${suite}/php/webui-metadata.php "$webui_autoload" lib/mock/metadata
                umask 077
                mkdir #{private_guest_dir.shellescape}
                chmod 0700 #{private_guest_dir.shellescape}
                touch #{private_guest.shellescape}
                chmod 0600 #{private_guest.shellescape}
                VPSADMIN_FIXTURE_PRIVATE_RECEIPT=#{private_guest.shellescape} \
                ${pkgs.nodejs}/bin/node ${playwrightNodeModules}/lib/node_modules/@playwright/test/cli.js test \
                  ${pkgs.lib.concatMapStringsSep " " (spec: "specs/${spec}.spec.cjs") specs} \
                  --config=playwright.config.cjs --output=/tmp/webui-mock-${name}
              SH
            rescue StandardError => error
              original_failure = error
            ensure
              if '${name}' == 'storage-backup-export'
                begin
                  guest_archive = '/tmp/webui-storage-backup-export-artifacts.tar'
                  fixture.succeeds("tar -C /tmp -cf #{guest_archive.shellescape} webui-mock-${name}")
                  transferred_archive = fixture.pull_file(guest_archive, preserve: false)
                  host_archive = File.join(File.dirname(transferred_archive, 3), 'webui-storage-backup-export-artifacts.tar')
                  FileUtils.cp(transferred_archive, host_archive)
                  puts "[storage-backup-export] Retained browser artifacts: #{host_archive}"
                rescue StandardError => error
                  artifact_failure = error
                end
              end
              private_host = nil
              begin
                transferred = fixture.pull_file(private_guest, preserve: false)
                private_host_dir = Dir.mktmpdir('webui-private-${name}-', '/tmp')
                File.chmod(0700, private_host_dir)
                private_host = File.join(private_host_dir, 'rejections.jsonl')
                File.open(private_host, File::WRONLY | File::CREAT | File::EXCL, 0600) do |output|
                  File.open(transferred, File::RDONLY | File::NOFOLLOW) do |input|
                    raise 'Private capture unavailable' unless input.stat.file? && input.stat.size <= 1024 * 1024
                    IO.copy_stream(input, output, 1024 * 1024 + 1)
                    raise 'Private capture unavailable' if output.size > 1024 * 1024
                  end
                end
                records = File.readlines(private_host).map { |line| JSON.parse(line) }
                begun = {}
                verified = 0
                capture_complete = !records.empty? && records.length <= 256 && records.all? do |record|
                  next false unless record['format'] == 1 && record['complete'] == true && record['suite'] == '${suite}'
                  next false unless record['begin_id'].is_a?(String) && record['begin_id'].match?(/\A[0-9a-f-]{36}\z/)
                  next false unless record['scenario'].is_a?(String) && record['scenario'].match?(/\A[a-z0-9][a-z0-9-]{0,79}\z/)
                  identity = [record['begin_id'], record['scenario']]
                  if record['kind'] == 'begin'
                    begun[identity] = true
                  elsif record['kind'] == 'verify' && begun.delete(identity)
                    verified += 1
                    true
                  else
                    false
                  end
                end
                capture_complete &&= verified.positive? && begun.empty?
                puts "Private fixture capture status=#{capture_complete ? 'complete' : 'incomplete'} path=#{private_host}"
              rescue StandardError
                puts "Private fixture capture status=unavailable#{private_host ? " path=#{private_host}" : ""}"
              end
            end
            raise original_failure if original_failure
            raise artifact_failure if artifact_failure
            raise 'Private fixture capture incomplete' unless capture_complete
            ${pkgs.lib.optionalString (name == "theme") ''
              require 'digest'
              require 'fileutils'
              # Only the ten deliberate visual captures leave the guest. Keep
              # ordinary failure traces and private fixture diagnostics separate.
              _, visual_output = fixture.succeeds("find /tmp/webui-mock-theme -type f -name 'theme-visual-*.png'")
              visuals = visual_output.lines.map(&:strip).reject(&:empty?)
              expected_visuals = %w[
                guest-en-light-os-dark guest-en-dark-os-dark
                guest-cs-light-os-dark guest-cs-dark-os-dark
                member-overview-en-light-os-light member-overview-en-dark-os-light
                member-form-en-light-os-light member-form-en-dark-os-light
                admin-header-en-light-os-light admin-header-en-dark-os-light
              ].map { |name| "theme-visual-#{name}.png" }
              raise 'Theme visual capture incomplete' unless visuals.map { |path| File.basename(path) }.sort == expected_visuals.sort
              visuals.sort.each do |path|
                transferred = fixture.pull_file(path, preserve: false)
                pull_dir = File.dirname(transferred)
                shared_dir = File.dirname(pull_dir)
                unless File.absolute_path(transferred) == transferred && File.basename(pull_dir) == 'pull' && File.basename(shared_dir) == 'shared-dir'
                  raise 'Unexpected theme visual transfer path'
                end
                # SharedDir is removed by native teardown; its sibling survives.
                retained_dir = File.join(File.dirname(shared_dir), 'theme-visuals')
                FileUtils.mkdir_p(retained_dir)
                retained = File.join(retained_dir, File.basename(path))
                source_sha256 = Digest::SHA256.file(transferred).hexdigest
                FileUtils.copy_file(transferred, retained)
                copy_sha256 = Digest::SHA256.file(retained).hexdigest
                raise 'Theme visual copy differs' unless source_sha256 == copy_sha256
                puts "Theme visual PNG #{File.basename(path)}=#{retained} source_sha256=#{source_sha256} copy_sha256=#{copy_sha256}"
              end
            ''}
          end
        end
      '';
  in
  {
    name = "vpsadmin-webui-mock";
    description = "Actual packaged PHP with strict scenario HTTP fixtures and no real API, DB or VPS nodes.";
    tags = [ "webui" ];
    machines.fixture = {
      spin = "nixos";
      networks = [ { type = "user"; } ];
      config = {
        imports = [ ../configs/nixos/webui-mock.nix ];
        _module.args.webuiPreparedSuite = suite;
        system.extraDependencies = [
          suite
          playwrightBrowsers
          playwrightNodeModules
        ];
      };
    };
    testScripts = builtins.mapAttrs (name: specs: { script = run name specs; }) scripts;
  }
)
