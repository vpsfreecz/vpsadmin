# frozen_string_literal: true

require 'digest'
require 'json'
require 'bundler/setup'

root = File.expand_path('../../..', __dir__)
Dir.chdir(File.join(root, 'api'))
raise 'Fixture preparation requires full plugins and its own socket DB' unless ENV['VPSADMIN_PLUGINS'] == 'all' && ENV['VPSADMIN_TEST_DB_AUTO'] == '0'

if ARGV.delete('--bootstrap-check')
  # Match the wire fixture's independent CLI process, before an API mount has
  # loaded plugin models. Syntax/already-mounted RSpec checks miss this seam.
  require 'active_record'
  require 'yaml'
  ActiveRecord::Base.establish_connection(YAML.safe_load_file('config/database.yml').fetch('test'))
  $:.unshift(File.join(root, 'api/lib'))
  require 'vpsadmin'
  raise 'Expected a core-only bootstrap' if defined?(::UserAccount)

  VpsAdmin::API::Plugin::Loader.load('api')
  raise 'Configured payments model was not loaded' unless defined?(::UserAccount)

  ActiveRecord::Base.transaction do
    user = User.new(login: 'fixture-bootstrap', full_name: 'Fixture Bootstrap',
                    email: 'bootstrap@example.test', level: 1, language: Language.find_by!(code: 'en'),
                    object_state: :active, mailer_enabled: false)
    user.set_password('synthetic-fixture-bootstrap-password')
    user.save!
    UserAccount.create!(user:, monthly_payment: 0)
    raise 'Plugin account fixture did not survive readback' unless user.reload.monthly_payment == 0 && user.paid_until.nil?

    raise ActiveRecord::Rollback
  end
  puts 'Core-only API bootstrap, configured plugin load and account creation passed'
  exit
end

require 'rspec/core'
exit_code = RSpec::Core::Runner.run([
                                      File.join(__dir__, 'render_auth.rb'),
                                      File.join(__dir__, 'render_webauthn.rb'),
                                      File.join(__dir__, 'render_recovery.rb'),
                                      File.join(__dir__, 'capture_metadata.rb'),
                                      '--order', 'defined'
                                    ])
exit(exit_code) unless exit_code == 0

expected_plugins = Dir.glob(File.join(root, 'plugins/*/api')).map { |directory| File.basename(File.dirname(directory)) }.sort
loaded_plugins = VpsAdmin::API::Plugin.registered.keys.map(&:to_s).sort
raise "Unexpected plugin profile: #{loaded_plugins.inspect}" unless loaded_plugins == expected_plugins
raise 'Unexpected synthetic role profile' unless SpecSeed.admin.role == :admin && SpecSeed.user.role == :user

directory = ENV.fetch('VPSADMIN_WEBUI_AUTH_RENDER_DIR')
views = Dir.glob(File.join(directory, '*.html'))
raise "Expected 19 auth views, got #{views.length}" unless views.length == 19

product_sources = %w[oauth2_config.rb oauth2_authorize.erb password_recovery.rb password_recovery.erb webauthn_register.rb webauthn_register.erb]
product_sources.map! { |name| "api/lib/vpsadmin/api/authentication/#{name}" }
product_sources += %w[api/lib/vpsadmin/api/locales/en.yml api/lib/vpsadmin/api/locales/cs.yml]
hashes = lambda do |paths|
  paths.sort.to_h { |name| [name, Digest::SHA256.file(File.join(root, name)).hexdigest] }
end
profile_sources = %w[api/spec/spec_helper.rb api/db/schema.rb webui/composer.lock packages/api/Gemfile packages/api/Gemfile.lock packages/api/gemset.nix]
profile_sources += Dir.chdir(root) { Dir.glob('api/spec/support/**/*.rb') }
profile_sources += %w[render_auth.rb render_webauthn.rb render_recovery.rb capture_metadata.rb prepare_fixtures.rb].map { |name| "tests/playwright/webui/#{name}" }
common = {
  format: 2, source_id: ENV.fetch('VPSADMIN_WEBUI_SOURCE_ID'),
  profile: 'current-source-isolated-full-plugin-spec-seed',
  seed_users: { admin: SpecSeed.admin.id, user: SpecSeed.user.id },
  loaded_plugins:, roles: { anonymous: nil, user: SpecSeed.user.level, admin: SpecSeed.admin.level },
  source_sha256: hashes.call(product_sources), profile_source_sha256: hashes.call(profile_sources),
  dependencies: {
    input_id: ENV.fetch('VPSADMIN_WEBUI_DEPENDENCY_ID'),
    ruby: RUBY_VERSION, gems: Gem.loaded_specs.sort.to_h { |name, spec| [name, spec.version.to_s] },
    mariadb: ENV.fetch('VPSADMIN_WEBUI_MARIADB_VERSION'), php: ENV.fetch('VPSADMIN_WEBUI_PHP_VERSION'),
    node: ENV.fetch('VPSADMIN_WEBUI_NODE_VERSION')
  }
}
provenance = common.merge(view_sha256: views.to_h { |file| [File.basename(file), Digest::SHA256.file(file).hexdigest] })
File.write(File.join(directory, 'provenance.json'), "#{JSON.pretty_generate(provenance)}\n")
raw_provenance = File.join(ENV.fetch('VPSADMIN_WEBUI_CAPTURE_DIR'), 'provenance.json')
raw = JSON.parse(File.read(raw_provenance))
File.write(raw_provenance, "#{JSON.pretty_generate(raw.merge(JSON.parse(JSON.generate(common))))}\n")
puts 'Generated current full-plugin auth family: 19 views and provenance'
