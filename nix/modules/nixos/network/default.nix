{ ... }:

{
  imports = [
    ./dns-guard.nix
    ./firewall.nix
    ./networkmanager.nix
    ./resolved.nix
    ./ssh.nix
    ./wifi.nix
  ];
}
