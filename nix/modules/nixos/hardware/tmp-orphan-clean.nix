{ pkgs, ... }:

# Arch systemd/tmp-orphan-clean.{service,timer}: Tailscale SSH leaves empty /tmp/auth-agentNNN dirs
# (and home-manager leaves empty .hm files) behind; remove only empty ones older than an hour.
{
  systemd.services.tmp-orphan-clean = {
    description = "Remove empty orphaned auth-agent dirs and .hm files from /tmp";
    serviceConfig = {
      Type = "oneshot";
      ExecStart = pkgs.writeShellScript "tmp-orphan-clean" ''
        exec ${pkgs.findutils}/bin/find /tmp -regextype posix-extended -mindepth 1 -maxdepth 1 -mmin +60 \
          \( -type d -empty -regex '/tmp/auth-agent[0-9]+' \
          -o -type f -empty -regex '/tmp/\.[0-9a-f]{12,16}-[0-9]+\.hm' \) -print -delete
      '';
    };
  };
  systemd.timers.tmp-orphan-clean = {
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "hourly";
      Persistent = true;
    };
  };
}
