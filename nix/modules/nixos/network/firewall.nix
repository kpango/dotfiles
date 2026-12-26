{ settings, ... }:

{
  networking.firewall = {
    enable = true;
    allowPing = false;
    allowedTCPPorts = settings.network.firewall.allowedTCPPorts;
    allowedUDPPorts = settings.network.firewall.allowedUDPPorts;
    allowedUDPPortRanges = settings.network.firewall.allowedUDPPortRanges;
    interfaces.tailscale0.allowedTCPPorts = settings.network.firewall.tailnetTCPPorts;
    # loose (not false) keeps Tailscale subnet-router/exit-node asymmetry working
    # while still rejecting unroutable source addresses.
    checkReversePath = "loose";
  };
}
