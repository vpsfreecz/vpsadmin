# frozen_string_literal: true

require 'json'
require 'shellwords'

wrapper, expected_path, expected_ruby = ARGV
text = File.read(wrapper)
assignments = text.lines.grep(/\Aexport PATH=/)
unless assignments.length == 1 && Shellwords.split(assignments.first) == ['export', "PATH=#{expected_path}"]
  raise 'exportfs wrapper runtime PATH changed'
end

# The selected provider uses makeShellWrapper around the Bundler application.
# Follow only its exact executable; do not infer Ruby from an ambient command.
targets = text.scan(%r{/nix/store/[a-z0-9]{32}-[^/\s"']+/bin/osctl-exportfs}).uniq
raise 'exportfs wrapper has no unique Bundler executable' unless targets.length == 1

executable = File.realpath(targets.first)
unless File.open(executable, &:readline) == "#!#{expected_ruby}\n"
  raise 'exportfs executable uses a different Ruby'
end

puts JSON.generate({ wrapper: wrapper, executable: executable, runtimePath: expected_path, ruby: expected_ruby })
