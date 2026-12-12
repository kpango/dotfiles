{
  config,
  lib,
  pkgs,
  ...
}:

# CPU governor "performance" on every core, set once after boot (the Arch cpu-performance.service,
# enabled on p1 and the desk). Enabled per host: p1 and tr.
{
  options.custom.cpuPerformance.enable = lib.mkEnableOption "the performance CPU frequency governor";

  config = lib.mkIf config.custom.cpuPerformance.enable {
    systemd.services."cpu-performance" = {
      description = "Set CPU frequency governor to performance";
      documentation = [ "https://www.kernel.org/doc/html/latest/admin-guide/pm/cpufreq.html" ];
      wantedBy = [ "multi-user.target" ];
      after = [ "multi-user.target" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = pkgs.writeShellScript "set-cpu-perf" ''
          for f in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do
            [ -f "$f" ] && echo performance > "$f"
          done
        '';
      };
    };
  };
}
