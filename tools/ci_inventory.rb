# frozen_string_literal: true

require 'digest'
require 'json'

# The checked-in inventory is shared by the selector and Nix metadata. Discovery
# deliberately accepts the suite's existing literal declaration conventions and
# rejects new forms instead of silently overlooking a scenario.
class CiInventory
  class Error < StandardError; end

  class UniqueKeys < Hash
    def []=(key, value)
      raise JSON::ParserError, "duplicate key #{key.inspect}" if has_key?(key)

      super
    end
  end

  ID_PATTERN = %r{\A[a-z0-9-]+(?:/[a-z0-9-]+)*(?:#[a-z0-9-]+)?\z}
  NAME_PATTERN = /\A[a-z0-9-]+\z/
  LAYERS = %w[backend mock wire].freeze
  POLICY_FILES = %w[
    tests/ci-inventory.json tests/ci-selection.yml tests/ci-tags.nix
    tools/ci_inventory.rb tools/select_ci_tests.rb
  ].freeze

  attr_reader :root, :path, :cases

  def initialize(root: File.expand_path('..', __dir__), path: nil)
    @root = File.expand_path(root)
    @path = path || File.join(@root, 'tests/ci-inventory.json')
    # JSON 2.9 invokes the writer during parsing; 2.21 converts objects after
    # collapsing keys, so it also needs the native strict option.
    data = JSON.parse(File.read(@path), object_class: UniqueKeys, allow_duplicate_key: false)
    raise Error, 'unsupported CI inventory schema' unless data.fetch('schema_version') == 1

    @cases = data.fetch('cases')
    validate!
  rescue JSON::ParserError, KeyError => e
    raise Error, "invalid CI inventory: #{e.message}"
  end

  def ids
    cases.keys.sort
  end

  def exact_tag(id)
    raise Error, "unknown case #{id}" unless cases.has_key?(id)

    "ci-case-#{id.gsub('/', '.').gsub('#', '..')}"
  end

  def ids_for_operations(operations)
    known = cases.values.flat_map { |entry| entry.fetch('operations') }.uniq
    unknown = operations - known
    raise Error, "unknown operation groups: #{unknown.join(', ')}" unless unknown.empty?

    ids.select { |id| cases.fetch(id).fetch('operations').intersect?(operations) }
  end

  def core_ids
    ids.select { |id| cases.fetch(id).fetch('core') }
  end

  def ids_for_layers(layers)
    unknown = layers - LAYERS
    raise Error, "unknown layers: #{unknown.join(', ')}" unless unknown.empty?

    ids.select { |id| layers.include?(cases.fetch(id).fetch('layer')) }
  end

  def ids_for_source(source)
    parent = source.delete_prefix('tests/suite/').delete_suffix('.nix')
    ids.select { |id| id.split('#', 2).first == parent }
  end

  def policy_digest
    digest = Digest::SHA256.new
    POLICY_FILES.each do |relative|
      digest << relative << "\0" << File.binread(File.join(root, relative)) << "\0"
    end
    digest.hexdigest
  end

  def to_h
    {
      'schema_version' => 1,
      'policy_digest' => policy_digest,
      'ids' => ids,
      'layers' => LAYERS.to_h { |layer| [layer, ids_for_layers([layer])] },
      'core_ids' => core_ids,
      'cases' => cases
    }
  end

  def check_source!
    discovered = discover_source
    missing = discovered.keys - cases.keys
    stale = cases.keys - discovered.keys
    errors = []
    errors << "unclassified source cases: #{missing.sort.join(', ')}" unless missing.empty?
    errors << "stale inventory cases: #{stale.sort.join(', ')}" unless stale.empty?
    (discovered.keys & cases.keys).sort.each do |id|
      next if discovered.fetch(id) == cases.fetch(id).fetch('test_name')

      errors << "#{id}: source name #{discovered.fetch(id)} differs from inventory #{cases.fetch(id).fetch('test_name')}"
    end
    raise Error, errors.join("\n") unless errors.empty?

    discovered
  end

  private

  def validate!
    raise Error, 'inventory cases must be a nonempty object' unless cases.is_a?(Hash) && !cases.empty?

    tags = {}
    parents = {}
    cases.each do |id, entry|
      raise Error, "invalid case ID #{id.inspect}" unless ID_PATTERN.match?(id)
      raise Error, "invalid case record #{id}" unless entry.is_a?(Hash)
      raise Error, "invalid test name for #{id}" unless NAME_PATTERN.match?(entry.fetch('test_name'))
      raise Error, "invalid layer for #{id}" unless LAYERS.include?(entry.fetch('layer'))
      raise Error, "invalid core flag for #{id}" unless [true, false].include?(entry.fetch('core'))

      operations = entry.fetch('operations')
      unless operations.is_a?(Array) && !operations.empty? && operations.uniq == operations &&
             operations.all? { |op| op.is_a?(String) && NAME_PATTERN.match?(op) }
        raise Error, "invalid operations for #{id}"
      end

      tag = exact_tag(id)
      raise Error, "exact tag collision: #{id} and #{tags.fetch(tag)}" if tags.has_key?(tag)

      tags[tag] = id
      parent = id.split('#', 2).first
      identity = entry.values_at('test_name', 'layer')
      raise Error, "inconsistent parent identity for #{parent}" if parents.has_key?(parent) && parents[parent] != identity

      parents[parent] = identity
    end
    parent_names = parents.values.map(&:first)
    raise Error, 'duplicate parent test names' unless parent_names.uniq == parent_names

    mixed = cases.keys.group_by { |id| id.split('#', 2).first }.find do |_parent, members|
      members.length > 1 && members.any? { |id| !id.include?('#') }
    end
    raise Error, "mixed singleton/script IDs for #{mixed.first}" if mixed
  end

  def discover_source
    all_tests = File.read(File.join(root, 'tests/all-tests.nix'))
    declaration = all_tests.match(/testLib\.makeTests\s*\[(.*?)\]/m)
    raise Error, 'cannot discover tests/all-tests.nix literal makeTests list' unless declaration

    parents = declaration[1].scan(%r{^\s*"([a-z0-9/-]+)"\s*$}).flatten
    raise Error, 'empty source test inventory' if parents.empty?
    raise Error, 'duplicate source parent declarations' unless parents.uniq == parents

    # A new standalone make-test file must be registered, not just absent from
    # both sides of the inventory equality check.
    implementations = parents.to_h { |parent| [parent, resolve_source(parent)] }
    standalone = Dir.glob(File.join(root, 'tests/suite/**/*.nix')).filter_map do |file|
      source = File.read(file)
      next unless source.match?(%r{\bimport\s+(?:\.\./)+make-test\.nix\b})

      next if implementations.values.include?(file)

      file.delete_prefix("#{root}/tests/suite/").delete_suffix('.nix')
    end
    unregistered = standalone - parents
    raise Error, "unregistered source parents: #{unregistered.sort.join(', ')}" unless unregistered.empty?

    parents.each_with_object({}) do |parent, found|
      source_path = implementations.fetch(parent)
      source = File.read(source_path)
      name = source[/^\s{4}name = "([a-z0-9-]+)";/, 1]
      if name.nil? && parent.start_with?('cluster/')
        suffix = source[/^\s{4}nameSuffix = "([a-z0-9-]+)";/, 1]
        common = File.read(File.join(root, 'tests/suite/cluster/common.nix'))
        name = "cluster-#{suffix}" if suffix && common.include?('name = "cluster-${nameSuffix}";')
      end
      raise Error, "cannot discover literal test name for #{parent}" unless name

      if source.match?(/^\s{4}testScripts = /)
        scripts = if source.match?(/^\s{4}testScripts = \{/)
                    source.split(/^\s{4}testScripts = \{/, 2).last.scan(/^\s{6}([a-z0-9-]+) = \{/).flatten
                  elsif source.match?(/testScripts = builtins\.mapAttrs\b/) && source.match?(/\) scripts;/)
                    block = source[/^\s{4}scripts = \{\n(.*?)^\s{4}\};/m, 1]
                    block ? block.scan(/^\s{6}([a-z0-9-]+) = \[/).flatten : []
                  elsif (declaration = source.match(/^\s{4}testScripts = pkgs\.lib\.genAttrs\s*\[(.*?)\]\s+[a-zA-Z_][a-zA-Z0-9_']*;\s*$/m))
                    list = declaration[1]
                    # Consume the entire literal list: expressions and interpolated
                    # strings cannot silently disappear from source discovery.
                    literals = list.scan(/"([a-z0-9-]+)"/).flatten
                    list.gsub(/"[a-z0-9-]+"/, '').strip.empty? ? literals : []
                  else
                    []
                  end
        raise Error, "empty or duplicate script declarations for #{parent}" if scripts.empty? || scripts.uniq != scripts

        scripts.each { |script| found["#{parent}##{script}"] = name }
      elsif source.match?(/^\s{4}testScript\s*=/) || name.start_with?('cluster-')
        found[parent] = name
      else
        raise Error, "cannot discover script form for #{parent}"
      end
    end
  end

  def resolve_source(parent)
    path = File.join(root, "tests/suite/#{parent}.nix")
    raise Error, "missing source parent #{parent}" unless File.file?(path)

    # A literal local wrapper keeps the public runner ID while its implementation
    # changes. Do not interpret arbitrary Nix imports or execute a dependency scan.
    target = File.read(path)[%r{\A\s*import \./([a-z0-9-]+\.nix)\s*\z}, 1]
    return path unless target

    implementation = File.join(File.dirname(path), target)
    raise Error, "missing wrapped source #{target}" unless File.file?(implementation)

    implementation
  end
end
