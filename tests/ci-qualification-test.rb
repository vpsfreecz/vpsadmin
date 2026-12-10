#!/usr/bin/env ruby
# frozen_string_literal: true

require 'minitest/autorun'
require 'tmpdir'
require 'yaml'
require_relative '../tools/ci_qualification'

class CiQualificationTest < Minitest::Test
  def native(script: 'main', success: true, expected: true, elapsed: 1)
    { 'type' => 'script', 'script' => script, 'success' => success,
      'expected_to_succeed' => expected, 'expected_result' => success == expected,
      'elapsed_time' => elapsed }
  end

  def records(id = 'services-up', success: true, expected: true, attempt: 0)
    script = native(script: id.split('#', 2).last, success:, expected:)
    parent = id.split('#', 2).first
    [
      { 'kind' => 'script', 'id' => id, 'attempt' => attempt, 'result' => script, 'input' => { 'sha256' => 'e' * 64 } },
      { 'kind' => 'parent', 'id' => parent,
        'result' => { 'type' => 'test', 'test' => parent, 'success' => success,
                      'expected_to_succeed' => expected, 'expected_result' => success == expected,
                      'elapsed_time' => 2, 'kernel_failure' => false, 'script_results' => [script] } }
    ]
  end

  def selection(mode: 'selected', required: ['services-up'])
    { 'schema_version' => 1, 'mode' => mode, 'head' => 'a' * 40, 'base' => 'b' * 40,
      'policy_version' => 2, 'policy_digest' => 'c' * 64, 'local_checks' => [], 'required_ids' => required,
      'weekly_ids' => ['services-up', 'webui#auth'], 'deferred_ids' => ['webui#auth'] }
  end

  def receipt(mode: 'selected', required: ['services-up'])
    CiQualification.prepare(selection(mode:, required:), required, ['services-up', 'webui#auth'],
                            repository: 'vpsfreecz/vpsadmin',
                            run: { 'id' => '123', 'attempt' => '1' },
                            source: { 'head' => 'a' * 40, 'clean' => true })
  end

  def account(items, required: ['services-up'], outcome: 'success', exit_code: 0)
    CiQualification.account(receipt(required:), items, runner_outcome: outcome, runner_exit: exit_code, local_checks: 'success')
  end

  def test_complete_passing_results_qualify_without_a_duration_gate
    items = records
    items.each { |r| r['result']['elapsed_time'] = 90_000 }
    assert account(items).fetch('qualified')
  end

  def test_expected_failure_is_accounted_and_explicitly_disclosed
    result = account(records(success: false, expected: false))
    assert result.fetch('qualified')
    assert_equal ['services-up'], result.fetch('expected_failures')
  end

  def test_actual_failure_does_not_qualify
    refute account(records(success: false)).fetch('qualified')
  end

  def test_local_checks_must_succeed_before_baseline_can_advance
    proof = receipt.merge('local_checks' => %w[selector inventory])
    [nil, 'skipped', 'cancelled', 'failure'].each do |outcome|
      result = CiQualification.account(proof, records, runner_outcome: 'success', runner_exit: 0, local_checks: outcome)
      refute result.fetch('qualified'), outcome.inspect
      assert result.fetch('native_complete')
    end
    assert CiQualification.account(proof, records, runner_outcome: 'success', runner_exit: 0, local_checks: 'success').fetch('qualified')
    refute CiQualification.account(proof.merge('local_checks' => ['api-specs']), records,
                                   runner_outcome: 'success', runner_exit: 0, local_checks: 'success').fetch('qualified')
  end

  def test_http_fixture_local_check_is_required_even_without_native_cases
    proof = receipt(mode: 'skip', required: []).merge('local_checks' => ['http-log-protection'])
    [nil, 'skipped', 'cancelled', 'failure'].each do |outcome|
      refute CiQualification.account(proof, [], runner_outcome: 'success', runner_exit: 0,
                                                local_checks: outcome).fetch('qualified')
    end
    assert CiQualification.account(proof, [], runner_outcome: 'success', runner_exit: 0,
                                              local_checks: 'success').fetch('qualified')
  end

  def test_local_check_declarations_are_finite_unique_and_required
    [nil, ['api-specs'], %w[selector selector]].each do |checks|
      value = selection.merge('local_checks' => checks)
      assert_raises(CiQualification::Error) do
        CiQualification.prepare(value, ['services-up'], value.fetch('weekly_ids'),
                                repository: '', run: {}, source: { 'head' => value.fetch('head') })
      end
    end
  end

  def test_native_stage_defers_final_producer_and_local_check_validation
    result = CiQualification.account(receipt, records, runner_outcome: 'success', runner_exit: 0, defer_final: true)
    refute result.fetch('qualified')
    assert result.fetch('native_complete')
    refute result.has_key?('component_results')
  end

  def test_missing_input_receipt_does_not_qualify
    items = records
    items.first.delete('input')
    refute account(items).fetch('qualified')
  end

  def test_epoch_one_mixed_scope_receipt_cannot_be_an_epoch_two_baseline
    proof = account(records).merge('policy_version' => 1)
    run = { 'id' => 123, 'run_attempt' => 1, 'head_sha' => 'a' * 40, 'status' => 'completed', 'conclusion' => 'success' }
    refute CiQualification.baseline_valid?(proof, run, repository: 'vpsfreecz/vpsadmin', epoch: 2,
                                                       ancestor: ->(_) { true }, provenance: ->(_) { true })
  end

  def test_workflow_graph_keeps_components_independent
    directory = File.expand_path('../.github/workflows', __dir__)
    workflow = YAML.load_file(File.join(directory, 'ci.yml'), aliases: true)
    jobs = workflow.fetch('jobs')
    assert_equal %w[integration qualification select], jobs.keys.sort
    assert_equal %w[select integration], jobs.fetch('qualification').fetch('needs')
    %w[api-specs api-migration-specs webui-phpunit client-specs console-router-specs
       download-mounter-specs libnodectld-specs rubocop].each do |name|
      standalone = YAML.load_file(File.join(directory, "#{name}.yml"), aliases: true)
      events = standalone.fetch('on') { standalone.fetch(true) }
      refute events.has_key?('workflow_call'), name
      %w[push pull_request workflow_dispatch].each { |event| assert events.has_key?(event), name }
      if name == 'rubocop'
        refute standalone.has_key?('concurrency')
      else
        assert standalone.fetch('concurrency').fetch('cancel-in-progress'), name
      end
    end
    migration = YAML.load_file(File.join(directory, 'api-migration-specs.yml'), aliases: true)
    assert (migration['on'] || migration[true]).has_key?('schedule')
    refute workflow.fetch('concurrency').fetch('cancel-in-progress')
  end

  def test_event_inputs_and_mock_component_commands_match_the_qualification_contract
    directory = File.expand_path('../.github/workflows', __dir__)
    workflow = YAML.load_file(File.join(directory, 'ci.yml'), aliases: true)
    events = workflow.fetch('on') { workflow.fetch(true) }
    assert events.has_key?('push')
    refute events.has_key?('pull_request')
    jobs = workflow.fetch('jobs')
    local_steps = jobs.fetch('select').fetch('steps')
    command = local_steps.find { |step| step['name'] == 'Run local qualification checks' }.fetch('run')
    %w[mock-api mock-session mock-auth].each do |name|
      assert_includes command, "$prepared_suite/lib/#{name}.test.cjs"
    end
    assert_equal 1, command.scan(/\bnix\s+build\b[^\n;]*\.#webui-prepared-suite\b/).length
    assert_match(/prepared_suite=["']?\$\(/, command)
    assert_includes command, 'VPSADMIN_WEBUI_AUTH_SOURCE_ROOT="$prepared_suite/product-source"'
  end

  def with_retry_fixture(selection_attempt: 1, native_attempt: 1, current_attempt: 2, zero: false, full: false)
    Dir.mktmpdir do |directory|
      run = { 'id' => '123', 'attempt' => current_attempt.to_s, 'event' => 'workflow_dispatch',
              'branch' => 'feature', 'ref' => 'refs/heads/feature', 'workflow_ref' => 'vpsfreecz/vpsadmin/.github/workflows/ci.yml@refs/heads/feature',
              'workflow_sha' => 'a' * 40, 'inputs' => { 'mode' => 'full', 'stop_on_failure' => 'false' } }
      source = { 'head' => 'a' * 40, 'tree' => 'b' * 40, 'flake_lock_sha256' => 'f' * 64, 'clean' => true }
      value = selection(mode: zero ? 'skip' : 'selected', required: zero ? [] : ['services-up'])
              .merge('filter' => zero ? '' : 'tag=ci-case-services-up', 'local_checks' => %w[selector],
                     'changed_paths' => ['api/example.rb'])
      value.merge!('mode' => 'full', 'base' => '', 'weekly_ids' => value.fetch('required_ids'), 'deferred_ids' => []) if full
      inventory = { 'ids' => value.fetch('weekly_ids'), 'policy_version' => 2, 'policy_digest' => 'c' * 64 }
      repository = 'vpsfreecz/vpsadmin'
      select_directory = File.join(directory, 'selection')
      native_directory = File.join(directory, 'native')
      context = CiQualification.producer_context('selection', value, inventory, repository:,
                                                                                run: run.merge('attempt' => selection_attempt.to_s), source:)
      select_outputs = { 'artifact_id' => '101', 'artifact_name' => context.fetch('artifact_name'),
                         'origin_attempt' => selection_attempt.to_s, 'mode' => value.fetch('mode'),
                         'filter' => value.fetch('filter'), 'count' => value.fetch('required_ids').length.to_s,
                         'base' => value.fetch('base'), 'checks' => JSON.generate(value.fetch('local_checks')) }
      needs = { 'select' => { 'result' => 'success', 'outputs' => select_outputs } }
      payloads = { 'selection.json' => value, 'inventory.json' => inventory, 'selection-context.json' => context }
      payloads.each { |name, payload| CiQualification.write_json(File.join(select_directory, name), payload) }
      unless zero
        payloads.each { |name, payload| CiQualification.write_json(File.join(native_directory, name), payload) }
        input = JSON.generate('evaluated' => true)
        input_path = File.join(native_directory, 'results/inputs/services-up.json')
        FileUtils.mkdir_p(File.dirname(input_path))
        File.write(input_path, input)
        events = records
        events.first['input']['sha256'] = Digest::SHA256.hexdigest(input)
        events.each_with_index { |event, index| CiQualification.write_json(File.join(native_directory, "results/events/#{index}.json"), event) }
        native_run = run.merge('attempt' => native_attempt.to_s)
        native = CiQualification.prepare(value, value.fetch('required_ids'), inventory.fetch('ids'), repository:, run: native_run, source:)
        native['producer_context'] = CiQualification.producer_context('native', value, inventory, repository:, run: native_run, source:)
        native['producer_origins'] = { 'selection' => select_outputs.slice('artifact_id', 'artifact_name', 'origin_attempt') }
        native = CiQualification.account(native, events, runner_outcome: 'success', runner_exit: 0, defer_final: true)
        CiQualification.write_json(File.join(native_directory, 'qualification.json'), native)
        File.write(File.join(native_directory, 'selected-tests.txt'), "services-up\n")
        File.write(File.join(native_directory, 'weekly-tests.txt'), "#{inventory.fetch('ids').join("\n")}\n")
        needs['integration'] = { 'result' => 'success', 'outputs' => { 'artifact_id' => '202',
                                                                       'artifact_name' => native.fetch('producer_context').fetch('artifact_name'), 'origin_attempt' => native_attempt.to_s } }
      end
      yield({ selection_directory: select_directory, native_directory:, needs:, repository:, run:, source:, inventory: })
    end
  end

  def final_retry(fixture)
    CiQualification.final_receipt(fixture.fetch(:selection_directory), fixture.fetch(:native_directory), fixture.fetch(:needs),
                                  **fixture.slice(:repository, :run, :source, :inventory))
  end

  def change_json(directory, filename)
    value = JSON.parse(File.read(File.join(directory, filename)))
    yield value
    CiQualification.write_json(File.join(directory, filename), value)
  end

  def test_successful_same_run_producers_survive_aggregate_only_retries
    [2, 3].each do |attempt|
      with_retry_fixture(current_attempt: attempt) do |fixture|
        result = final_retry(fixture)
        assert result.fetch('qualified')
        assert_equal attempt.to_s, result.dig('run', 'attempt')
        assert_equal '1', result.dig('producer_origins', 'selection', 'origin_attempt')
        assert_equal '1', result.dig('producer_contexts', 'native', 'run', 'attempt')
        run = { 'id' => 123, 'run_attempt' => attempt, 'head_sha' => 'a' * 40, 'status' => 'completed', 'conclusion' => 'success' }
        assert CiQualification.baseline_valid?(result, run, repository: 'vpsfreecz/vpsadmin', epoch: 2,
                                                            ancestor: ->(_) { true }, provenance: ->(_) { true })
      end
    end
    with_retry_fixture(native_attempt: 2) do |fixture|
      result = final_retry(fixture)
      assert result.fetch('qualified')
      assert_equal '1', result.dig('producer_origins', 'selection', 'origin_attempt')
      assert_equal '2', result.dig('producer_origins', 'native', 'origin_attempt')
    end
    with_retry_fixture(zero: true) do |fixture|
      result = final_retry(fixture)
      assert result.fetch('qualified')
      assert_equal ['selection'], result.fetch('producer_origins').keys
    end
  end

  def test_reuse_rejects_wrong_source_context_policy_selection_and_producer_outputs
    mutations = [
      ->(f) { f[:repository] = 'other/repository' },
      ->(f) { f[:run]['id'] = '456' },
      ->(f) { f[:run]['event'] = 'push' },
      ->(f) { f[:run]['ref'] = 'refs/heads/other' },
      ->(f) { f[:run]['workflow_ref'] = 'other/workflow' },
      ->(f) { f[:run]['workflow_sha'] = 'd' * 40 },
      ->(f) { f[:run]['inputs']['mode'] = 'auto' },
      ->(f) { f[:source]['head'] = 'd' * 40 },
      ->(f) { f[:source]['tree'] = 'd' * 40 },
      ->(f) { f[:source]['flake_lock_sha256'] = 'd' * 64 },
      ->(f) { f[:inventory]['policy_digest'] = 'd' * 64 },
      ->(f) { f[:inventory]['policy_version'] = 1 },
      ->(f) { f[:needs]['select']['outputs'].delete('artifact_id') },
      ->(f) { f[:needs]['select']['outputs']['artifact_id'] = '101,102' },
      ->(f) { f[:needs]['select']['outputs']['artifact_name'] = 'ci-selection-other' },
      ->(f) { f[:needs]['select']['outputs']['origin_attempt'] = '3' },
      ->(f) { f[:needs]['integration']['outputs']['origin_attempt'] = '2' },
      ->(f) { f[:needs]['select']['outputs'].delete('base') },
      ->(f) { f[:needs]['select']['outputs'].delete('filter') },
      ->(f) { f[:needs]['select']['outputs'].delete('mode') },
      ->(f) { f[:needs]['select']['outputs'].delete('count') },
      ->(f) { f[:needs]['select']['outputs'].delete('checks') },
      ->(f) { f[:needs]['select']['outputs']['filter'] = 'tag=other' },
      ->(f) { f[:needs]['select']['outputs']['checks'] = '[]' },
      ->(f) { f[:needs]['integration']['outputs'].delete('artifact_id') },
      ->(f) { f[:needs]['integration']['outputs']['artifact_name'] = 'ci-evidence-other' },
      ->(f) { FileUtils.rm(File.join(f[:selection_directory], 'selection-context.json')) },
      ->(f) { FileUtils.rm(File.join(f[:native_directory], 'qualification.json')) },
      ->(f) { change_json(f[:native_directory], 'selection.json') { |value| value['changed_paths'] = ['other.rb'] } },
      ->(f) { change_json(f[:native_directory], 'inventory.json') { |value| value['ids'] = [] } },
      ->(f) { change_json(f[:native_directory], 'qualification.json') { |value| value['producer_origins']['selection']['artifact_id'] = '999' } }
    ]
    mutations.each_with_index do |mutation, index|
      with_retry_fixture do |fixture|
        mutation.call(fixture)
        assert_raises(CiQualification::Error, KeyError, Errno::ENOENT) { final_retry(fixture) }
      rescue Minitest::Assertion => e
        raise e, "mutation #{index}: #{e.message}"
      end
    end
  end

  def test_full_selection_accepts_github_omitting_the_empty_base_output
    with_retry_fixture(full: true) do |fixture|
      fixture[:needs]['select']['outputs'].delete('base')
      result = final_retry(fixture)
      assert result.fetch('qualified')
      assert_equal 'full', result.fetch('mode')
      assert_equal '', result.fetch('base')
    end
  end

  def test_zero_native_selection_accepts_github_omitting_the_empty_filter_output
    with_retry_fixture(zero: true) do |fixture|
      fixture[:needs]['select']['outputs'].delete('filter')
      result = final_retry(fixture)
      assert result.fetch('qualified')
      assert_empty result.fetch('required_ids')
    end
  end

  def test_empty_selected_outputs_still_reject_nonempty_or_null_provider_values
    [{ full: true }, { zero: true }].each do |inputs|
      ['unexpected', nil].each do |value|
        with_retry_fixture(**inputs) do |fixture|
          name = inputs[:full] ? 'base' : 'filter'
          fixture[:needs]['select']['outputs'][name] = value
          assert_raises(CiQualification::Error) { final_retry(fixture) }
        end
      end
    end
  end

  def test_reuse_never_masks_failed_skipped_or_cancelled_required_producers
    %w[failure skipped cancelled].each do |outcome|
      %w[select integration].each do |name|
        with_retry_fixture do |fixture|
          fixture[:needs][name]['result'] = outcome
          assert_raises(CiQualification::Error) { final_retry(fixture) }
        end
      end
    end
  end

  def test_reuse_reaccounts_native_events_and_input_bytes
    with_retry_fixture do |fixture|
      File.write(File.join(fixture[:native_directory], 'results/inputs/services-up.json'), '{}')
      result = final_retry(fixture)
      refute result.fetch('qualified')
      assert_includes result.fetch('errors'), 'evaluated input bytes are missing or do not match captured receipts'
    end
    with_retry_fixture do |fixture|
      FileUtils.rm(File.join(fixture[:native_directory], 'results/events/1.json'))
      refute final_retry(fixture).fetch('qualified')
    end
  end

  def test_missing_script_or_parent_does_not_qualify_but_retains_completed_result
    script, parent = records
    result = account([script], outcome: 'cancelled', exit_code: nil)
    refute result.fetch('qualified')
    assert_equal [script], result.fetch('script_results')
    assert_equal true, result.dig('script_results', 0, 'result', 'success')
    refute account([parent]).fetch('qualified')
  end

  def test_duplicate_or_extra_execution_is_rejected
    items = records
    refute account(items + [items.first]).fetch('qualified')
    refute account(items + [items.last]).fetch('qualified')
    refute account(items + records('webui#auth')).fetch('qualified')
  end

  def test_retry_keeps_each_attempt_and_checks_final_parent
    first = records(success: false).first
    final = records(attempt: 1)
    result = account([first] + final)
    assert result.fetch('qualified')
    assert_equal([0, 1], result.fetch('script_results').map { |r| r.fetch('attempt') })
    refute account([first] + final.reverse.drop(1)).fetch('qualified')
  end

  def test_parent_and_script_outcomes_must_agree
    items = records
    items.last['result']['script_results'] = [native(success: false)]
    refute account(items).fetch('qualified')
  end

  def test_native_missing_placeholder_and_kernel_failure_are_rejected
    items = records(success: false, expected: false)
    items.first['result']['elapsed_time'] = -1
    refute account(items).fetch('qualified')
    items = records
    items.last['result']['kernel_failure'] = true
    refute account(items).fetch('qualified')
  end

  def test_cancellation_does_not_relabel_completed_success
    result = account(records, outcome: 'cancelled', exit_code: nil)
    refute result.fetch('qualified')
    assert result.dig('script_results', 0, 'result', 'success')
  end

  def test_inventory_drift_empty_selection_and_duplicate_preview_fail
    assert_raises(CiQualification::Error) do
      CiQualification.prepare(selection, [], ['services-up', 'webui#auth'], repository: '', run: {}, source: { 'head' => 'a' * 40 })
    end
    assert_raises(CiQualification::Error) do
      CiQualification.prepare(selection, ['services-up'] * 2, ['services-up', 'webui#auth'], repository: '', run: {}, source: { 'head' => 'a' * 40 })
    end
    assert_raises(CiQualification::Error) { receipt(mode: 'selected', required: []) }
    assert_raises(CiQualification::Error) { receipt(mode: 'full') }
    assert_raises(CiQualification::Error) { receipt(mode: 'skip') }
  end

  def test_proven_skip_can_qualify_without_running_a_fake_script
    result = CiQualification.account(receipt(mode: 'skip', required: []), [], runner_outcome: 'success', runner_exit: 0, local_checks: 'success')
    assert result.fetch('qualified')
  end

  def test_baseline_rejects_incomplete_cancelled_nonancestor_or_incompatible_receipt
    proof = account(records)
    run = { 'id' => 123, 'run_attempt' => 1, 'head_sha' => 'a' * 40, 'status' => 'completed', 'conclusion' => 'success' }
    arguments = { repository: 'vpsfreecz/vpsadmin', epoch: 2, ancestor: ->(_) { true }, provenance: ->(_) { true } }
    assert CiQualification.baseline_valid?(proof, run, **arguments)
    refute CiQualification.baseline_valid?(proof, run.merge('conclusion' => 'cancelled'), **arguments)
    refute CiQualification.baseline_valid?(proof, run, **arguments, epoch: 1)
    refute CiQualification.baseline_valid?(proof, run, **arguments, ancestor: ->(_) { false })
    refute CiQualification.baseline_valid?(proof, run, **arguments, provenance: ->(_) { false })
    refute CiQualification.baseline_valid?(proof.merge('script_results' => []), run, **arguments)
    refute CiQualification.baseline_valid?(proof.merge('required_ids' => ['services-up', 'webui#auth']), run, **arguments)
  end

  def test_compatible_mapping_digest_change_does_not_require_bootstrap
    proof = account(records).merge('policy_digest' => 'd' * 64)
    run = { 'id' => 123, 'run_attempt' => 1, 'head_sha' => 'a' * 40, 'status' => 'completed', 'conclusion' => 'success' }
    assert CiQualification.baseline_valid?(proof, run, repository: 'vpsfreecz/vpsadmin', epoch: 2,
                                                       ancestor: ->(_) { true }, provenance: ->(r) { r['policy_digest'] == 'd' * 64 })
  end

  def test_no_qualifying_ancestor_requires_explicit_bootstrap
    github = Object.new
    def github.runs(_branch)
      []
    end
    error = assert_raises(CiQualification::Error) do
      CiQualification.find_baseline(github:, repository: 'vpsfreecz/vpsadmin', branch: 'feature',
                                    default_branch: 'master', head: 'a' * 40, epoch: 2)
    end
    assert_match(/manual full bootstrap/, error.message)
  end

  def test_atomic_receipt_writer
    Dir.mktmpdir do |directory|
      path = File.join(directory, 'qualification.json')
      CiQualification.write_json(path, { 'qualified' => false })
      assert_equal({ 'qualified' => false }, JSON.parse(File.read(path)))
      assert_equal ['qualification.json'], Dir.children(directory)
    end
  end

  def test_cli_checks_retained_input_bytes_without_discarding_results
    Dir.mktmpdir do |directory|
      events = File.join(directory, 'events')
      inputs = File.join(directory, 'inputs')
      FileUtils.mkdir_p([events, inputs])
      bytes = '{"native_configuration":true}'
      input = File.join(inputs, 'native.json')
      File.write(input, bytes)
      items = records
      items.first['input']['sha256'] = Digest::SHA256.hexdigest(bytes)
      items.each_with_index { |item, index| File.write(File.join(events, "#{index}.json"), JSON.generate(item)) }
      receipt_path = File.join(directory, 'qualification.json')
      CiQualification.write_json(receipt_path, receipt)
      argv = ['account', '--receipt', receipt_path, '--results', directory, '--output', receipt_path,
              '--runner-outcome', 'success', '--runner-exit', '0', '--local-checks', 'success']
      capture_io { assert_equal 0, CiQualification.cli(argv.dup) }
      File.unlink(input)
      capture_io { assert_equal 1, CiQualification.cli(argv.dup) }
      result = JSON.parse(File.read(receipt_path))
      refute result.fetch('qualified')
      assert result.dig('script_results', 0, 'result', 'success')
      assert(result.fetch('errors').any? { |error| error.include?('input bytes') })
    end
  end

  def test_runner_preload_retains_script_before_parent_and_distinguishes_attempts
    Dir.mktmpdir do |directory|
      # The narrow native interface, including method parameters, is the fixture.
      # The real pinned package is checked separately without booting a guest.
      File.write(File.join(directory, 'test-runner.rb'), <<~RUBY)
        module TestRunner
          class TestScriptResult
            attr_reader :value
            def initialize(value); @value = value; end
            def to_h; value; end
            def self.from_h(test_script, json); new(json); end
          end
          class Executor
            def run_test_attempt(i, test, scripts, attempt)
              TestScriptResult.from_h(scripts.first, {'success' => attempt > 0})
            end
            def mark_test_finished(test, result); :native_return; end
            def test_state_dir(test); ENV.fetch('CI_CAPTURE_RESULTS_DIR'); end
          end
        end
      RUBY
      observer = File.expand_path('../tools/ci_capture_results.rb', __dir__)
      File.write(File.join(directory, 'config.json'), '{"actual_input":true}')
      program = <<~RUBY
        require 'json'
        executor = TestRunner::Executor.new
        script = Struct.new(:path, :test).new('webui#auth', Struct.new(:path).new('webui'))
        executor.send(:run_test_attempt, 0, nil, [script], 0)
        files = Dir.glob(File.join(ENV.fetch('CI_CAPTURE_RESULTS_DIR'), 'events/*.json'))
        abort 'script not retained before parent' unless files.length == 1
        abort 'wrong native outcome' unless JSON.parse(File.read(files.first)).dig('result', 'success') == false
        input = JSON.parse(File.read(files.first)).fetch('input')
        abort 'input receipt not retained' unless input.fetch('sha256').length == 64
        abort 'input missing before parent' if Dir.glob(File.join(ENV.fetch('CI_CAPTURE_RESULTS_DIR'), 'inputs/*.json')).empty?
        executor.send(:run_test_attempt, 0, nil, [script], 1)
        abort 'preload leaked to child Ruby' if ENV.has_key?('RUBYOPT')
        abort 'changed native return' unless executor.send(:mark_test_finished, nil, nil) == :native_return
        abort 'attempt context leaked' unless Thread.current[:ci_capture_attempt].nil?
      RUBY
      out, err, status = Open3.capture3({ 'RUBYOPT' => "-r#{observer}", 'CI_CAPTURE_RESULTS_DIR' => directory },
                                        RbConfig.ruby, '-I', directory, '-e', program)
      assert status.success?, "#{out}\n#{err}"
      values = Dir.glob(File.join(directory, 'events/*.json')).map { |path| JSON.parse(File.read(path)) }
      assert_equal [0, 1], values.map { |v| v.fetch('attempt') }.sort
      assert_equal ['webui#auth'], values.map { |v| v.fetch('id') }.uniq
    end
  end

  def test_runner_preload_fails_closed_when_native_signature_changes
    Dir.mktmpdir do |directory|
      File.write(File.join(directory, 'test-runner.rb'), <<~RUBY)
        module TestRunner
          class TestScriptResult
            def self.from_h(changed); end
          end
          class Executor
            def run_test_attempt(i, test, scripts, attempt); end
            def mark_test_finished(test, result); end
            def test_state_dir(test); nil; end
          end
        end
      RUBY
      observer = File.expand_path('../tools/ci_capture_results.rb', __dir__)
      _out, err, status = Open3.capture3({ 'RUBYOPT' => "-r#{observer}", 'CI_CAPTURE_RESULTS_DIR' => directory },
                                         RbConfig.ruby, '-I', directory, '-e', 'abort "must not execute"')
      refute status.success?
      assert_match(/result interfaces changed/, err)
    end
  end
end
