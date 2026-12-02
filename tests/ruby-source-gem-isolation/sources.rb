# frozen_string_literal: true

require 'json'
require 'open3'
require 'rbconfig'
require 'rubygems'

sources = JSON.parse(File.read(ARGV.fetch(0)))
sources.each do |name, source|
  root = source.fetch('root')
  gem_directory = File.join(root, source.fetch('gemDir'))
  expected = source.fetch('files').sort
  actual = Dir.chdir(gem_directory) { Dir.glob('**/*', File::FNM_DOTMATCH).reject { |path| %w[. ..].include?(path) }.sort }
  raise "#{name}: incomplete subtree" unless actual == expected
  raise "#{name}: missing shared Ruby version" unless File.file?(File.join(root, '.ruby-version'))

  selected = expected.map { |path| File.join(source.fetch('gemDir'), path) }
  selected += [source.fetch('gemDir')] + source.fetch('sharedFiles') + source.fetch('extraFiles')
  (source.fetch('sharedFiles') + source.fetch('extraFiles')).each do |path|
    raise "#{name}: missing selected file #{path}" unless File.file?(File.join(root, path))
  end
  selected.dup.each do |path|
    directory = File.dirname(path)
    until directory == '.'
      selected << directory
      directory = File.dirname(directory)
    end
  end
  actual_root = Dir.chdir(root) { Dir.glob('**/*', File::FNM_DOTMATCH).reject { |path| %w[. ..].include?(path) }.sort }
  raise "#{name}: unexpected or missing root entries" unless actual_root == selected.uniq.sort

  # Independent interpreters avoid a previously loaded sibling version hiding
  # an incomplete gemspec input in another filtered source.
  load_files = lambda do |directory|
    script = 'Dir.chdir(ARGV.fetch(0)) { spec = Gem::Specification.load(ARGV.fetch(1)); abort "gemspec failed" unless spec; puts JSON.generate(spec.files.sort) }'
    text, status = Open3.capture2(RbConfig.ruby, '-rjson', '-rrubygems', '-e', script, directory, "#{name}.gemspec")
    raise "#{name}: gemspec did not load" unless status.success?

    JSON.parse(text)
  end
  files = load_files.call(gem_directory)
  original = load_files.call(File.join(source.fetch('originalRoot'), source.fetch('gemDir')))
  raise "#{name}: packaged file manifest changed" unless files == original

  missing = files.reject { |file| File.file?(File.join(gem_directory, file)) }
  raise "#{name}: missing packaged inputs: #{missing.inspect}" unless missing.empty?

  puts JSON.generate({ name: name, subtreeEntries: actual.length, packagedFiles: files })
end
