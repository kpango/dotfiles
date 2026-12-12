{
  config,
  lib,
  pkgs,
  username,
  dotfilesPath,
  ...
}:

# Hyprland session shared by every NixOS host (Sway is not used on NixOS).
#
# desktop/hyprland/hyprland.lua is shared with the Arch desktop (Arch paths, NVIDIA env). Instead of forking
# it, each host derives its copy at build time. Every rewrite must match, otherwise the build
# fails rather than silently shipping a line that cannot work here.
let
  cfg = config.desktop.hyprland;
  hasNvidia = builtins.elem "nvidia" config.services.xserver.videoDrivers;

  # NVIDIA-only session env: dropped on hosts without the proprietary driver.
  nvidiaRewrites =
    map
      (from: {
        inherit from;
        to = "-- (removed: no NVIDIA GPU on this host)";
      })
      [
        ''hl.env("LIBVA_DRIVER_NAME", "nvidia")''
        ''hl.env("GBM_BACKEND", "nvidia-drm")''
        ''hl.env("__GLX_VENDOR_LIBRARY_NAME", "nvidia")''
        ''hl.env("NVD_BACKEND", "direct")''
        ''hl.env("AQ_NO_MODIFIERS", "1")''
      ];

  rewrites =
    lib.optionals (!hasNvidia) nvidiaRewrites
    ++ [
      # Hyprland 0.57's Lua has no global `HOME`; it aborts the whole config (leaving only the
      # default binds and no hyprland.start autostart). exec_cmd runs in a shell, so $HOME works.
      {
        from = ''" .. HOME .. "'';
        to = "$HOME";
      }
      # `light` is an Arch package (run through sudo); brightnessctl is packaged here and the udev
      # rule below makes it usable without root.
      {
        from = "sudo light -A 5";
        to = "brightnessctl set 5%+";
      }
      {
        from = "sudo light -U 5";
        to = "brightnessctl set 5%-";
      }
      # swww was renamed to awww in nixpkgs (same CLI: awww-daemon, awww img).
      {
        from = "swww-daemon";
        to = "awww-daemon";
      }
      {
        from = "swww img";
        to = "awww img";
      }
      # /usr/lib does not exist on NixOS (envfs only covers /usr/bin). programs.hyprland already
      # provides xdg-desktop-portal-hyprland and xdg-desktop-portal (D-Bus activated), so the Arch
      # manual start / --replace sequence is not needed.
      {
        from = ''hl.exec_cmd("sleep 0.5 && /usr/lib/xdg-desktop-portal-hyprland")'';
        to = "-- (removed: portals are started by NixOS)";
      }
      {
        from = ''hl.exec_cmd("sleep 1.5 && /usr/lib/xdg-desktop-portal --replace")'';
        to = "-- (removed: portals are started by NixOS)";
      }
    ]
    ++ cfg.extraRewrites;

  src = builtins.readFile "${dotfilesPath}/desktop/hyprland/hyprland.lua";
  checked =
    assert lib.all (r: lib.hasInfix r.from src) rewrites;
    src;
  hyprlandLua = pkgs.writeText "hyprland.lua" (
    builtins.replaceStrings (map (r: r.from) rewrites) (map (r: r.to) rewrites) checked
    + "\n"
    + cfg.extraLua
  );

