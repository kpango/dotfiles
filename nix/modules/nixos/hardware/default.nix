{ ... }:

{
  imports = [
    ./nvidia.nix
    ./opengl.nix
    ./power.nix
    ./udev.nix
    ./time.nix
    ./maintenance.nix
    ./tmp-orphan-clean.nix
  ];
}
