{
  source ? ../..,
  variantsFile ? null,
}:
let
  flake = builtins.getFlake (toString source);
  system = "x86_64-linux";
in
import ../ruby-source-gem-isolation-check.nix {
  inherit system;
  inherit (flake.inputs) nixpkgs vpsadminos;
  pkgs = flake.inputs.nixpkgs.legacyPackages.${system};
  source = flake.outPath;
  variantSources =
    if variantsFile == null then { } else builtins.fromJSON (builtins.readFile variantsFile);
}
