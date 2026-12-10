#!/usr/bin/env ruby
# frozen_string_literal: true

# Explicit affected qualification; see tests/README.md. Unknown paths fail rather
# than silently substituting a full run. The workflow owns cumulative diff-base
# provenance; this tool records the supplied base/head and the policy identity.
require 'optparse'
require 'yaml'
require_relative 'ci_inventory'

class CiTestSelector
  class Selection
    attr_reader :data

    def initialize(data)
      @data = data
    end

    def mode = data.fetch('mode')
    def filter = data.fetch('filter')
    def reason = data.fetch('reason')
    def tags = data.fetch('tags')
    def to_h = data
  end

  LOCAL_CHECKS = %w[selector inventory workflow mock-component http-log-protection].freeze

  FNMATCH_FLAGS = File::FNM_PATHNAME | File::FNM_DOTMATCH

  def self.default_config_path
    File.expand_path('../tests/ci-selection.yml', __dir__)
  end

  attr_reader :inventory, :policy_version

  def initialize(config_path: self.class.default_config_path, inventory: nil)
    @config = YAML.safe_load_file(config_path)
    @policy_version = @config.fetch('policy_version')
    unless @policy_version.is_a?(Integer) && @policy_version > 0
      raise CiInventory::Error, 'policy_version must be a positive semantic compatibility epoch'
    end

    @inventory = inventory || CiInventory.new(root: File.expand_path('..', File.dirname(config_path)))
    @skip_patterns = @config.fetch('skip')
    @skip_exceptions = @config.fetch('skip_except', [])
    @check_paths = @config.fetch('check_paths', {})
    @rules = @config.fetch('select')
    validate_rules!
  end

  def select(paths, mode: 'auto', base: nil, head: nil)
    raise CiInventory::Error, "unknown selection mode #{mode}" unless %w[auto full weekly].include?(mode)

    paths = normalize_paths(paths)
    matched = []
    unknown = []
    required = Set.new
    checks = Set.new
    if mode != 'auto'
      checks.merge(@check_paths.keys + @rules.flat_map { |rule| rule.fetch('checks', []) })
      return selection('full', inventory.ids, paths, matched, unknown, checks,
                       'exhaustive backend, mock and wire inventory', mode:, base:, head:)
    end

    paths.each do |path|
      next if match_any?(@skip_patterns, path) && !match_any?(@skip_exceptions, path)

      # A test-owned scenario selects its exact case, not its runtime domain.
      source_ids = path.start_with?('tests/suite/') && path.end_with?('.nix') ? inventory.ids_for_source(path) : []
      unless source_ids.empty?
        source_ids.each { |id| required.add(id) }
        matched << { 'path' => path, 'rule' => 'exact-scenario', 'ids' => source_ids }
        next
      end

      rules = @rules.select do |rule|
        match_any?(rule.fetch('paths'), path) && !match_any?(rule.fetch('except_paths', []), path)
      end
      if rules.empty?
        unknown << path
        next
      end

      rules.each do |rule|
        ids = resolve_rule(rule)
        ids.each { |id| required.add(id) }
        rule.fetch('checks', []).each { |check| checks.add(check) }
        matched << { 'path' => path, 'rule' => rule.fetch('id'), 'ids' => ids }
      end
      # Local check paths add requirements only after qualification.
      # A check prefix must never make unknown runtime code green.
      @check_paths.each { |check, patterns| checks.add(check) if match_any?(patterns, path) }
    end

    unless unknown.empty?
      return selection('error', required.to_a.sort, paths, matched, unknown, checks,
                       'unmapped paths require an explicit qualification rule; see tests/README.md', mode:, base:, head:)
    end
    if required.empty?
      reason = checks.empty? ? 'no integration-affecting changes' : 'covered by the named local checks'
      return selection('skip', [], paths, matched, unknown, checks, reason, mode:, base:, head:)
    end

    selection('selected', required.to_a.sort, paths, matched, unknown, checks,
              'affected cases selected; other exhaustive cases remain weekly', mode:, base:, head:)
  end

  def self.write_github_output(path, result)
    File.open(path, 'a') do |file|
      %w[mode filter reason policy_version policy_digest].each do |key|
        file.puts("#{key}=#{result.to_h.fetch(key)}")
      end
      file.puts("tags=#{result.tags.join(',')}")
      file.puts("count=#{result.to_h.fetch('required_ids').length}")
    end
  end

  private

  def normalize_paths(paths)
    paths.map do |path|
      value = path.to_s.delete_prefix('./')
      if value.empty? || value.start_with?('/') || value.split('/').include?('..') || value.match?(/[\r\n\0]/)
        raise CiInventory::Error, "invalid changed path #{value.inspect}"
      end

      value
    end.uniq.sort
  end

  def resolve_rule(rule)
    ids = Array(rule['cases']) + inventory.ids_for_operations(rule.fetch('operations', []))
    ids += inventory.core_ids if rule.fetch('core', false)
    ids += inventory.ids_for_layers(rule.fetch('layers', []))
    unknown = ids - inventory.ids
    raise CiInventory::Error, "rule #{rule.fetch('id')} has unknown cases: #{unknown.join(', ')}" unless unknown.empty?

    ids.uniq.sort
  end

  def validate_rules!
    unless @skip_patterns.is_a?(Array) && @rules.is_a?(Array) && !@rules.empty?
      raise CiInventory::Error, 'selection skip/select must be explicit arrays'
    end

    checks = @check_paths.keys + @rules.flat_map { |rule| rule.fetch('checks', []) }
    unknown = checks - LOCAL_CHECKS
    raise CiInventory::Error, "unknown local checks: #{unknown.join(', ')}" unless unknown.empty?

    names = []
    @rules.each do |rule|
      name = rule.fetch('id')
      raise CiInventory::Error, "invalid rule identity #{name.inspect}" unless CiInventory::NAME_PATTERN.match?(name)
      raise CiInventory::Error, "duplicate rule #{name}" if names.include?(name)
      raise CiInventory::Error, "empty paths for rule #{name}" unless rule.fetch('paths').is_a?(Array) && !rule.fetch('paths').empty?

      names << name
      if resolve_rule(rule).empty? && rule.fetch('checks', []).empty? && !rule.fetch('retired', false)
        raise CiInventory::Error, "rule #{name} has neither cases, checks nor a reviewed retirement"
      end
    end
  end

  def selection(mode, ids, paths, matched, unknown, checks, reason, **context)
    tags = ids.map { |id| inventory.exact_tag(id) }
    Selection.new({
      'schema_version' => 1, 'policy_version' => policy_version,
      'policy_digest' => inventory.policy_digest,
      'mode' => mode, 'requested_mode' => context.fetch(:mode),
      'base' => context.fetch(:base), 'head' => context.fetch(:head),
      'filter' => tags.map { |tag| "tag=#{tag}" }.join(' || '),
      'reason' => reason, 'tags' => tags, 'changed_paths' => paths,
      'matched_rules' => matched, 'unknown_paths' => unknown,
      'required_ids' => ids,
      'required_by_layer' => CiInventory::LAYERS.to_h { |layer| [layer, ids & inventory.ids_for_layers([layer])] },
      'local_checks' => checks.to_a.sort,
      'weekly_ids' => inventory.ids, 'deferred_ids' => inventory.ids - ids
    })
  end

  def match_any?(patterns, path)
    patterns.any? do |pattern|
      File.fnmatch?(pattern, path, FNMATCH_FLAGS) ||
        (pattern.end_with?('/**') && (path == pattern.delete_suffix('/**') || path.start_with?(pattern.delete_suffix('**'))))
    end
  end
