# frozen_string_literal: true

require 'digest'
require_relative '../../../api/spec/spec_helper'

RSpec.describe 'PHP browser passkey view fixture' do
  it 'renders the actual passkey registration and cancellation JavaScript' do
    destination = ENV.fetch('VPSADMIN_WEBUI_AUTH_RENDER_DIR')
    previous = Dir.glob(File.join(destination, '*.html')).to_h do |filename|
      [filename, Digest::SHA256.file(filename).hexdigest]
    end
    SysConfig.find_or_create_by!(category: 'core', name: 'logo_url').update!(
      value: 'http://auth.vpsadmin.test/fixture-logo.svg'
    )
    status, headers, html = VpsAdmin::API::Authentication::WebauthnRegister.run(
      SpecSeed.user,
      { 'redirect_uri' => '__FIXTURE_REDIRECT__' },
      access_token: '__FIXTURE_ACCESS_TOKEN__'
    )
    expect(status).to eq(200)
    expect(headers.fetch('content-type')).to eq('text/html')
    expect(html).to include('Register passkey into vpsAdmin', "redirectUser(false, 'Registration cancelled.');")
    expect(html).to include('__FIXTURE_REDIRECT__', '__FIXTURE_ACCESS_TOKEN__')
    previous.each { |filename, digest| expect(Digest::SHA256.file(filename).hexdigest).to eq(digest) }
    filename = 'webauthn-register.en.html'
    File.write(File.join(destination, filename), html)
  end
end
