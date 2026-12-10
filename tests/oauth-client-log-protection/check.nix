{
  nixpkgs,
  productionNixpkgs,
  system,
}:
let
  pkgs = nixpkgs.legacyPackages.${system};
  values = (import ./module.nix { inherit nixpkgs; }) // {
    legacyNginxConfig = (import ./module.nix { nixpkgs = productionNixpkgs; }).runtime.nginxConfig;
  };
  moduleJson = pkgs.writeText "http-log-protection-module.json" (builtins.toJSON values);
in
pkgs.runCommand "oauth-client-log-protection"
  {
    nativeBuildInputs = [
      pkgs.python3
      pkgs.openssl
      pkgs.stdenv.cc
      pkgs.vinyl-cache
    ];
    passthru.nixpkgsRevision = nixpkgs.rev;
  }
  ''
    set -euo pipefail
    mkdir results
    cp ${moduleJson} results/module.json
    python3 ${./module_test.py} results/module.json > results/module-result.json
    cat results/module-result.json
    python3 ${./nginx.py} --module-values results/module.json --output-dir results/nginx
    python3 - <<'PY'
    import json
    from pathlib import Path
    values = json.loads(Path("results/module.json").read_text())
    Path("results/default.vcl").write_text(values["runtime"]["varnishVcl"])
    PY
    export TMPDIR="$PWD/vtc"
    mkdir "$TMPDIR"
    ${values.runtime.vinylTest} -v -l -Dbackend_port=18081 \
      -Dvcl_file="$PWD/results/default.vcl" ${./varnish.vtc} \
      > results/vinyltest.log 2>&1 || {
        cat results/vinyltest.log
        exit 1
      }
    printf '%s\n' 'PASS: metrics hit/miss/TTL and uncached OAuth wire values' \
      > results/vinyl-result.txt
    cp -r results "$out"
  ''
