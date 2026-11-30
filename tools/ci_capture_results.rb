# frozen_string_literal: true

# Only the packaged runner invocation loads this observer, never selection or
# build commands. Native result objects remain the authority for outcomes.
require 'digest'
require 'fileutils'
require 'json'
require 'tempfile'
require 'test-runner'

module CiCaptureResults
  module_function

  def write(record)
    directory = File.join(ENV.fetch('CI_CAPTURE_RESULTS_DIR'), 'events')
    FileUtils.mkdir_p(directory)
    Tempfile.create(['result-', '.tmp'], directory) do |file|
      file.write(JSON.generate(record))
      file.write("\n")
      file.close
      File.rename(file.path, "#{file.path}.json")
    end
  rescue StandardError => e
    # Observation must not change native test behavior. Missing evidence fails
    # qualification; retain the diagnostic alongside the ordinary runner log.
    warn "CI_RESULT_CAPTURE_ERROR: #{e.class}: #{e.message}"
  end

  def retain_input(directory, id, attempt)
    return unless directory

    path = File.join(directory, 'config.json')
    return unless File.file?(path)

    inputs = File.join(ENV.fetch('CI_CAPTURE_RESULTS_DIR'), 'inputs')
    FileUtils.mkdir_p(inputs)
    bytes = File.binread(path)
    digest = Digest::SHA256.hexdigest(bytes)
    destination = File.join(inputs, "#{Digest::SHA256.hexdigest(id)}-#{attempt}-#{digest}.json")
    Tempfile.create(['input-', '.tmp'], inputs) do |file|
      file.binmode
      file.write(bytes)
      file.close
      File.rename(file.path, destination)
    end
    { 'sha256' => digest, 'attempt' => attempt }
  end

  def script(result, test_script)
    input = retain_input(Thread.current[:ci_capture_state_dir], test_script.test.path, Thread.current[:ci_capture_attempt])
    write('kind' => 'script', 'id' => test_script.path, 'attempt' => Thread.current[:ci_capture_attempt],
          'result' => result.to_h, 'input' => input)
  rescue StandardError => e
    warn "CI_RESULT_CAPTURE_ERROR: #{e.class}: #{e.message}"
  end

  module ScriptResults
    def from_h(test_script, json)
      result = super
      CiCaptureResults.script(result, test_script)
      result
    end
  end

  module ExecutorResults
    def run_test_attempt(index, test, scripts, attempt)
      previous = Thread.current[:ci_capture_attempt]
      previous_directory = Thread.current[:ci_capture_state_dir]
      Thread.current[:ci_capture_attempt] = attempt
      Thread.current[:ci_capture_state_dir] = test_state_dir(test)
      super
    ensure
      Thread.current[:ci_capture_attempt] = previous
      Thread.current[:ci_capture_state_dir] = previous_directory
    end

    def mark_test_finished(test, result)
      value = super
      begin
        if result
          input = CiCaptureResults.retain_input(result.state_dir, test.path, 'final')
          CiCaptureResults.write('kind' => 'parent', 'id' => test.path, 'result' => result.to_h, 'input' => input)
        end
      rescue StandardError => e
        warn "CI_RESULT_CAPTURE_ERROR: #{e.class}: #{e.message}"
      end
      value
    end

    protected :run_test_attempt, :mark_test_finished
  end

  def install!
    raise 'CI_CAPTURE_RESULTS_DIR is required' if ENV.fetch('CI_CAPTURE_RESULTS_DIR', '').empty?

    interfaces = [
      [TestRunner::TestScriptResult.method(:from_h).parameters, [%i[req test_script], %i[req json]]],
      [TestRunner::Executor.instance_method(:run_test_attempt).parameters,
       [%i[req i], %i[req test], %i[req scripts], %i[req attempt]]],
      [TestRunner::Executor.instance_method(:mark_test_finished).parameters, [%i[req test], %i[req result]]],
      [TestRunner::Executor.instance_method(:test_state_dir).parameters, [%i[req test]]]
    ]
    raise 'pinned test-runner result interfaces changed; review CI capture adapter' unless interfaces.all? { |actual, expected| actual == expected }

    # Forked evaluator workers inherit the observer; unrelated child Ruby tools
    # must not inherit the preload instruction.
    ENV.delete('RUBYOPT')
    TestRunner::TestScriptResult.singleton_class.prepend(ScriptResults)
    TestRunner::Executor.prepend(ExecutorResults)
  end
end

CiCaptureResults.install!
