# frozen_string_literal: true

# Builder-only capture through the ordinary isolated spec database and Rack.
require 'digest'
require 'fileutils'
require 'uri'
require_relative '../../../api/spec/spec_helper'

RSpec.describe 'PHP WebUI fixture metadata capture' do
  def fixture_metadata(value)
    case value
    when Hash
      value.transform_values { |entry| fixture_metadata(entry) }
    when Array
      value.map { |entry| fixture_metadata(entry) }
    when String
      value.gsub(%r{https?://(?:example\.org|localhost(?::\d+)?)(?=/|$)}, 'http://api.vpsadmin.test')
    else
      value
    end
  end

  def ordered(value)
    case value
    when Hash
      value.sort.to_h.transform_values { |entry| ordered(entry) }
    when Array
      value.map { |entry| ordered(entry) }
    else
      value
    end
  end

  it 'captures only isolated seeded role metadata with exact source provenance' do
    destination = ENV.fetch('VPSADMIN_WEBUI_CAPTURE_DIR')
    raise 'Use an absolute fixture capture destination' unless destination.start_with?('/')

    FileUtils.mkdir_p(destination)
    header 'Accept', 'application/json'
    files = {}
    { 'anonymous' => nil, 'user' => SpecSeed.user, 'admin' => SpecSeed.admin }.each do |role, user|
      %w[en cs].each do |language|
        clear_login
        api_login(user) if user
        header 'Accept-Language', language
        options vpath('/'), nil, 'CONTENT_TYPE' => 'application/json', 'rack.input' => StringIO.new('{}')
        expect(last_response.status).to eq(200), "#{role}/#{language}: #{last_response.status}"
        response = json
        expect(response.fetch('status')).to be(true)
        expect(response.fetch('version')).to eq('2.0')
        expect(response.fetch('response').fetch('resources')).to be_a(Hash)
        name = "#{role}.#{language}.json"
        bytes = "#{JSON.pretty_generate(ordered(fixture_metadata(response)))}\n"
        File.write(File.join(destination, name), bytes)
        files[name] = Digest::SHA256.hexdigest(bytes)
        # The shared PHP shell consumes real typed configuration rows before
        # rendering any page. Capture that one read, not a generic API database.
        config_path = response.fetch('response').fetch('resources')
                              .fetch('system_config').fetch('actions').fetch('index').fetch('path')
        # HaveAPI PHP's buildActionUrl concatenates its API-root URI and this
        # root-relative path verbatim. The captured path must include its actual
        # version; guessing another prefix would hide a client/server mismatch.
        expect(config_path).to be_a(String)
        expect(config_path).to start_with('/')
        expect(config_path).not_to start_with('//')
        config_uri = URI.parse(config_path)
        expect(config_uri.scheme).to be_nil
        expect(config_uri.host).to be_nil
        expect(config_uri.fragment).to be_nil
        expect(config_uri.query).to be_nil
        get config_uri.path, nil, 'CONTENT_TYPE' => 'application/json', 'rack.input' => StringIO.new('{}')
        expect(last_response.status).to eq(200)
        expect(json.fetch('status')).to be(true)
        config_name = "system-config.#{role}.#{language}.json"
        config_bytes = "#{JSON.pretty_generate(ordered(fixture_metadata(json)))}\n"
        File.write(File.join(destination, config_name), config_bytes)
        files[config_name] = Digest::SHA256.hexdigest(config_bytes)
      end
    end
    root = File.expand_path('../../..', __dir__)
    provenance = {
      'format' => 2,
      'source_id' => ENV.fetch('VPSADMIN_WEBUI_SOURCE_ID'),
      'api_version' => api_version,
      'protocol_version' => '2.0',
      'profile' => 'isolated-spec-seed-all-plugins',
      'haveapi_version' => Gem.loaded_specs.fetch('haveapi').version.to_s,
      'php_composer_lock_sha256' => Digest::SHA256.file(File.join(root, 'webui/composer.lock')).hexdigest,
      'metadata_sha256' => files
    }
    File.write(File.join(destination, 'provenance.json'), "#{JSON.pretty_generate(provenance)}\n")
  ensure
    clear_login
  end
end
