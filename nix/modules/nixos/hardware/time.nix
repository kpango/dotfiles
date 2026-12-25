{ settings, ... }:

{
  services.chrony = {
    enable = true;
    # The two literal-IP servers let chrony bootstrap with no DNS. resolved is DNS-over-TLS strict
    # (modules/nixos/network/resolved.nix): with a wrong clock (e.g. an RTC still holding local
    # time after install) the TLS handshake fails, every pool name stays unresolvable, and the
    # clock never gets corrected, so the machine pings the router but reaches nothing else.
    servers = settings.network.ntpServers ++ [
      "162.159.200.1" # time.cloudflare.com
      "216.239.35.0" # time.google.com
    ];
    makestep.threshold = 1.0;
    extraConfig = ''
      minsources 2
      leapsecmode slew
      stratumweight 0
      local stratum 10
      noclientlog
      logchange 0.5
      deny all
      port 0
    '';
  };
}
