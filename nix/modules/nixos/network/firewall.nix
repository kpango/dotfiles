{ settings, ... }:

{
  networking.firewall = {
    enable = true;
    allowPing = false;
    allowedTCPPorts = settings.network.firewall.allowedTCPPorts;
    allowedUDPPorts = settings.network.firewall.allowedUDPPorts;
    allowedUDPPortRanges = settings.network.firewall.allowedUDPPortRanges;
    checkReversePath = false;
  };
}
