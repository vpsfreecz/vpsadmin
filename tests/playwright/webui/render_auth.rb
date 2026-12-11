# frozen_string_literal: true

# rubocop:disable Style/OpenStructUse -- Supply finite view state to the actual renderer.

require 'fileutils'
require 'ostruct'
require_relative '../../../api/spec/spec_helper'

# Render product templates through their real renderer with isolated, seeded
# data. The HTTP fixture supplies only the scenario hand-off, never copied HTML.
RSpec.describe 'PHP browser auth view fixtures' do
  it 'renders real OAuth and recovery views and their inline JavaScript in both locales' do
    destination = ENV.fetch('VPSADMIN_WEBUI_AUTH_RENDER_DIR')
    FileUtils.mkdir_p(destination)
    {
      support_mail: 'support@example.test',
      password_recovery_enabled: true,
      logo_url: 'http://auth.vpsadmin.test/fixture-logo.svg'
    }.each do |name, value|
      SysConfig.find_or_create_by!(category: 'core', name:).update!(value:)
    end
    client = create_oauth2_client!(
      name: 'vpsAdmin fixture WebUI', client_id: 'vpsadmin-webui-test',
      redirect_uri: 'http://webui.vpsadmin.test/?page=login&action=callback',
      authorization_start_uri: 'http://webui.vpsadmin.test/?page=login&action=login'
    )
    client.is_default = true
    client.save_with_default!
    oauth_request = OpenStruct.new(
      client_id: client.client_id, response_type: 'code', redirect_uri: client.redirect_uri,
      scope: ['all'], state: '__FIXTURE_STATE__', code_challenge: '__FIXTURE_CHALLENGE__',
      code_challenge_method: 'S256'
    )
    provider = Object.new
    provider.define_singleton_method(:authorize_path) { '/_auth/oauth2/authorize' }
    config = VpsAdmin::API::Authentication::OAuth2Config.new(provider, nil, nil)
    reset_token = Struct.new(:user) do
      def to_s
        '__FIXTURE_RESET_TOKEN__'
      end
    end.new(SpecSeed.user)
    %w[en cs].each do |language|
      %w[credentials invalid reset completed].each do |variant|
        response = Object.new
        response.define_singleton_method(:write) { |bytes| @body = bytes }
        response.define_singleton_method(:body) { @body }
        response.define_singleton_method(:content_type=) { |_value| nil }
        result = case variant
                 when 'reset'
                   OpenStruct.new(auth_token: reset_token,
                                  user: SpecSeed.user, reset_password: true, errors: [])
                 when 'invalid'
                   OpenStruct.new(auth_token: nil, reset_password: false, errors: ['invalid user or password'])
                 end
        config.send(
          :render_authorize_page,
          oauth2_request: oauth_request, oauth2_response: response,
          sinatra_params: { user: '__FIXTURE_USER__', ui_locales: language },
          client:, devices: [], auth_result: result,
          password_recovery_completed: variant == 'completed'
        )
        expect(response.body).to include('<!DOCTYPE html>', 'function togglePasswords()')
        File.write(File.join(destination, "oauth-#{variant}.#{language}.html"), response.body)
      end

      header 'Accept-Language', language
      # A normal existing CSRF cookie makes the synthetic view state finite;
      # the product renderer and its CSRF implementation remain unchanged.
      set_cookie 'vpsadmin_password_recovery_csrf=__FIXTURE_CSRF__'
      get '/oauth2/password-reset', client_id: client.client_id, ui_locales: language
      expect(last_response.status).to eq(200)
      expect(last_response.body).to include('<!DOCTYPE html>')
      File.write(File.join(destination, "recovery-request.#{language}.html"), last_response.body)

      get '/oauth2/password-reset/password', client_id: client.client_id, ui_locales: language
      expect(last_response.status).to eq(400)
      File.write(File.join(destination, "recovery-invalid.#{language}.html"), last_response.body)

      # Rendering state is synthetic; the renderer and its password controls,
      # inline JavaScript and translations are actual product source. Real
      # recovery eligibility/token/CSRF logic stays in its existing Rack specs.
      handler = OpenStruct.new(
        request: OpenStruct.new(env: {}), params: { 'ui_locales' => language },
        cookies: { VpsAdmin::API::Authentication::PasswordRecovery::CSRF_COOKIE => '__FIXTURE_CSRF__' }
      )
      handler.define_singleton_method(:status) { |_value| nil }
      handler.define_singleton_method(:content_type) { |_value| nil }
      recovery = OpenStruct.new(
        user: SpecSeed.user,
        password_recovery_request: OpenStruct.new(oauth2_client: client, locale: language)
      )
      renderer = VpsAdmin::API::Authentication::PasswordRecovery.new(handler)
      password_page = renderer.send(:render, :password, recovery:)
      expect(password_page).to include('id="new-password"', 'id="repeat-new-password"', 'data-visible="false"')
      File.write(File.join(destination, "recovery-password.#{language}.html"), password_page)
      sent_page = renderer.send(:render, :sent, oauth2_client: client)
      File.write(File.join(destination, "recovery-sent.#{language}.html"), sent_page)

      Dir.glob(File.join(destination, "*.#{language}.html")).each do |file|
        html = File.read(file, encoding: 'UTF-8')
        expect(html.scan(/name="appearance-selection" value="([^"]+)"/).flatten).to eq(%w[auto light dark])
        content = html.match(%r{<(?:article class="card-body"|main)>\s*(.*?)</(?:article|main)>}m)[1]
        expect(content).to start_with('<div class="authentication-brand">')
        controls = content.index('<fieldset class="appearance-controls"')
        expect(controls).to be > (content.rindex('</form>') || 0)
        expect(content[controls..]).to match(%r{</fieldset>\s*\z})
      end
    end
  end
end

# rubocop:enable Style/OpenStructUse