in
{
  options.desktop.hyprland = {
    extraRewrites = lib.mkOption {
      type = lib.types.listOf (lib.types.attrsOf lib.types.str);
      default = [ ];
      description = "Host-specific { from, to } rewrites of desktop/hyprland/hyprland.lua (each `from` must exist).";
    };
    extraLua = lib.mkOption {
      type = lib.types.lines;
      default = "";
      description = "Lua appended to the generated hyprland.lua.";
    };
  };

  config = {
    programs.hyprland = {
      enable = true;
      xwayland.enable = true;
    };

    # Chromium/Electron apps (desktop/hyprland/hyprland.lua sets ELECTRON_OZONE_PLATFORM_HINT for the latter).
    environment.sessionVariables.NIXOS_OZONE_WL = "1";

    # desktop/hyprland/hyprland.lua picks a random image from ~/.wallpapers (on Arch a symlink to the ghq checkout
    # of github.com/kpango/wallpapers). Same layout here: clone once, then link. A user service instead
    # of an activation script so a slow or offline clone never blocks nixos-rebuild switch.
    systemd.user.services.wallpapers-sync = {
      description = "Clone kpango/wallpapers and link it to ~/.wallpapers";
      wantedBy = [ "default.target" ];
      # default.target is also reached by system users' managers (the greeter, UID 998, whose HOME is
      # /var/empty), where the clone cannot work and only logs a failure at every boot.
      unitConfig.ConditionUser = "!@system";
      # The repo is private: gitconfig's credential helper is `gh auth git-credential`, so gh must be
      # on PATH and logged in (`gh auth login`); until then the clone fails and is retried every 60s.
      path = [
        pkgs.git
        pkgs.gh
        pkgs.coreutils
      ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        Restart = "on-failure";
        RestartSec = "60s";
      };
      script = ''
        repo="$HOME/go/src/github.com/kpango/wallpapers"
        if [ ! -d "$repo/.git" ]; then
          mkdir -p "$(dirname "$repo")"
          git clone --depth 1 https://github.com/kpango/wallpapers "$repo"
        fi
        # Never replace a real ~/.wallpapers directory, only a missing path or an existing symlink.
        if [ ! -e "$HOME/.wallpapers" ] || [ -L "$HOME/.wallpapers" ]; then
          ln -sfn "$repo" "$HOME/.wallpapers"
        fi
      '';
    };

    # Graphical polkit prompts (udisks mounts, NetworkManager, pkexec apps): without an agent they fail
    # silently. The package ships hyprpolkitagent.service (WAYLAND_DISPLAY-conditioned).
    systemd.packages = [ pkgs.hyprpolkitagent ];
    systemd.user.services.hyprpolkitagent.wantedBy = [ "graphical-session.target" ];

    # Sway applied sway/scripts/import-gsettings on every start; nothing replaced it. GTK_THEME in
    # hyprland.lua only reaches GTK3, libadwaita/GTK4 apps read these dconf keys instead.
    programs.dconf.enable = true;
    programs.dconf.profiles.user.databases = [
      {
        settings."org/gnome/desktop/interface" = {
          color-scheme = "prefer-dark";
          cursor-theme = "Adwaita"; # XCURSOR_THEME in hyprland.lua
          cursor-size = lib.gvariant.mkInt32 24; # XCURSOR_SIZE
        };
      }
    ];

    # Lock screen (also installs the hyprlock PAM service, which checks the account password).
    programs.hyprlock.enable = true;

    # Arch desk has udisks2 (removable-media mounting from Thunar and friends).
    services.udisks2.enable = true;

    # brightnessctl's udev rule lets the video group change the backlight without sudo.
    services.udev.packages = [ pkgs.brightnessctl ];

    services.greetd = {
      enable = true;
      # Straight into the desktop at boot: no greeter, no password. Logging out (or a failed session)
      # falls back to default_session below, which is the tuigreet login. The root filesystem is not
      # encrypted, so this protects the running session only, not the disk.
      # --locked-cmd makes Hyprland start hyprlock before it shows anything, so the passwordless
      # login lands on the lock screen; the user types the account password to get in.
      settings.initial_session = {
        command = "start-hyprland -- --locked-cmd hyprlock";
        user = username;
      };
      settings.default_session = {
        # start-hyprland is Hyprland's watchdog launcher; starting the bare binary makes Hyprland
        # show a "started without start-hyprland" warning (and loses crash recovery).
        command = "${pkgs.tuigreet}/bin/tuigreet --time --cmd start-hyprland";
        user = "greeter";
      };
    };

    # Tools hyprland.lua / waybar-hyprland.json expect (see the "requires:" header of the lua file).
    environment.systemPackages = with pkgs; [
      hypridle
      awww
      grim
      slurp
      mako
      wofi
      waybar
      wl-clipboard
      brightnessctl
      libnotify # notify-send, used by the volume/brightness binds
      playerctl # XF86Audio* media binds
      micro # cheatsheet viewer bound to SUPER+SHIFT+I
      google-chrome # SUPER+F2.. app shortcuts
      adwaita-icon-theme # XCURSOR_THEME / icons
      gnome-themes-extra # GTK_THEME=Adwaita:dark
      nwg-displays # Hyprland-side replacement for wdisplays (kanshi is not usable under Hyprland)
      qt6Packages.qt6ct # QT_QPA_PLATFORMTHEME=qt6ct (desktop/hyprland/hyprland.lua)
      qt6Packages.fcitx5-configtool # Arch aur_desk.list
    ];

    home-manager.users.${username}.home.file = {
      ".config/hypr/hyprland.lua".source = hyprlandLua;
      ".config/hypr/hypridle.conf".source = "${dotfilesPath}/desktop/hyprland/hypridle.conf";
      ".config/hypr/cheatsheet.md".source = "${dotfilesPath}/desktop/hyprland/cheatsheet.md";
      ".config/hypr/scripts/screenshot.sh".source = "${dotfilesPath}/desktop/hyprland/screenshot.sh";
      ".config/waybar/config-hyprland.json".source =
        "${dotfilesPath}/desktop/waybar/config-hyprland.json";
      ".config/waybar/power-menu.xml".source = "${dotfilesPath}/desktop/waybar/power-menu.xml";
    };
  };
}
