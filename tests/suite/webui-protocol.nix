import ../make-test.nix (
  { pkgs, ... }:
  let
    seed = import ../../api/db/seeds/test.nix;
    phpContract = ../php/webui-protocol.php;
    httpContract = ../playwright/webui/protocol.rb;
    refreshContract = ../php/webui-protocol-refresh.php;
  in
  {
    name = "vpsadmin-webui-protocol";
    description = "Nonbrowser packaged PHP/client/session contracts with a real isolated API and database, without VPS nodes.";
    tags = [
      "vpsadmin"
      "webui-protocol"
    ];
    machines.services = {
      spin = "nixos";
      tags = [ "vpsadmin-services" ];
      networks = [
        { type = "user"; }
        { type = "socket"; }
      ];
      config = {
        imports = [ ../configs/nixos/vpsadmin-services.nix ];
        environment.systemPackages = [ pkgs.curl ];
        system.extraDependencies = [
          phpContract
          httpContract
          refreshContract
        ];
        # A normal files session shared by packaged PHP-FPM and its nonbrowser
        # refresh component, without reaching into systemd's private /tmp.
        containers.webui.config =
          { lib, options, ... }:
          {
            systemd.tmpfiles.rules = [
              "d /var/lib/webui-protocol-sessions 0700 vpsadmin-webui vpsadmin-webui -"
            ];
            services.phpfpm.pools.vpsadmin-webui.phpOptions =
              if options.services.phpfpm.phpOptions.type.check { } then
                { "session.save_path" = "/var/lib/webui-protocol-sessions"; }
              else
                lib.mkAfter ''
                  session.save_path = /var/lib/webui-protocol-sessions
                '';
          };
      };
    };
    testScript = ''
      require 'json'
      require 'shellwords'

      before(:suite) do
        services.start
        services.wait_for_vpsadmin_api
        services.wait_until_succeeds('curl --fail --silent http://webui.vpsadmin.test/?page=about')
      end

      describe 'real PHP and API HTTP contract' do
        it 'preserves metadata, ownership, validation, OAuth and PHP session interoperability' do
          fixture = services.api_ruby_json(code: <<~RUBY)
            VpsAdmin::API::Plugin::Loader.load('api')
            Oauth2Client.find_by!(client_id: 'vpsadmin-webui-test').update!(issue_refresh_token: true)
            user = User.new(
              login: 'webui-protocol-user', full_name: 'Protocol User',
              email: 'webui-protocol-user@example.test', level: 1,
              language: Language.find_by!(code: 'en'), enable_basic_auth: true,
              enable_token_auth: true, enable_oauth2_auth: true,
              mailer_enabled: false, object_state: :active
            )
            user.set_password('synthetic-protocol-user-password')
            user.save!
            UserAccount.create!(user:, monthly_payment: 0)
            puts JSON.generate(user_id: user.id)
          RUBY
          env = {
            'VPSADMIN_PROTOCOL_ADMIN_LOGIN' => '${seed.adminUser.login}',
            'VPSADMIN_PROTOCOL_ADMIN_PASSWORD' => '${seed.adminUser.password}',
            'VPSADMIN_PROTOCOL_USER_ID' => fixture.fetch('user_id').to_s,
            'VPSADMIN_PROTOCOL_REFRESH_SCRIPT' => '${refreshContract}',
            'VPSADMIN_PROTOCOL_PHP_BIN' => '${pkgs.php}/bin/php'
          }.map { |key, value| "#{key}=#{Shellwords.escape(value)}" }.join(' ')
          services.succeeds("nixos-container run webui -- env #{env} ${pkgs.php}/bin/php ${phpContract}")
          services.succeeds("env #{env} ${pkgs.ruby_3_4}/bin/ruby ${httpContract}")
        end
      end
    '';
  }
)
