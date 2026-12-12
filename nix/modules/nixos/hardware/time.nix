{ settings, ... }:

{
  services.chrony = {
    enable = true;
    servers = settings.network.ntpServers;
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
