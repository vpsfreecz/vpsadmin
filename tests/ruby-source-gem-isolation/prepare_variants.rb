# frozen_string_literal: true

require 'digest'
require 'fileutils'
require 'json'
require 'open3'

source, target, os_source = ARGV
raise 'usage: prepare_variants.rb SOURCE NEW_PACKET VPSADMINOS_SOURCE' unless source && target && os_source
raise 'packet already exists' if File.exist?(target)

def manifest(root)
  Dir.chdir(root) do
    Dir.glob('**/*', File::FNM_DOTMATCH).sort.reject { |path| File.directory?(path) && !File.symlink?(path) }.to_h do |path|
      value = if File.symlink?(path)
                ['symlink', File.readlink(path)]
              else
                ['file', Digest::SHA256.file(path).hexdigest, File.stat(path).mode & 0o111]
              end
      [path, value]
    end
  end
end

source = File.realpath(source)
os_source = File.realpath(os_source)
target = File.expand_path(target)
all = %w[libnodectld nodectl nodectld]
controls = {
  'libnodectld-code' => [false, 'libnodectld/lib/nodectld.rb', "\n# source isolation control\n", all],
  'nodectl-code' => [false, 'nodectl/lib/nodectl.rb', "\n# source isolation control\n", ['nodectl']],
  'nodectld-code' => [false, 'nodectld/lib/nodectld/cli.rb', "\n# source isolation control\n", ['nodectld']],
  'libnodectld-metadata' => [false, 'packages/libnodectld/Gemfile.lock', "\n", ['libnodectld']],
  'nodectl-metadata' => [false, 'packages/nodectl/Gemfile.lock', "\n", ['nodectl']],
  'nodectld-metadata' => [false, 'packages/nodectld/Gemfile', ["gem 'nodectld', '4.2.1'", "gem 'nodectld', '>= 4.2.1'"], ['nodectld']],
  'admin-ruby-version' => [false, '.ruby-version', "\n", all],
  'os-ruby-version' => [true, '.ruby-version', "\n", all],
  'libosctl-code' => [true, 'libosctl/lib/libosctl.rb', "\n# source isolation control\n", all],
  'provider-package' => [true, 'os/packages/osctl-exportfs/default.nix', ["    bash\n    coreutils\n", "    coreutils\n    bash\n"], []]
}
controls.each_value do |provider, file, addition, _affected|
  path = File.join(provider ? os_source : source, file)
  raise "missing control input #{file}" unless File.file?(path)

  if addition.is_a?(Array) && File.read(path).scan(addition.first).length != 1
    raise "ambiguous replacement input #{file}"
  end
end
FileUtils.mkdir_p(target)
tracked, status = Open3.capture2('git', '-C', source, 'ls-files', '-z')
raise 'git ls-files failed' unless status.success?

baseline = File.join(target, 'baseline')
tracked.split("\0").each do |relative|
  raise "unsafe tracked path #{relative}" if relative.start_with?('/') || relative.split('/').include?('..')

  destination = File.join(baseline, relative)
  FileUtils.mkdir_p(File.dirname(destination))
  FileUtils.copy_entry(File.join(source, relative), destination)
end
baseline_manifest = manifest(baseline)
os_manifest = manifest(os_source)
variants = {}
deltas = {}
controls.each do |name, (provider, file, addition, affected)|
  original = provider ? os_source : baseline
  directory = File.join(target, name)
  FileUtils.cp_r(original, directory)
  path = File.join(directory, file)
  raise "missing control input #{file}" unless File.file?(path)

  FileUtils.chmod('u+w', path)
  if addition.is_a?(Array)
    File.write(path, File.read(path).sub(*addition))
  else
    File.open(path, 'a') { |stream| stream.write(addition) }
  end
  before = provider ? os_manifest : baseline_manifest
  after = manifest(directory)
  changed = (before.keys | after.keys).reject { |entry| before[entry] == after[entry] }.sort
  raise "unexpected #{name} delta: #{changed.inspect}" unless changed == [file]

  variants[name] = {
    source: provider ? baseline : directory,
    vpsadminos: provider ? directory : os_source,
    affected: affected, unaffected: all - affected,
    sourceChanges: {
      'libnodectld-code' => ['libnodectld'], 'nodectl-code' => ['nodectl'], 'nodectld-code' => ['nodectld'],
      'admin-ruby-version' => all, 'os-ruby-version' => %w[libosctl osctl osctl-exportfs], 'libosctl-code' => ['libosctl']
    }.fetch(name, []),
    confChanges: name.end_with?('-metadata') ? [name.delete_suffix('-metadata')] : [],
    wrapperChanges: %w[os-ruby-version libosctl-code provider-package].include?(name),
    restart: affected.include?('nodectld') || name == 'provider-package' ? ['nodectld'] : []
  }
  deltas[name] = { changed: changed, treeSha256: Digest::SHA256.hexdigest(JSON.generate(after)) }
end
File.write(File.join(target, 'variants.json'), "#{JSON.pretty_generate(variants)}\n")
File.write(File.join(target, 'deltas.json'), "#{JSON.pretty_generate(deltas)}\n")
File.write(File.join(target, 'sources.json'), "#{JSON.pretty_generate({
  base: Open3.capture2('git', '-C', source, 'rev-parse', 'HEAD').first.strip,
  lockSha256: Digest::SHA256.file(File.join(source, 'flake.lock')).hexdigest,
  baseline: baseline_manifest, vpsadminos: os_manifest
})}\n")
puts JSON.generate({ baseline: baseline, variants: File.join(target, 'variants.json'), count: variants.length })
