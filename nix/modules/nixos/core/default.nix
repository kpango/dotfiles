{ versions, ... }:

{
  imports = [
    ./arch-parity.nix
    ./boot.nix
    ./invariants.nix
    ./secrets.nix
    ./ollama.nix
    ./system.nix
    ./security.nix
    ./programs.nix
  ];

  system.stateVersion = versions.nixos;
}
