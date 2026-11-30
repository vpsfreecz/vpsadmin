# frozen_string_literal: true

# rubocop:disable Style/OpenStructUse -- Supply finite view state to the actual renderer.

require 'digest'
require 'ostruct'
require_relative '../../../api/spec/spec_helper'

RSpec.describe 'PHP browser recovery continuation fixtures' do
  it 'renders the actual fragment hand-off and expired-session feedback' do
    destination = ENV.fetch('VPSADMIN_WEBUI_AUTH_RENDER_DIR')
    previous = Dir.glob(File.join(destination, '*.html')).to_h { |file| [file, Digest::SHA256.file(file).hexdigest] }
    SysConfig.find_or_create_by!(category: 'core', name: 'logo_url').update!(value: 'http://auth.vpsadmin.test/fixture-logo.svg')
    SysConfig.find_or_create_by!(category: 'core', name: 'password_recovery_enabled').update!(value: true)
    client = create_oauth2_client!(
      client_id: 'vpsadmin-webui-test', redirect_uri: 'http://webui.vpsadmin.test/?page=login&action=callback',
      authorization_start_uri: 'http://webui.vpsadmin.test/?page=login&action=login'
    )
    header 'Accept-Language', 'cs'
    set_cookie 'vpsadmin_password_recovery_csrf=__FIXTURE_CSRF__'
    get '/oauth2/password-reset/continue', client_id: client.client_id, ui_locales: 'cs'
    expect(last_response.status).to eq(200)
    expect(last_response.body).to include('window.location.hash.slice(1)', "document.getElementById('continue-form').submit()")
    landing = last_response.body
    handler = OpenStruct.new(request: OpenStruct.new(env: {}), params: { 'ui_locales' => 'en' },
                             cookies: { VpsAdmin::API::Authentication::PasswordRecovery::CSRF_COOKIE => '__FIXTURE_CSRF__' })
    handler.define_singleton_method(:status) { |_value| nil }
    handler.define_singleton_method(:content_type) { |_value| nil }
    recovery = OpenStruct.new(password_recovery_request: OpenStruct.new(oauth2_client: client, locale: 'en'))
    renderer = VpsAdmin::API::Authentication::PasswordRecovery.new(handler)
    expired = renderer.send(:render, :invalid, recovery:, error: renderer.send(:text, :invalid_session), status: 400)
    expect(expired).to include('This password recovery session is no longer valid.')
    previous.each { |file, digest| expect(Digest::SHA256.file(file).hexdigest).to eq(digest) }
    views = { 'recovery-landing.cs.html' => landing, 'recovery-expired.en.html' => expired }
    views.each { |name, bytes| File.write(File.join(destination, name), bytes) }
  end
end

# rubocop:enable Style/OpenStructUse
