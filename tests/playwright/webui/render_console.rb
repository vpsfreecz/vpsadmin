# frozen_string_literal: true

require 'erb'
require 'fileutils'

source, destination = ARGV
FileUtils.mkdir_p(destination)
# Render the actual router template. Only the finite scenario's VPS/session
# hand-off is substituted when serving it; all browser JS/assets stay real.
vps_id = '__FIXTURE_VPS_ID__'
session = '__FIXTURE_SESSION__'
html = ERB.new(File.read(File.join(source, 'views/console.erb'))).result(binding)
# The router's cache-buster time is not scenario state. Keep the generated
# Nix fixture deterministic while retaining the actual rendered document.
html = html.gsub(/(\.(?:js|css))\?\d+/, '\1?0')
File.write(File.join(destination, 'console.html'), html)
FileUtils.cp_r(File.join(source, 'public', '.'), destination)
