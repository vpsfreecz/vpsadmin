import ../../make-test.nix (
  { ... }@args:
  let
    seed = import ../../../api/db/seeds/test.nix;
    dnsSeed = import ../../../api/db/seeds/test-dns-server-node.nix;
    common = import ../network/common.nix {
      adminUserId = seed.adminUser.id;
      node1Id = dnsSeed.dnsNode.id;
      manageCluster = false;
    };
    machines = import ../../machines/dns-server-node.nix args;

    # Accelerate only these disposable guests. Keep the production unit and
    # wrapper entry point intact so --no-wrapper or on-failure regressions fail.
    watchdogFixture =
      { lib, pkgs, ... }:
      let
        fixture = pkgs.writeText "nodectld-watchdog-fixture.rb" ''
          require 'nodectld'
          require 'nodectld/cli'
          require 'json'

          # Startup and real network recovery need the production deadline.
          # The test restarts into this profile only for intentional expiry.
          accelerated = File.exist?('/run/nodectld-accelerate-watchdog')
          (accelerated ? {
            NodeCtld::TransactionWatchdog => {
              WARN_AFTER: 6, DEBUG_AFTER: 8, RESTART_AFTER: 10, WARNING_INTERVAL: 2
            },
            NodeCtld::Cli => { WATCHDOG_CHECK_INTERVAL: 1, WATCHDOG_RPC_TIMEOUT: 1 }
          } : {}).each do |klass, constants|
            constants.each do |name, value|
              klass.send(:remove_const, name)
              klass.const_set(name, value)
            end
          end
          File.write('/run/nodectld-watchdog-profile', NodeCtld::TransactionWatchdog::RESTART_AFTER.to_s)
          NodeCtld::IMPLICIT_CONFIG[:export_mounts][:update_all_interval] = 1

          module StalledTransactionPolling
            def do_commands(db)
              if File.exist?('/run/nodectld-stall-once')
                File.unlink('/run/nodectld-stall-once')
                File.write('/run/nodectld-stalled', Process.pid.to_s)
                # Model a native call that does not respond to TERM while
                # leaving status/control threads available. Keep the real
                # wrapper's 60-second TERM-to-KILL deadline.
                Signal.trap('TERM') {}
                sleep
              end
              super
            end
          end
          NodeCtld::Daemon.prepend(StalledTransactionPolling)

          module AmqpWatchdogFixture
            def do_commands(db)
              File.write('/run/nodectld-amqp-metadata',
                         NodeCtld::NodeBunny.watchdog.snapshot.merge(pid: Process.pid).to_json)
              if File.exist?('/run/nodectld-amqp-stall-once')
                File.unlink('/run/nodectld-amqp-stall-once')
                Thread.new do
                  NodeCtld::NodeBunny.required_operation(:fixture) do
                    File.write('/run/nodectld-amqp-stalled', Process.pid.to_s)
                    sleep
                  end
                end
              end
              if File.exist?('/run/nodectld-amqp-recover-once')
                File.unlink('/run/nodectld-amqp-recover-once')
                Thread.new do
                  workers = 2.times.map do
                    Thread.new { 2.times { NodeCtld::RpcClient.run(&:get_node_config) } }
                  end
                  errors = workers.filter_map do |worker|
                    worker.value
                    nil
                  rescue StandardError => e
                    e
                  end
                  unless errors.empty?
                    File.write('/run/nodectld-amqp-recovery-error', errors.map(&:full_message).join("\n"))
                    raise errors.first
                  end
                  File.write('/run/nodectld-amqp-recovered',
                             NodeCtld::NodeBunny.watchdog.snapshot.merge(pid: Process.pid).to_json)
                rescue StandardError => e
                  File.write('/run/nodectld-amqp-recovery-error', e.full_message)
                  warn e.full_message
                ensure
                  workers&.each(&:join)
                end
              end
              super
            end
          end
          NodeCtld::Daemon.prepend(AmqpWatchdogFixture)

          module ObservedBunnyRecovery
            def connection_recovery_started
              super
              File.write('/run/nodectld-amqp-recovery-started', watchdog.snapshot.merge(pid: Process.pid).to_json)
            end

            def connection_recovered
              super
              File.write('/run/nodectld-amqp-recovery-completed', watchdog.snapshot.merge(pid: Process.pid).to_json)
            end
          end
          NodeCtld::NodeBunny.prepend(ObservedBunnyRecovery)

          module ObservedWatchdogStatus
            def exec
              result = super
              temporary = "/run/nodectld-watchdog-status.#{Process.pid}.#{Thread.current.object_id}.json"
              File.write(temporary,
                         result[:output].merge(observed_at_monotonic: Process.clock_gettime(Process::CLOCK_MONOTONIC)).to_json)
              File.rename(temporary, '/run/nodectld-watchdog-status.json')
              result
            end
          end
          NodeCtld::RemoteCommands::WatchdogStatus.prepend(ObservedWatchdogStatus)
        '';
      in
      {
        # Exercise the existing host-list failover with one refused endpoint.
        vpsadmin.rabbitmq.hosts = lib.mkAfter [ "127.0.0.2" ];
        nixpkgs.overlays = lib.mkAfter [
          (_final: prev: {
            nodectld = prev.runCommand "nodectld-watchdog-fixture" { } ''
              mkdir -p "$out/bin"
              substitute ${prev.nodectld}/bin/nodectld "$out/bin/nodectld" \
                --replace-fail 'load Gem.bin_path("nodectld", "nodectld")' \
                  'load "${fixture}"; load Gem.bin_path("nodectld", "nodectld")'
              chmod +x "$out/bin/nodectld"
            '';
          })
        ];
      };
    testScript =
      recoveryOnly:
      common
      + ''
        recovery_only = ${if recoveryOnly then "true" else "false"}

        configure_examples do |config|
          config.default_order = :defined
        end

        def daemon_command(machine, role, command, timeout: 180)
          command = "nixos-container run mailer -- bash -c #{command.shellescape}" if role == :mailer
          machine.succeeds(command, timeout:).last.strip
        end

        def daemon_pids(machine, role)
          parent = Integer(daemon_command(machine, role,
            'systemctl show --value --property=MainPID vpsadmin-nodectld.service'))
          expect(parent).to be > 0
          children = daemon_command(machine, role, "cat /proc/#{parent}/task/#{parent}/children").split.map(&:to_i)
          expect(children.size).to eq(1)
          [parent, children.first]
        end

        def wait_for_daemon(machine, role, previous: nil)
          pids = nil
          wait_until_block_succeeds(name: "#{role} daemon ready", timeout: 180) do
            expect(daemon_command(machine, role, 'timeout 5 nodectl status')).to include('State: running')
            pids = daemon_pids(machine, role)
            expect(pids.last).not_to eq(previous.last) if previous
            true
          end
          pids
        rescue StandardError, RSpec::Expectations::ExpectationNotMetError
          capture_watchdog_diagnostics
          raise
        end

        def capture_watchdog_diagnostics
          { mailer: services, dns: dns }.each do |role, machine|
            [
              'systemctl show vpsadmin-nodectld.service -p ActiveState -p SubState -p Result -p MainPID -p ExecMainCode -p ExecMainStatus -p NRestarts',
              'journalctl -b -u vpsadmin-nodectld.service --no-pager -o short-monotonic',
              'ls -la /run/nodectl',
              'timeout 5 nodectl status',
              'cat /run/nodectld-amqp-* /run/nodectld-watchdog-*'
            ].each do |command|
              command = "nixos-container run mailer -- bash -c #{command.shellescape}" if role == :mailer
              status, output = machine.execute(command, timeout: 15)
              log "#{role} failure diagnostics (exit #{status}): #{output}"
            rescue StandardError => e
              log "#{role} failure diagnostics unavailable: #{e.class}: #{e.message}"
            end
          end
        end

        def amqp_metadata(machine, role, path)
          command = "cat #{path}"
          command = "nixos-container run mailer -- bash -c #{command.shellescape}" if role == :mailer
          status, output = machine.execute(command, timeout: 10)
          JSON.parse(output) if status.zero?
        rescue JSON::ParserError
          nil # The fixture may be replacing the snapshot while it is read.
        end

        def raise_recovery_error(machine, role)
          command = 'test ! -f /run/nodectld-amqp-recovery-error || { cat /run/nodectld-amqp-recovery-error; exit 1; }'
          daemon_command(machine, role, command)
        end

        def recovery_journal_cursor(machine, role)
          output = daemon_command(machine, role,
            'journalctl -b -u vpsadmin-nodectld.service -n 1 --show-cursor --no-pager -o cat', timeout: 10)
          output.match(/^-- cursor: (.+)$/)&.captures&.first || raise('Missing nodectld journal cursor')
        end

        def require_original_daemon(machine, role, original)
          parent = Integer(daemon_command(machine, role,
            'systemctl show --value --property=MainPID vpsadmin-nodectld.service', timeout: 10))
          raise "#{role} original wrapper exited or changed" unless parent == original.first

          children = daemon_command(machine, role,
            "cat /proc/#{parent}/task/#{parent}/children", timeout: 10).split.map(&:to_i)
          raise "#{role} original child exited or changed" unless children == [original.last]
        end

        def watchdog_journal(machine, role, cursor)
          daemon_command(machine, role,
            "journalctl -b -u vpsadmin-nodectld.service --after-cursor=#{cursor.shellescape} --no-pager -o cat", timeout: 10)
        end

        def expect_one_watchdog_restart(journal, reasons)
          decisions = journal.lines.grep(/Watchdog: restart reasons=/)
          expect(decisions.size).to eq(1)
          expect(decisions.first).to match(reasons)
        end

        def expect_dual_outage_deferred(machine, role, original, cursor)
          require_original_daemon(machine, role, original)
          # Ordinary nodectl status queries SQL. The atomic watchdog reply and
          # increasing capture times below prove local control during the outage.
          status = amqp_metadata(machine, role, '/run/nodectld-watchdog-status.json')
          expect(status).to be_a(Hash)
          expect(status.fetch('pid')).to eq(original.last)
          observed_at = status.fetch('observed_at_monotonic')
          progress = status['last_transaction_progress_monotonic'] || status['last_transaction_check_monotonic'] ||
                     status.fetch('start_monotonic')
          expect(observed_at - progress).to be >= 10
          expect(observed_at - status.fetch('amqp').fetch('started_at')).to be >= 10
          expect(status.fetch('amqp').fetch('operations').map { |operation| operation.fetch('kind') }).to include('fixture')
          journal = watchdog_journal(machine, role, cursor)
          expect(journal).to include('Watchdog: deferred reasons=transaction,amqp db=failed')
          expect(journal).not_to include('Watchdog: restart reasons=')
          observed_at
        end

        def amqp_loss_observed?(machine, role, original, generation, cursor)
          require_original_daemon(machine, role, original)
          raise_recovery_error(machine, role)
          output = daemon_command(machine, role,
            "journalctl -b -u vpsadmin-nodectld.service --after-cursor=#{cursor.shellescape} --no-pager -o cat", timeout: 10)
          loss = output.lines.find do |line|
            line.include?("##{original.first}]") && line.include?("##{original.last}]") &&
              line.match?(/ECONNRESET|Will recover from a network failure/)
          end
          if loss
            log "#{role} fresh AMQP loss in original child: #{loss.strip}"
            return true
          end

          started = amqp_metadata(machine, role, '/run/nodectld-amqp-recovery-started')
          started && started['pid'] == original.last && started['recovering'] == true &&
            started['generation'] == generation
        end

        def queue_work(services, role, label)
          services.api_ruby_json(code: <<~RUBY).fetch('chain_id')
            #{api_session_prelude(admin_user_id)}
            class TransactionChains::WatchdogTest < TransactionChain
              label 'Watchdog regression test'

              def link_chain(role, subject)
                if role == 'mailer'
                  mail_custom(
                    from: 'watchdog@example.test', to: ['watchdog@example.test'],
                    subject: subject, text_plain: 'Queued watchdog regression message'
                  )
                else
                  server = Struct.new(:node_id).new(${toString dnsSeed.dnsNode.id})
                  append(Transactions::DnsServer::Reload, args: [server])
                end
              end
            end
            chain, = TransactionChains::WatchdogTest.fire(#{role.to_s.inspect}, #{label.inspect})
            puts JSON.dump(chain_id: chain.id)
          RUBY
        end

        def expect_work_done(services, role, chain_id, label)
          expect(wait_for_vps_chain_done(services, chain_id)).to eq(services.class::CHAIN_STATES[:done])
          return unless role == :mailer

          message = services.wait_for_mailpit_message(to: 'watchdog@example.test', subject: label)
          expect(message.fetch('Text')).to include('Queued watchdog regression message')
        end

        before(:suite) do
          services.start
          services.wait_for_vpsadmin_api
          services.wait_for_service('vpsadmin-rabbitmq-setup.service')
          services.wait_for_service('vpsadmin-supervisor.service')
          services.wait_for_mailpit
          expect(services.api_ruby_json(code:
            "puts JSON.dump(ok: ActiveRecord::Base.connection.select_value('SELECT 1').to_i == 1)").fetch('ok')).to eq(true)
          # Native scripts share the API process, so a preceding script may
          # already have unlocked this key. Preserve every other API failure.
          status, output = services.vpsadminctl.execute(
            args: %w[api_server unlock_transaction_signing_key],
            parameters: { passphrase: 'test' }
          )
          unless status.zero? || (status == 1 && output.lines.first&.strip == 'Action failed: already unlocked')
            raise "Unable to unlock transaction signing key (exit #{status}): #{output}"
          end
          dns.start
          dns.wait_for_service('bind.service')
          wait_for_daemon(dns, :dns)
        rescue StandardError, RSpec::Expectations::ExpectationNotMetError
          capture_watchdog_diagnostics
          raise
        end

        [:mailer, :dns].each do |role|
          describe "#{role} nodectld under systemd", order: :defined do
            machine = role == :mailer ? services : dns

            # A failed initial prerequisite aborts this context after diagnostics,
            # instead of spending 180 seconds on the same missing socket per case.
            before(:context) do
              original = wait_for_daemon(machine, role)
              # Another selected script may have left the disposable guest fast.
              # Both script entries also work independently from a fresh boot.
              if daemon_command(machine, role, 'cat /run/nodectld-watchdog-profile') != '900'
                daemon_command(machine, role, 'rm -f /run/nodectld-accelerate-watchdog')
                daemon_command(machine, role, 'systemctl restart vpsadmin-nodectld.service', timeout: 100)
                wait_for_daemon(machine, role, previous: original)
              end
            rescue StandardError, RSpec::Expectations::ExpectationNotMetError
              capture_watchdog_diagnostics
              raise
            end

            if recovery_only
              it 'runs supervised without osctld across periodic updates' do
                original = wait_for_daemon(machine, role)
                expect(daemon_command(machine, role, 'cat /run/nodectld-watchdog-profile')).to eq('900')
                daemon_command(machine, role, 'test ! -S /run/osctl/osctld.sock')
                properties = daemon_command(machine, role,
                  'systemctl show vpsadmin-nodectld.service -p Restart -p KillMode -p TimeoutStopUSec')
                expect(properties).to include('Restart=always', 'KillMode=mixed', 'TimeoutStopUSec=1min 30s')
                label = "#{role} before watchdog recovery"
                expect_work_done(services, role, queue_work(services, role, label), label)
                daemon_command(machine, role, 'nodectl refresh')
                daemon_command(machine, role, 'nodectl update os-release')
                daemon_command(machine, role, 'nodectl update export-mounts')
                sleep 3 # Three accelerated export-mount intervals.
                expect(daemon_pids(machine, role)).to eq(original)
              end

              it 'recovers real RabbitMQ interruption and concurrent RPC cleanup without replacement' do
                original = wait_for_daemon(machine, role)
                baseline = nil
                wait_for_block(name: "#{role} AMQP baseline", timeout: 60) do
                  baseline = amqp_metadata(machine, role, '/run/nodectld-amqp-metadata')
                  expect(baseline).to be_a(Hash)
                  expect(baseline.fetch('pid')).to eq(original.last)
                  expect(baseline.fetch('ready')).to eq(true)
                  expect(baseline.fetch('recovering')).to eq(false)
                  true
                end
                daemon_command(machine, role, 'rm -f /run/nodectld-amqp-recovered /run/nodectld-amqp-recovery-error /run/nodectld-amqp-recovery-started /run/nodectld-amqp-recovery-completed')
                cursor = recovery_journal_cursor(machine, role)
                begin
                  daemon_command(machine, role, 'iptables -I OUTPUT -p tcp --dport 5672 -j REJECT --reject-with tcp-reset')
                  daemon_command(machine, role, 'touch /run/nodectld-amqp-recover-once')
                  wait_for_block(name: "#{role} actual AMQP loss", timeout: 60) do
                    expect(amqp_loss_observed?(machine, role, original, baseline.fetch('generation'), cursor)).to eq(true)
                    true
                  end
                ensure
                  daemon_command(machine, role, 'iptables -D OUTPUT -p tcp --dport 5672 -j REJECT --reject-with tcp-reset')
                end
                wait_for_block(name: "#{role} real AMQP recovery", timeout: 60) do
                  require_original_daemon(machine, role, original)
                  raise_recovery_error(machine, role)
                  completed = amqp_metadata(machine, role, '/run/nodectld-amqp-recovery-completed')
                  recovered = amqp_metadata(machine, role, '/run/nodectld-amqp-recovered')
                  [completed, recovered].each do |metadata|
                    expect(metadata).to be_a(Hash)
                    expect(metadata.fetch('pid')).to eq(original.last)
                    expect(metadata.fetch('generation')).to be > baseline.fetch('generation')
                    expect(metadata.fetch('recovering')).to eq(false)
                    expect(metadata.fetch('ready')).to eq(true)
                  end
                  true
                end
                expect(daemon_pids(machine, role)).to eq(original)
                label = "#{role} after real AMQP recovery"
                expect_work_done(services, role, queue_work(services, role, label), label)
              rescue StandardError, RSpec::Expectations::ExpectationNotMetError
                capture_watchdog_diagnostics
                raise
              end

            end

            context 'accelerated watchdog scenarios', order: :defined do
              before(:context) do
                original = wait_for_daemon(machine, role)
                daemon_command(machine, role, 'touch /run/nodectld-accelerate-watchdog')
                daemon_command(machine, role, 'systemctl restart vpsadmin-nodectld.service', timeout: 100)
                wait_for_daemon(machine, role, previous: original)
              end

              if recovery_only
                it 'starts the accelerated profile after normal recovery and backend readiness' do
                  daemon_command(machine, role, 'test -f /run/nodectld-accelerate-watchdog')
                  expect(daemon_command(machine, role, 'cat /run/nodectld-watchdog-profile')).to eq('10')
                  expect(daemon_command(machine, role, 'timeout 5 nodectl status')).to include('State: running')
                end
                next
              end

              it 'keeps an intentional pause until the operator resumes work' do
                original = wait_for_daemon(machine, role)
                daemon_command(machine, role, 'nodectl pause')
                label = "#{role} after intentional pause"
                chain_id = queue_work(services, role, label)
                sleep 13 # Longer than the accelerated watchdog restart threshold.
                expect(daemon_command(machine, role, 'nodectl status')).to include('State: paused')
                expect(daemon_pids(machine, role)).to eq(original)
                expect(wait_for_chain_states_local(services, chain_id, [:queued], timeout: 5))
                  .to eq(services.class::CHAIN_STATES[:queued])
                daemon_command(machine, role, 'nodectl resume')
                expect_work_done(services, role, chain_id, label)
              end

              it 'recovers stale polling even though status still responds' do
                original = wait_for_daemon(machine, role)
                cursor = recovery_journal_cursor(machine, role)
                daemon_command(machine, role, 'touch /run/nodectld-stall-once')
                wait_until_block_succeeds(name: "#{role} transaction loop stalled") do
                  expect(daemon_command(machine, role, 'cat /run/nodectld-stalled')).to eq(original.last.to_s)
                  true
                end
                expect(daemon_command(machine, role, 'timeout 5 nodectl status')).to include('State: running')
                label = "#{role} after stale polling"
                chain_id = queue_work(services, role, label)
                replacement = wait_for_daemon(machine, role, previous: original)
                expect(replacement.first).not_to eq(original.first)
                original.each { |pid| daemon_command(machine, role, "test ! -d /proc/#{pid}") }
                log = watchdog_journal(machine, role, cursor)
                expect(log).to include('transaction polling is stale', 'transaction-loop backtrace:',
                                      'StalledTransactionPolling#do_commands', 'Sending SIGKILL')
                expect_one_watchdog_restart(log, /Watchdog: restart reasons=transaction db=healthy/)
                expect_work_done(services, role, chain_id, label)
              end

              it 'restarts an AMQP-only stall only after an independent successful DB read' do
                original = wait_for_daemon(machine, role)
                cursor = recovery_journal_cursor(machine, role)
                daemon_command(machine, role, 'rm -f /run/nodectld-amqp-stalled')
                daemon_command(machine, role, 'touch /run/nodectld-amqp-stall-once')
                wait_until_block_succeeds(name: "#{role} AMQP operation stalled") do
                  expect(daemon_command(machine, role, 'cat /run/nodectld-amqp-stalled')).to eq(original.last.to_s)
                  true
                end
                wait_for_daemon(machine, role, previous: original)
                log = watchdog_journal(machine, role, cursor)
                expect_one_watchdog_restart(log, /Watchdog: restart reasons=amqp db=healthy/)
                label = "#{role} after AMQP watchdog"
                expect_work_done(services, role, queue_work(services, role, label), label)
              end

              it 'defers both expired reasons during SQL outage until a fresh successful read' do
                original = wait_for_daemon(machine, role)
                cursor = recovery_journal_cursor(machine, role)
                daemon_command(machine, role, 'rm -f /run/nodectld-amqp-stalled /run/nodectld-stalled /run/nodectld-watchdog-status.json')
                # The transaction loop consumes this marker before touching SQL.
                # Wait and reject in one guest call, before the ten-second
                # expiry, so controller latency cannot open a healthy-SQL race.
                observed_at = nil
                begin
                  daemon_command(machine, role, <<~BASH, timeout: 10)
                    set -euo pipefail
                    touch /run/nodectld-amqp-stall-once
                    timeout 5 bash -c 'until grep -qx #{original.last} /run/nodectld-amqp-stalled 2>/dev/null; do sleep 0.1; done'
                    iptables -I OUTPUT -p tcp --dport 3306 -j REJECT --reject-with tcp-reset
                  BASH
                  wait_until_block_succeeds(name: "#{role} both watchdog reasons deferred", timeout: 60) do
                    observed_at = expect_dual_outage_deferred(machine, role, original, cursor)
                    true
                  end
                  3.times do
                    sleep 1
                    wait_until_block_succeeds(name: "#{role} fresh deferred status", timeout: 10) do
                      latest = expect_dual_outage_deferred(machine, role, original, cursor)
                      expect(latest).to be > observed_at
                      observed_at = latest
                      true
                    end
                  end
                ensure
                  daemon_command(machine, role,
                    'if iptables -C OUTPUT -p tcp --dport 3306 -j REJECT --reject-with tcp-reset 2>/dev/null; then iptables -D OUTPUT -p tcp --dport 3306 -j REJECT --reject-with tcp-reset; fi')
                end
                replacement = wait_for_daemon(machine, role, previous: original)
                expect(replacement.first).not_to eq(original.first)
                original.each { |pid| daemon_command(machine, role, "test ! -d /proc/#{pid}") }
                expect_one_watchdog_restart(watchdog_journal(machine, role, cursor),
                  /Watchdog: restart reasons=(transaction,)?amqp db=healthy/)
                label = "#{role} after unified SQL-gated recovery"
                expect_work_done(services, role, queue_work(services, role, label), label)
              rescue StandardError, RSpec::Expectations::ExpectationNotMetError
                capture_watchdog_diagnostics
                raise
              end

              it 'recovers an unresponsive child without hanging the watchdog' do
                original = wait_for_daemon(machine, role)
                cursor = recovery_journal_cursor(machine, role)
                daemon_command(machine, role, "kill -STOP #{original.last}")
                label = "#{role} after unresponsive daemon"
                chain_id = queue_work(services, role, label)
                wait_for_daemon(machine, role, previous: original)
                log = watchdog_journal(machine, role, cursor)
                expect(log).to include('Watchdog: Failed to check daemon status:', 'Sending SIGKILL')
                expect_one_watchdog_restart(log, /Watchdog: restart reasons=control_unavailable/)
                expect_work_done(services, role, chain_id, label)
              end

              it 'restarts after a child crash and a nodectl restart' do
                original = wait_for_daemon(machine, role)
                daemon_command(machine, role, "kill -KILL #{original.last}")
                replacement = wait_for_daemon(machine, role, previous: original)
                daemon_command(machine, role, 'nodectl restart')
                restarted = wait_for_daemon(machine, role, previous: replacement)
                expect(restarted.first).to eq(replacement.first)
              end

              it 'remains supervised after nodectl stop' do
                original = wait_for_daemon(machine, role)
                daemon_command(machine, role, 'nodectl stop')
                replacement = wait_for_daemon(machine, role, previous: original)
                expect(replacement.first).not_to eq(original.first)
              end

              it 'stops the whole service and stays stopped until explicitly started' do
                original = wait_for_daemon(machine, role)
                daemon_command(machine, role, 'systemctl stop vpsadmin-nodectld.service', timeout: 100)
                sleep 6 # Longer than the service's RestartSec.
                expect(daemon_command(machine, role,
                  'systemctl show --value --property=ActiveState vpsadmin-nodectld.service')).to eq('inactive')
                original.each { |pid| daemon_command(machine, role, "test ! -d /proc/#{pid}") }
                daemon_command(machine, role, 'systemctl start vpsadmin-nodectld.service')
                wait_for_daemon(machine, role, previous: original)
              end
            end
          end
        end
      '';

  in
  {
    name = "admin-nodectld-minimal-watchdog";
    description = ''
      Exercise minimal-mode mail and DNS daemons without osctld, including
      watchdog recovery and systemd shutdown of a stuck transaction loop.
    '';
    tags = [
      "ci"
      "vpsadmin"
      "admin"
      "node"
      "dns"
    ];

    machines = machines // {
      services = machines.services // {
        config = {
          imports = [ machines.services.config ];
          containers.mailer.config.imports = [ watchdogFixture ];
        };
      };
      dns = machines.dns // {
        config.imports = [
          machines.dns.config
          watchdogFixture
        ];
      };
    };

    testScripts = {
      recovery = {
        description = "Production-timing startup and real TCP recovery, then fast-profile readiness";
        script = testScript true;
      };
      watchdog = {
        description = "Accelerated transaction/AMQP watchdog, database gate and supervisor scenarios";
        script = testScript false;
      };
    };
  }
)
