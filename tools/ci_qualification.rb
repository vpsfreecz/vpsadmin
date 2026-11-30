#!/usr/bin/env ruby
# frozen_string_literal: true

# GitHub receipts and exact native-runner accounting. See tests/README.md.
require 'digest'
require 'fileutils'
require 'json'
require 'open3'
require 'optparse'
require 'tempfile'
require 'time'
require_relative 'ci_inventory'
require_relative 'select_ci_tests'

module CiQualification
  class Error < StandardError; end

  LOCAL_CHECKS = CiTestSelector::LOCAL_CHECKS

  module_function

  def command(*argv)
    out, err, status = Open3.capture3(*argv)
    raise Error, "#{argv.first} failed: #{err.lines.first.to_s.strip}" unless status.success?

    out
  end

  def write_json(path, value)
    FileUtils.mkdir_p(File.dirname(path))
    Tempfile.create(['receipt-', '.tmp'], File.dirname(path)) do |file|
      file.write(JSON.pretty_generate(value))
      file.write("\n")
      file.close
      File.rename(file.path, path)
    end
  end

  def ids(value, label)
    unless value.is_a?(Array) && value.all? { |id| id.is_a?(String) && CiInventory::ID_PATTERN.match?(id) }
      raise Error, "invalid #{label} identities"
    end
    raise Error, "duplicate #{label} identities" unless value.uniq.length == value.length

    value.sort
  end

  def same_ids!(expected, actual, label)
    expected = ids(expected, "expected #{label}")
    actual = ids(actual, label)
    return if expected == actual

    raise Error, "#{label}: missing #{(expected - actual).join(', ')}; unexpected #{(actual - expected).join(', ')}"
  end

  def policy_digest_at(revision)
    digest = Digest::SHA256.new
    CiInventory::POLICY_FILES.each do |path|
      digest << path << "\0" << command('git', 'show', "#{revision}:#{path}") << "\0"
    end
    digest.hexdigest
  end

  def source(head)
    raise Error, 'checkout does not match selected head' unless command('git', 'rev-parse', 'HEAD').strip == head

    command('git', 'diff', '--exit-code', 'HEAD', '--')
    {
      'head' => head,
      'tree' => command('git', 'rev-parse', "#{head}^{tree}").strip,
      'flake_lock_sha256' => Digest::SHA256.file('flake.lock').hexdigest,
      'clean' => true
    }
  end

  def prepare(selection, selected, inventory, repository:, run:, source:)
    raise Error, 'unsupported selector schema' unless selection.fetch('schema_version') == 1
    raise Error, 'selection is not executable' unless %w[selected skip full].include?(selection.fetch('mode'))
    raise Error, 'selector head differs from source' unless selection.fetch('head') == source.fetch('head')
    raise Error, 'invalid policy epoch' unless selection.fetch('policy_version').is_a?(Integer) && selection['policy_version'] > 0

    checks = selection.fetch('local_checks')
    unless checks.is_a?(Array) && checks.uniq == checks && (checks - LOCAL_CHECKS).empty?
      raise Error, 'invalid local qualification checks'
    end

    required = ids(selection.fetch('required_ids'), 'required')
    same_ids!(required, selected, 'runner selection')
    same_ids!(selection.fetch('weekly_ids'), inventory, 'runner inventory')
    if selection['mode'] != 'skip' && required.empty?
      raise Error, 'non-skipped selection resolved to zero scripts'
    end

    raise Error, 'skip selection has native obligations' if selection['mode'] == 'skip' && !required.empty?

    same_ids!(inventory, required, 'exhaustive selection') if selection['mode'] == 'full'

    {
      'schema_version' => 1, 'kind' => 'ci-qualification',
      'repository' => repository, 'run' => run, 'source' => source,
      'head' => selection.fetch('head'), 'base' => selection['base'],
      'policy_version' => selection.fetch('policy_version'),
      'policy_digest' => selection.fetch('policy_digest'),
      'mode' => selection.fetch('mode'), 'required_ids' => required,
      'weekly_ids' => ids(inventory, 'inventory'),
      'deferred_ids' => selection.fetch('deferred_ids'),
      'selection' => selection, 'qualified' => false,
      'local_checks' => selection.fetch('local_checks'),
      'created_at' => Time.now.utc.iso8601
    }
  end

  def run_context
    {
      'id' => ENV.fetch('GITHUB_RUN_ID'), 'attempt' => ENV.fetch('GITHUB_RUN_ATTEMPT'),
      'event' => ENV.fetch('GITHUB_EVENT_NAME'), 'branch' => ENV.fetch('GITHUB_REF_NAME'),
      'ref' => ENV.fetch('GITHUB_REF'), 'workflow_ref' => ENV.fetch('GITHUB_WORKFLOW_REF'),
      'workflow_sha' => ENV.fetch('GITHUB_WORKFLOW_SHA'),
      'inputs' => JSON.parse(ENV.fetch('CI_WORKFLOW_INPUTS', 'null')) || {}
    }
  end

  def json_digest(value)
    Digest::SHA256.hexdigest(JSON.generate(value))
  end

  def producer_context(kind, selection, inventory, repository:, run:, source:)
    prefix = kind == 'selection' ? 'ci-selection' : 'ci-evidence'
    {
      'schema_version' => 1, 'kind' => kind, 'repository' => repository, 'run' => run, 'source' => source,
      'artifact_name' => "#{prefix}-#{run.fetch('id')}-#{run.fetch('attempt')}",
      'policy_version' => selection.fetch('policy_version'), 'policy_digest' => selection.fetch('policy_digest'),
      'selection_sha256' => json_digest(selection), 'inventory_sha256' => json_digest(inventory)
    }
  end

  def producer_reference!(context, producer, kind, selection, inventory, repository:, run:, source:)
    raise Error, "#{kind} producer did not succeed" unless producer.fetch('result') == 'success'

    outputs = producer.fetch('outputs')
    id = outputs.fetch('artifact_id')
    attempt = outputs.fetch('origin_attempt')
    unless id.is_a?(String) && /\A[1-9][0-9]*\z/.match?(id) &&
           attempt.is_a?(String) && /\A[1-9][0-9]*\z/.match?(attempt) &&
           (1..Integer(run.fetch('attempt'))).cover?(Integer(attempt))
      raise Error, "invalid #{kind} artifact identity or origin attempt"
    end

    origin = run.merge('attempt' => attempt)
    expected = producer_context(kind, selection, inventory, repository:, run: origin, source:)
    raise Error, "#{kind} producer context differs from current inputs" unless context == expected
    raise Error, "#{kind} artifact name differs from producer output" unless outputs.fetch('artifact_name') == expected.fetch('artifact_name')

    { 'artifact_id' => id, 'artifact_name' => expected.fetch('artifact_name'), 'origin_attempt' => attempt }
  end

  def read_json(directory, name)
    JSON.parse(File.read(File.join(directory, name)))
  end

  def validate_selection(directory, needs, repository:, run:, source:, inventory:)
    selection = read_json(directory, 'selection.json')
    actual_inventory = read_json(directory, 'inventory.json')
    raise Error, 'selection inventory differs from current source' unless actual_inventory == inventory
    unless selection.fetch('policy_digest') == inventory.fetch('policy_digest') &&
           selection.fetch('policy_version') == inventory.fetch('policy_version') &&
           selection.fetch('head') == source.fetch('head')
      raise Error, 'selection policy or source differs from current checkout'
    end

    same_ids!(inventory.fetch('ids'), selection.fetch('weekly_ids'), 'selection inventory')
    proof = read_json(directory, 'selection-context.json')
    producer = needs.fetch('select')
    reference = producer_reference!(proof, producer, 'selection', selection, inventory, repository:, run:, source:)
    outputs = producer.fetch('outputs')
    scope = { 'mode' => selection.fetch('mode'), 'filter' => selection.fetch('filter'),
              'count' => selection.fetch('required_ids').length.to_s, 'base' => selection['base'].to_s }
    scope_matches = scope.all? do |name, value|
      actual = value == '' && %w[base filter].include?(name) ? outputs.fetch(name, '') : outputs.fetch(name)
      actual == value
    end
    unless scope_matches &&
           JSON.parse(outputs.fetch('checks')) == selection.fetch('local_checks')
      raise Error, 'retained selector outputs differ from selection artifact'
    end

    [selection, reference, proof]
  end

  def native_records(directory, log: File.join(File.dirname(directory), 'test.log'))
    records = Dir.glob(File.join(directory, 'events/*.json')).map { |path| JSON.parse(File.read(path)) }
    input_hashes = Dir.glob(File.join(directory, 'inputs/*.json')).map { |path| Digest::SHA256.file(path).hexdigest }
    unless records.select { |record| record['kind'] == 'script' }.all? { |record| input_hashes.include?(record.dig('input', 'sha256')) }
      records << { 'kind' => 'capture_error', 'error' => 'evaluated input bytes are missing or do not match captured receipts' }
    end
    if File.file?(log) && File.foreach(log).any? { |line| line.include?('CI_RESULT_CAPTURE_ERROR:') }
      records << { 'kind' => 'capture_error', 'error' => 'result capture failed; inspect test.log' }
    end
    records
  end

  def final_receipt(selection_directory, native_directory, needs, repository:, run:, source:, inventory:)
    selection, reference, proof = validate_selection(selection_directory, needs, repository:, run:, source:, inventory:)
    origins = { 'selection' => reference }
    contexts = { 'selection' => proof }
    records = []
    outcome = 'success'
    exit_code = 0
    selected = []
    if selection.fetch('required_ids').any?
      native = read_json(native_directory, 'qualification.json')
      native_context = native.fetch('producer_context')
      origins['native'] = producer_reference!(native_context, needs.fetch('integration'), 'native', selection, inventory,
                                              repository:, run:, source:)
      contexts['native'] = native_context
      unless read_json(native_directory, 'selection.json') == selection &&
             read_json(native_directory, 'inventory.json') == inventory &&
             read_json(native_directory, 'selection-context.json') == proof &&
             native.fetch('selection') == selection && native.fetch('source') == source &&
             native.fetch('run') == native_context.fetch('run') && native.fetch('repository') == repository &&
             native.fetch('producer_origins').fetch('selection') == reference
        raise Error, 'native producer does not match the selected inputs and origin'
      end

      selected = File.readlines(File.join(native_directory, 'selected-tests.txt'), chomp: true)
      same_ids!(inventory.fetch('ids'), File.readlines(File.join(native_directory, 'weekly-tests.txt'), chomp: true), 'native inventory')
      records = native_records(File.join(native_directory, 'results'))
      outcome = native.fetch('runner').fetch('outcome')
      exit_code = native.fetch('runner').fetch('exit_code')
    end
    receipt = prepare(selection, selected, inventory.fetch('ids'), repository:, run:, source:)
    result = account(receipt, records, runner_outcome: outcome, runner_exit: exit_code,
                                       local_checks: needs.fetch('select').fetch('result'))
    result.merge('producer_origins' => origins, 'producer_contexts' => contexts)
  end

  def current_inventory
    selector = CiTestSelector.new
    selector.inventory.check_source!
    selector.inventory.to_h.merge('policy_version' => selector.policy_version)
  end

  def native_expected?(result)
    success = result.fetch('success')
    expected = result.fetch('expected_to_succeed')
    return false unless [true, false].include?(success) && [true, false].include?(expected)

    result.fetch('expected_result') == true && success == expected &&
      result.fetch('elapsed_time').is_a?(Numeric) && result['elapsed_time'] >= 0
  end

  # Each emitted script has an attempt number. A retry is another attempt, not
  # duplicate execution within one attempt. Parent final results remain required.
  def account(receipt, records, runner_outcome:, runner_exit:, local_checks: nil, defer_final: false)
    required = ids(receipt.fetch('required_ids'), 'required')
    scripts = records.select { |r| r.fetch('kind') == 'script' }
    parents = records.select { |r| r.fetch('kind') == 'parent' }
    errors = records.select { |r| r.fetch('kind') == 'capture_error' }.map { |r| r.fetch('error') }
    unexpected = records.reject { |r| %w[script parent capture_error].include?(r.fetch('kind')) }
    errors << 'unknown result record kind' unless unexpected.empty?
    errors << 'duplicate script attempt' unless scripts.map { |r| [r.fetch('id'), r.fetch('attempt')] }.uniq.length == scripts.length
    errors << 'duplicate parent final result' unless parents.map { |r| r.fetch('id') }.uniq.length == parents.length
    errors << 'unexpected script result' unless (scripts.map { |r| r.fetch('id') } - required).empty?

    required_parents = required.map { |id| id.split('#', 2).first }.uniq.sort
    errors << 'missing or unexpected parent final result' unless parents.map { |r| r.fetch('id') }.sort == required_parents
    latest = scripts.group_by { |r| r.fetch('id') }.transform_values do |attempts|
      attempts.max_by { |r| Integer(r.fetch('attempt')) }
    end
    errors << 'missing required script result' unless latest.keys.sort == required
    errors << 'invalid script attempt' unless scripts.all? { |r| r['attempt'].is_a?(Integer) && r['attempt'] >= 0 }
    unless scripts.all? { |r| r.dig('input', 'sha256').is_a?(String) && /\A[0-9a-f]{64}\z/.match?(r.dig('input', 'sha256')) }
      errors << 'missing evaluated script input receipt'
    end
    errors << 'unexpected or incomplete script outcome' unless latest.values.all? { |r| native_expected?(r.fetch('result')) }

    parents.each do |parent|
      result = parent.fetch('result')
      unless result.fetch('test') == parent.fetch('id') && result['kernel_failure'] == false && native_expected?(result)
        errors << "unexpected parent outcome: #{parent['id']}"
      end
      children = result.fetch('script_results').map do |child|
        id = required.include?(parent['id']) ? parent['id'] : "#{parent['id']}##{child.fetch('script')}"
        errors << "parent/script outcome mismatch: #{id}" unless latest[id] && latest[id]['result'] == child
        id
      end
      expected = required.select { |id| id.split('#', 2).first == parent['id'] }
      errors << "parent script inventory mismatch: #{parent['id']}" unless children.sort == expected
    end
    errors << 'runner did not finish successfully' unless runner_outcome == 'success' && runner_exit == 0
    native_complete = errors.empty?
    checks = receipt.fetch('local_checks')
    unless checks.is_a?(Array) && checks.uniq == checks && (checks - LOCAL_CHECKS).empty?
      errors << 'invalid local qualification checks'
    end
    unless defer_final || local_checks == 'success'
      errors << 'local qualification checks did not succeed'
    end
    receipt.merge(
      'qualified' => errors.empty? && !defer_final, 'native_complete' => native_complete, 'errors' => errors.uniq,
      'completed_at' => Time.now.utc.iso8601,
      'runner' => { 'outcome' => runner_outcome, 'exit_code' => runner_exit },
      'script_results' => scripts, 'parent_results' => parents,
      'local_checks_result' => local_checks,
      'expected_failures' => latest.values.select { |r| r.dig('result', 'expected_to_succeed') == false && native_expected?(r.fetch('result')) }
                                   .map { |r| r.fetch('id') }.sort
    )
  end

  def baseline_valid?(receipt, run, repository:, epoch:, ancestor:, provenance:)
    return false unless run['status'] == 'completed' && run['conclusion'] == 'success'
    return false unless receipt['schema_version'] == 1 && receipt['kind'] == 'ci-qualification'
    return false unless receipt['repository'] == repository && receipt['head'] == run['head_sha']
    return false unless receipt.dig('run', 'id').to_s == run['id'].to_s
    return false unless receipt.dig('run', 'attempt').to_i == run['run_attempt'].to_i
    return false unless receipt['policy_version'] == epoch && receipt.dig('source', 'clean') == true
    return false unless receipt['qualified'] == true && receipt.fetch('errors').empty?
    return false unless ancestor.call(receipt['head']) && provenance.call(receipt)

    # Recompute completeness instead of trusting a successful artifact upload.
    reconstructed = account(receipt, receipt.fetch('script_results') + receipt.fetch('parent_results'),
                            runner_outcome: receipt.dig('runner', 'outcome'), runner_exit: receipt.dig('runner', 'exit_code'),
                            local_checks: receipt['local_checks_result'])
    reconstructed.fetch('qualified')
  rescue KeyError, TypeError, ArgumentError, Error
    false
  end

  class Github
    def initialize(repository)
      @repository = repository
    end

    def runs(branch)
      JSON.parse(CiQualification.command('gh', 'api', '--method', 'GET',
                                         "repos/#{@repository}/actions/workflows/ci.yml/runs",
                                         '-f', "branch=#{branch}", '-f', 'status=success', '-f', 'per_page=100')).fetch('workflow_runs')
    end

    def receipt(run)
      artifacts = JSON.parse(CiQualification.command('gh', 'api',
                                                     "repos/#{@repository}/actions/runs/#{run.fetch('id')}/artifacts?per_page=100"))
      name = "ci-qualification-#{run.fetch('id')}-#{run.fetch('run_attempt')}"
      matches = artifacts.fetch('artifacts').select { |a| a['name'] == name && !a['expired'] }
      return unless matches.length == 1 && matches.first.fetch('size_in_bytes') <= 4 * 1024 * 1024

      Tempfile.create(['qualification-', '.zip']) do |file|
        file.binmode
        file.write(CiQualification.command('gh', 'api', "repos/#{@repository}/actions/artifacts/#{matches.first.fetch('id')}/zip"))
        file.flush
        JSON.parse(CiQualification.command('unzip', '-p', file.path, 'qualification.json'))
      end
    rescue JSON::ParserError
      nil
    end
  end

  def find_baseline(github:, repository:, branch:, default_branch:, head:, epoch:)
    ancestor = lambda do |candidate|
      _out, _err, status = Open3.capture3('git', 'merge-base', '--is-ancestor', candidate, head)
      status.success?
    end
    provenance = lambda do |receipt|
      revision = receipt.fetch('head')
      receipt.dig('source', 'head') == revision &&
        receipt.dig('source', 'tree') == command('git', 'rev-parse', "#{revision}^{tree}").strip &&
        receipt.dig('source', 'flake_lock_sha256') == Digest::SHA256.hexdigest(command('git', 'show', "#{revision}:flake.lock")) &&
        receipt['policy_digest'] == policy_digest_at(revision)
    end
    candidates = [branch, default_branch].uniq.flat_map { |name| github.runs(name) }.uniq { |run| run.fetch('id') }
    positions = candidates.empty? ? {} : command('git', 'rev-list', '--topo-order', head).lines.map(&:strip).each_with_index.to_h
    candidates.select { |run| positions.has_key?(run['head_sha']) }.sort_by { |run| positions.fetch(run['head_sha']) }.each do |run|
      receipt = github.receipt(run)
      next unless receipt && baseline_valid?(receipt, run, repository:, epoch:, ancestor:, provenance:)

      return { 'head' => receipt.fetch('head'), 'run_id' => run.fetch('id'), 'run_attempt' => run.fetch('run_attempt'),
               'policy_version' => epoch, 'policy_digest' => receipt.fetch('policy_digest') }
    end
    raise Error, 'No compatible qualifying ancestor in the newest 100 successful branch/default runs. Run an explicit manual full bootstrap; do not guess a diff base.'
  end

  def cli(argv)
    action = argv.shift
    options = {}
    OptionParser.new do |parser|
      %w[selection selected inventory receipt results output repository branch default-branch head policy-version runner-outcome runner-exit needs local-checks selection-directory native-directory].each do |name|
        parser.on("--#{name} VALUE") { |value| options[name] = value }
      end
    end.parse!(argv)
    case action
    when 'baseline'
      baseline = find_baseline(github: Github.new(options.fetch('repository')), repository: options.fetch('repository'),
                               branch: options.fetch('branch'), default_branch: options.fetch('default-branch'),
                               head: options.fetch('head'), epoch: Integer(options.fetch('policy-version')))
      write_json(options.fetch('output'), baseline)
    when 'selection-context'
      directory = options.fetch('selection-directory')
      selection = read_json(directory, 'selection.json')
      inventory = read_json(directory, 'inventory.json')
      write_json(File.join(directory, 'selection-context.json'),
                 producer_context('selection', selection, inventory, repository: ENV.fetch('GITHUB_REPOSITORY'),
                                                                     run: run_context, source: source(selection.fetch('head'))))
    when 'final'
      needs = JSON.parse(File.read(options.fetch('needs')))
      result = final_receipt(options.fetch('selection-directory'), options['native-directory'], needs,
                             repository: ENV.fetch('GITHUB_REPOSITORY'), run: run_context,
                             source: source(ENV.fetch('GITHUB_SHA')), inventory: current_inventory)
      write_json(options.fetch('output'), result)
      return result.fetch('qualified') ? 0 : 1
    when 'prepare'
      selection = JSON.parse(File.read(options.fetch('selection')))
      directory = File.dirname(options.fetch('selection'))
      repository = ENV.fetch('GITHUB_REPOSITORY')
      run = run_context
      current_source = source(selection.fetch('head'))
      inventory = current_inventory
      _selection, origin, = validate_selection(directory, JSON.parse(ENV.fetch('NEEDS_JSON')),
                                               repository:, run:, source: current_source, inventory:)
      receipt = prepare(selection, File.readlines(options.fetch('selected'), chomp: true),
                        File.readlines(options.fetch('inventory'), chomp: true),
                        repository:, run:, source: current_source)
      receipt['producer_context'] = producer_context('native', selection, inventory, repository:, run:, source: current_source)
      receipt['producer_origins'] = { 'selection' => origin }
      write_json(options.fetch('output'), receipt)
    when 'account', 'account-native'
      receipt = JSON.parse(File.read(options.fetch('receipt')))
      records = native_records(options.fetch('results'), log: File.join(File.dirname(options.fetch('receipt')), 'test.log'))
      result = account(receipt, records, runner_outcome: options.fetch('runner-outcome'),
                                         runner_exit: options['runner-exit'] && Integer(options['runner-exit']),
                                         local_checks: options['local-checks'], defer_final: action == 'account-native')
      write_json(options.fetch('output'), result)
      puts JSON.pretty_generate(result.slice('qualified', 'errors', 'required_ids', 'expected_failures'))
      success_key = action == 'account-native' ? 'native_complete' : 'qualified'
      return result.fetch(success_key) ? 0 : 1
    else
      raise Error, 'expected baseline, selection-context, prepare, final or account'
    end
    0
  rescue Error, KeyError, JSON::ParserError, ArgumentError, TypeError, Errno::ENOENT => e
    warn "CI qualification: #{e.message}"
    2
  end
end

exit CiQualification.cli(ARGV) if $0 == __FILE__
