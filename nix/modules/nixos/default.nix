{ ... }:

{
  imports = [
    ../../core/common.nix
    ./core
    ./core/filesystems.nix
    ./desktop
    ./network
    ./hardware
    ./virtualization
  ];
}
