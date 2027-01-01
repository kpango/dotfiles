{
  pkgs,
  lib,
  username,
  settings,
  isDarwin,
  isLinux,
  ...
}:

{
  # Linux systemd user services
  systemd.user.services = lib.optionalAttrs isLinux {
    atuin = {
      Unit = {
        Description = "Atuin Shell History Daemon";
        After = [ "default.target" ];
      };
      Service = {
        Type = "simple";
        ExecStart = "${pkgs.atuin}/bin/atuin daemon start";
        ExecStop = "${pkgs.atuin}/bin/atuin daemon stop";
        Restart = "on-failure";
        RestartSec = "5s";
      };
      Install = {
        WantedBy = [ "default.target" ];
      };
    };

    # Resident ghostty (was systemd/user/app-com.mitchellh.ghostty.service): `ghostty` invocations open
    # windows in this process (gtk-single-instance) instead of paying the GTK/GL start-up each time.
    # Same unit name as the vendor unit so the vendor D-Bus service file activates this one. Type=dbus,
    # not the vendor's notify-reload: systemd 262 refuses ghostty 1.3.1 there ("lacks handler for
    # reload signal USR2").
    "app-com.mitchellh.ghostty" = {
      Unit = {
        Description = "Ghostty (resident)";
        PartOf = [ "graphical-session.target" ];
        After = [
          "graphical-session.target"
          "dbus.socket"
        ];
        Requires = [ "dbus.socket" ];
        ConditionEnvironment = "WAYLAND_DISPLAY";
      };
      Service = {
        Type = "dbus";
        BusName = "com.mitchellh.ghostty";
        # Empty GTK_IM_MODULE: GTK uses Wayland text-input (fcitx5 via input-method-v2), not the fcitx GTK module.
        Environment = [ "GTK_IM_MODULE=" ];
        ExecStart = "${pkgs.ghostty}/bin/ghostty --gtk-single-instance=true --initial-window=false --quit-after-last-window-closed=false";
        ExecReload = "${pkgs.coreutils}/bin/kill -USR2 $MAINPID";
        Restart = "on-failure";
        RestartSec = "2s";
      };
      Install.WantedBy = [ "graphical-session.target" ];
    };

    # tmux server that outlives logins (was systemd/user/tmux.service). oneshot + RemainAfterExit:
    # terminals attach with `new-session -A` on the same socket, so a server/session may already exist
    # (and live outside this unit's cgroup); ExecStart then exits 0 without forking. ExecReload is the
    # same idempotent command (recreates a dead server inside the unit's cgroup, never kills one).
    # The trailing ':' in the has-session target keeps tmux from parsing the '.' of a dotted hostname
    # as the window.pane separator.
    tmux =
      let
        tmux = "${pkgs.tmux}/bin/tmux -S /run/user/%U/tmux-main.sock";
        ensure = "${pkgs.runtimeShell} -c '${tmux} has-session -t =%u@%H: 2>/dev/null || exec ${tmux} new-session -d -s %u@%H'";
      in
      {
        Unit = {
          Description = "tmux persistent server";
          Documentation = [ "man:tmux(1)" ];
          After = [ "default.target" ];
        };
        Service = {
          Type = "oneshot";
          RemainAfterExit = true;
          ExecStart = ensure;
          ExecReload = ensure;
          ExecStop = "-${tmux} kill-server";
          Restart = "on-failure";
          RestartSec = 5;
        };
        Install.WantedBy = [ "default.target" ];
      };

    # Persistent terminal workspace server (was systemd/user/herdr.service); the config is read from
    # the live checkout so edits apply without a rebuild.
    herdr = {
      Unit = {
        Description = "Herdr persistent terminal workspace server";
        Documentation = [ "https://herdr.dev" ];
        After = [ "graphical-session.target" ];
      };
      Service = {
        Type = "simple";
        ExecStartPre = "-${pkgs.herdr}/bin/herdr server stop";
        ExecStart = "${pkgs.herdr}/bin/herdr server";
        Restart = "on-failure";
        RestartSec = "2s";
        Environment = [
          "HERDR_SESSION=%u-%H"
          "HERDR_CONFIG_PATH=%h/${settings.dotfilesRelPath}/herdr/config.toml"
          "HERDR_DOCKER_CONTAINER=dev"
          "HERDR_DOCKER_SHELL=${pkgs.zsh}/bin/zsh"
          "HERDR_LOG=herdr=debug"
          "RUST_BACKTRACE=1"
        ];
      };
      Install.WantedBy = [ "graphical-session.target" ];
    };

    # Zsh syntax-highlighting daemon (was systemd/user/zsh-patina.service).
    zsh-patina = {
      Unit = {
        Description = "Zsh Patina Syntax Highlighting Daemon";
        After = [ "default.target" ];
      };
      Service = {
        Type = "simple";
        ExecStartPre = "-${pkgs.zsh-patina}/bin/zsh-patina stop";
        ExecStart = "${pkgs.zsh-patina}/bin/zsh-patina start --no-daemon";
        Restart = "on-failure";
        RestartSec = "5s";
      };
      Install.WantedBy = [ "default.target" ];
    };

    gopls = {
      Unit = {
        Description = "Gopls Daemon Server";
        After = [ "network.target" ];
      };
      Service = {
        Type = "simple";
        ExecStart = "${pkgs.gopls}/bin/gopls -listen=${settings.services.gopls.host}:${toString settings.services.gopls.port} -logfile=${settings.services.gopls.logfile}";
        Restart = "on-failure";
        RestartSec = "5s";
        StandardOutput = "journal";
        StandardError = "journal";
        SyslogIdentifier = "gopls";
      };
      Install = {
        WantedBy = [ "default.target" ];
      };
    };

  };

  # Started by hyprland.start in desktop/hyprland/hyprland.lua (`systemctl --user start hyprland-session.target`).
  # Monitors are managed by hl.monitor in that file; kanshi does not support Hyprland.
  systemd.user.targets = lib.optionalAttrs isLinux {
    hyprland-session = {
      Unit = {
        Description = "Hyprland compositor session";
        Documentation = [ "man:systemd.special(7)" ];
        BindsTo = [ "graphical-session.target" ];
        Wants = [ "graphical-session-pre.target" ];
        After = [ "graphical-session-pre.target" ];
      };
    };
  };

  # macOS launchd agents, mirroring the Linux systemd user services above.
  launchd.agents = lib.optionalAttrs isDarwin {
    # zsh/30-atuin.zsh actively depends on this daemon: it checks
    # `atuin daemon status`, restarts it on version bumps, and its own
    # comments say the daemon being unreachable makes atuin "fall back to
    # direct SQLite writes, breaking real-time sync" — this was previously
    # Linux-only (systemd unit above), leaving darwin silently degraded.
    # `atuin daemon start` is the same long-running foreground process either
    # unit type expects (systemd's Type=simple requires it, and it is in fact
    # what that unit already runs), so this only needs a plain RunAtLoad +
    # KeepAlive agent — no PATH override like gopls needs, since atuin doesn't
    # shell out to another binary.
    atuin = {
      enable = true;
      config = {
        Label = "com.${username}.atuin-daemon";
        ProgramArguments = [
          "${pkgs.atuin}/bin/atuin"
          "daemon"
          "start"
        ];
        RunAtLoad = true;
        KeepAlive = {
          SuccessfulExit = false;
        };
      };
    };

    gopls = {
      enable = true;
      config = {
        Label = "com.${username}.gopls-daemon";
        ProgramArguments = [
          "${pkgs.gopls}/bin/gopls"
          "-listen=${settings.services.gopls.host}:${toString settings.services.gopls.port}"
          "-logfile=${settings.services.gopls.logfile}"
        ];
        RunAtLoad = true;
        KeepAlive = {
          SuccessfulExit = false;
        };
        EnvironmentVariables = {
          # launchd agents do not inherit the shell PATH, so the Go toolchain has
          # to be named explicitly — gopls shells out to `go` for module and
          # package resolution and is close to useless without it.
          PATH = "/usr/bin:/bin:/usr/sbin:/sbin:${pkgs.go}/bin:${pkgs.gopls}/bin";
        };
      };
    };
  };
}
