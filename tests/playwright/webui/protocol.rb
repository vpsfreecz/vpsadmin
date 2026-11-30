# frozen_string_literal: true

require 'cgi'
require 'fileutils'
require 'json'
require 'open3'
require 'tmpdir'
require 'uri'

# This deliberately uses curl rather than a browser. Its cookie jar and actual
# redirects join packaged PHP sessions, HaveAPI OAuth and the real isolated API.
class WebuiProtocol
  def initialize
    @directory = Dir.mktmpdir('webui-protocol-')
    @jar = File.join(@directory, 'cookies')
  end

  def request(url, form: nil, expected: [200], bearer: nil)
    headers = File.join(@directory, 'headers')
    body = File.join(@directory, 'body')
    command = ['curl', '--silent', '--show-error', '--cookie', @jar, '--cookie-jar', @jar,
               '--dump-header', headers, '--output', body]
    command += ['--data', URI.encode_www_form(form)] if form
    command += ['--header', "Authorization: Bearer #{bearer}"] if bearer
    _stdout, stderr, status = Open3.capture3(*command, url)
    raise "HTTP transport failed: #{stderr}" unless status.success?

    received = File.read(headers)
    code = received.scan(%r{^HTTP/\S+ (\d+)}).last&.first&.to_i
    assert(expected.include?(code), "Unexpected HTTP status #{code} for #{URI(url).path}")
    [received, File.read(body)]
  end

  def refresh_actual_session
    session_id = File.readlines(@jar).filter_map do |line|
      values = line.strip.split("\t")
      values[6] if values.length == 7 && values[5] == 'PHPSESSID'
    end.last
    assert(session_id&.match?(/\A[a-zA-Z0-9,-]+\z/), 'Actual PHP session cookie missing')
    _output, error, status = Open3.capture3(
      'nixos-container', 'run', 'webui', '--', 'env',
      "VPSADMIN_PROTOCOL_SESSION_ID=#{session_id}", ENV.fetch('VPSADMIN_PROTOCOL_PHP_BIN'), ENV.fetch('VPSADMIN_PROTOCOL_REFRESH_SCRIPT')
    )
    unless status.success?
      # Child streams can contain authentication material. Read only our exact
      # bounded record, validate every field, and never copy arbitrary output.
      details = { phase: 'child', exit_status: status.exitstatus, signal: status.termsig }
      line = error.lines.find { |entry| entry.bytesize <= 512 && entry.start_with?('WEBUI_PROTOCOL_REFRESH_FAILURE ') }
      if line
        begin
          record = JSON.parse(line.delete_prefix('WEBUI_PROTOCOL_REFRESH_FAILURE '))
          phases = %w[bootstrap session current-token refresh rotated-token replay old-token revoke revoked-token session-save]
          if record.is_a?(Hash) && record.keys.sort == %w[class code file line phase] &&
             phases.include?(record['phase']) && record['class'].is_a?(String) &&
             record['class'].match?(/\A[A-Za-z_][A-Za-z0-9_\\]{0,127}\z/) &&
             record['code'].is_a?(Integer) && record['code'].between?(-2_147_483_648, 2_147_483_647) &&
             %w[helper packaged-code].include?(record['file']) &&
             record['line'].is_a?(Integer) && record['line'].between?(1, 1_000_000)
            details.merge!(record.transform_keys(&:to_sym))
          end
        rescue JSON::ParserError
          # Keep authoritative child status when no valid diagnostic exists.
        end
      end
      raise "Actual packaged PHP OAuth refresh component failed: #{JSON.generate(details)}"
    end
    puts 'Actual packaged PHP OAuth refresh component passed'
  end

  def location(headers)
    value = headers.lines.filter_map { |line| line.split(':', 2).last&.strip if line.match?(/^location:/i) }.last
    raise 'Missing real redirect' unless value

    value
  end

  def fields(html)
    html.scan(/<input\b[^>]*>/).filter_map do |tag|
      attributes = tag.scan(/([\w-]+)="([^"]*)"/).to_h
      next unless attributes['name']

      [attributes['name'], CGI.unescapeHTML(attributes.fetch('value', ''))]
    end.to_h
  end

  def assert(value, message)
    raise message unless value
  end

  def run
    # Establish the ordinary post-login return URI before the real callback.
    request('http://webui.vpsadmin.test/?page=about')
    headers, = request('http://webui.vpsadmin.test/?page=login&action=login', expected: [302])
    authorize = location(headers)
    assert(URI(authorize).host == 'auth.vpsadmin.test', 'PHP learned the wrong auth origin')
    _, login_page = request(authorize)
    hidden = %w[client_id response_type redirect_uri scope state code_challenge code_challenge_method ui_locales]
    params = fields(login_page).slice(*hidden)
    assert(params['state'].to_s.length >= 16, 'PHP OAuth state missing')
    assert(params['code_challenge_method'] == 'S256', 'PHP PKCE metadata missing')
    params.merge!('user' => ENV.fetch('VPSADMIN_PROTOCOL_ADMIN_LOGIN'),
                  'password' => ENV.fetch('VPSADMIN_PROTOCOL_ADMIN_PASSWORD'), 'login_credentials' => 'Log in')
    headers, = request('http://auth.vpsadmin.test/_auth/oauth2/authorize', form: params, expected: [302])
    callback = location(headers)
    assert(URI(callback).host == 'webui.vpsadmin.test', 'Actual OAuth callback has the wrong target')
    assert(URI.decode_www_form(URI(callback).query).to_h['state'] == params['state'], 'Real authorization callback changed PHP state')
    headers, html = request(callback, expected: [302])
    _, html = request(URI.join('http://webui.vpsadmin.test', location(headers)).to_s) if headers.match?(/^location:/i)
    assert(html.include?('Logout ('), 'PHP OAuth code/token/current-user session join failed')
    refresh_actual_session
    _, config = request('http://webui.vpsadmin.test/config.js.php')
    token = config[/accessToken:\s*"([^"]+)"/, 1]
    assert(token && !token.empty?, 'PHP did not keep the actual OAuth access token')
    _, profile = request("http://webui.vpsadmin.test/?page=adminm&action=edit&id=#{ENV.fetch('VPSADMIN_PROTOCOL_USER_ID')}")
    switch = profile[%r{<form\b[^>]*action="\?page=login&amp;action=switch_context"[^>]*>(.*?)</form>}m, 1] ||
             profile[%r{<form\b[^>]*action="\?page=login&action=switch_context"[^>]*>(.*?)</form>}m, 1]
    assert(switch, 'Context-switch form missing from actual PHP')
    data = fields(switch).merge('next' => '/?page=about')
    assert(data['csrf_token'] && !data['csrf_token'].empty?, 'Normal PHP CSRF token missing')
    _, invalid = request('http://webui.vpsadmin.test/?page=login&action=switch_context', form: data.merge('csrf_token' => 'invalid-fixture-csrf'))
    assert(invalid.include?('Token invalid'), 'Actual PHP context switch accepted invalid CSRF')
    headers, body = request('http://webui.vpsadmin.test/?page=login&action=switch_context', form: data, expected: [302])
    _, body = request(URI.join('http://webui.vpsadmin.test', location(headers)).to_s) if headers.match?(/^location:/i)
    assert(body.include?('webui-protocol-user'), 'Borrowed token did not change the real PHP session')
    headers, = request('http://webui.vpsadmin.test/?page=login&action=regain_admin&next=%2F%3Fpage%3Dabout', expected: [302])
    _, html = request(URI.join('http://webui.vpsadmin.test', location(headers)).to_s)
    assert(html.include?(ENV.fetch('VPSADMIN_PROTOCOL_ADMIN_LOGIN')), 'PHP failed to regain the original admin session')
    logout = html[%r{<form\b[^>]*action="\?page=login(?:&amp;|&)action=logout"[^>]*>(.*?)</form>}m, 1]
    assert(logout, 'Real PHP logout form missing')
    _, body = request('http://webui.vpsadmin.test/?page=login&action=logout', form: fields(logout))
    assert(body.include?('Logout successful'), 'PHP token revocation/logout did not complete')
    _, denied = request('http://api.vpsadmin.test/v7.0/users/current', bearer: token, expected: [401])
    assert(JSON.parse(denied).fetch('status') == false, 'Revoked real PHP access token remained usable')
    # Do not print token values or authenticated pages into result evidence.
    puts 'Real PHP OAuth state/PKCE/code/token/refresh, session/CSRF, context and logout/revoke contracts passed'
  ensure
    FileUtils.remove_entry(@directory)
  end
end

WebuiProtocol.new.run
