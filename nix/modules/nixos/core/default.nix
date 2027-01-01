{ versions, ... }:

{
  imports = [
    ./arch-parity.nix
    ./boot.nix
    ./invariants.nix
    ./secrets.nix
    ./system.nix
    ./security.nix
    ./programs.nix
  ];

  system.stateVersion = versions.nixos;
}
