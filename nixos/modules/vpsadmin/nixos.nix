{
  config,
  lib,
  options,
  ...
}:
let
  cfg = config.vpsadmin;
in
{
  services.nginx = lib.mkIf (cfg.frontend.enable || cfg.webui.enable) (
    # NixOS 26.11 emits this directive through its structured option; 26.05 does not.
    if options.services.nginx ? workerProcesses then
      { workerProcesses = lib.mkDefault "auto"; }
    else
      { appendConfig = "worker_processes auto;"; }
  );
}
