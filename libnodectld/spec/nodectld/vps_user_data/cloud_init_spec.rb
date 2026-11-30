# frozen_string_literal: true

require 'spec_helper'
require 'open3'
require 'nodectld/vps_user_data/cloud_init'

RSpec.describe NodeCtld::VpsUserData::CloudInit do
  let(:execution) do
    directory = Dir.mktmpdir('cloud-init-spec')
    { directory: directory, event_log: File.join(directory, 'events'), script_paths: [], results: [] }
  end

  after do
    FileUtils.rm_f(execution[:script_paths])
    FileUtils.rm_rf(execution[:directory])
  end

  {
    'debian' => ['apt-get', 'update', 'install -y cloud-init'],
    'ubuntu' => ['apt-get', 'update', 'install -y cloud-init'],
    'alpine' => ['apk', 'update --update-cache', 'add cloud-init'],
    'chimera' => ['apk', 'update --update-cache', 'add --no-interactive cloud-init']
  }.each do |distro, (manager, refresh, install)|
    context "with #{distro}" do
      let(:handler) do
        described_class.new(101, 'cloudinit_config', '#cloud-config', { 'distribution' => distro })
      end

      before do
        command_path = File.join(execution[:directory], manager)
        File.write(command_path, <<~SH)
          #!/bin/sh
          case "$1" in
            update)
              printf 'refresh %s\n' "$*" >> "$EVENT_LOG"
              printf 'refresh stdout\n'
              printf 'refresh stderr\n' >&2
              exit "$REFRESH_STATUS"
              ;;
            add|install)
              printf 'install %s\n' "$*" >> "$EVENT_LOG"
              exit "$INSTALL_STATUS"
              ;;
            *) exit 99 ;;
          esac
        SH
        File.chmod(0o755, command_path)

        allow(handler).to receive(:enable_command).and_return('printf "enable\n" >> "$EVENT_LOG"')
        allow(handler).to receive(:fork_chroot_wait).and_yield
        allow(handler).to receive(:add_user_data) { File.open(execution[:event_log], 'a') { |f| f.puts('seed') } }
        allow(handler).to receive(:osctl).with(
          %i[ct runscript], [101, anything], { run_container: true, network: true }
        ) do |_command, args, _options|
          execution[:script_paths] << args.fetch(1)
          stdout, stderr, status = Open3.capture3(
            {
              'PATH' => execution[:directory],
              'EVENT_LOG' => execution[:event_log],
              'REFRESH_STATUS' => refresh_status.to_s,
              'INSTALL_STATUS' => install_status.to_s
            },
            '/bin/sh', args.fetch(1)
          )
          execution[:results] << [stdout, stderr, status.exitstatus]
          unless status.success?
            raise NodeCtld::SystemCommandFailed.new('osctl ct runscript', status.exitstatus, stdout + stderr)
          end
        end
      end

      [0, 17].product([0, 23]).each do |refresh_exit, install_exit|
        context "when refresh exits #{refresh_exit} and installation exits #{install_exit}" do
          let(:refresh_status) { refresh_exit }
          let(:install_status) { install_exit }

          if install_exit == 0
            it 'installs before enabling and writing the seed, preserving refresh diagnostics' do
              handler.deploy

              expect(File.readlines(execution[:event_log], chomp: true)).to eq(
                ["refresh #{refresh}", "install #{install}", 'enable', 'seed']
              )
              expect(execution[:results]).to eq([["refresh stdout\n", "refresh stderr\n", 0]])
            end
          else
            it 'propagates installation failure before enabling or writing the seed' do
              expect { handler.deploy }.to raise_error(NodeCtld::SystemCommandFailed)

              expect(File.readlines(execution[:event_log], chomp: true)).to eq(["refresh #{refresh}", "install #{install}"])
              expect(execution[:results]).to eq([["refresh stdout\n", "refresh stderr\n", 23]])
              expect(handler).not_to have_received(:fork_chroot_wait)
              expect(handler).not_to have_received(:add_user_data)
            end
          end
        end
      end
    end
  end
end