end

if $0 == __FILE__
  begin
    options = { config_path: CiTestSelector.default_config_path, mode: 'auto' }
    OptionParser.new do |opts|
      opts.banner = 'Usage: select_ci_tests.rb [options]'
      opts.on('--config PATH') { |value| options[:config_path] = value }
      opts.on('--changed-files PATH', 'Newline or NUL-separated paths (include both sides of moves)') { |value| options[:changed_files] = value }
      opts.on('--mode MODE', %w[auto full weekly]) { |value| options[:mode] = value }
      opts.on('--base SHA') { |value| options[:base] = value }
      opts.on('--head SHA') { |value| options[:head] = value }
      opts.on('--json-output PATH') { |value| options[:json_output] = value }
      opts.on('--github-output PATH') { |value| options[:github_output] = value }
      opts.on('--policy-digest') { options[:policy_digest] = true }
      opts.on('--check-inventory') { options[:check_inventory] = true }
      opts.on('--inventory-json') { options[:inventory_json] = true }
    end.parse!
    selector = CiTestSelector.new(config_path: options.fetch(:config_path))
    if options[:policy_digest]
      puts selector.inventory.policy_digest
    else
      selector.inventory.check_source!
      if options[:check_inventory] || options[:inventory_json]
        puts JSON.pretty_generate(selector.inventory.to_h.merge('policy_version' => selector.policy_version))
      else
        input = options[:changed_files] ? File.binread(options[:changed_files]) : $stdin.read
        paths = input.split(input.include?("\0") ? "\0" : "\n").reject(&:empty?)
        result = selector.select(paths, **options.slice(:mode, :base, :head))
        json = JSON.pretty_generate(result.to_h)
        File.write(options[:json_output], "#{json}\n") if options[:json_output]
        CiTestSelector.write_github_output(options[:github_output], result) if options[:github_output]
        puts json
        exit 2 if result.mode == 'error'
      end
    end
  rescue CiInventory::Error, KeyError, Errno::ENOENT, Psych::Exception => e
    warn "CI qualification error: #{e.message}"
    exit 2
  end
end
