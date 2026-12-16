{ pkgs, ... }:

# Tools the Arch desktop installs (Arch pkg.list, Arch aur_desk.list) that neither home.packages
# nor the other modules provide. Imported by every host through ./default.nix: only drivers and
# the Linux UI may differ between hosts, not the tool set.
# Only what has a consumer or an Arch-list entry is kept. Dropped on purpose: pass (password-store is in home.packages), autoconf/automake
# (core/system.nix), bind/tcpdump/gdb/strace/ffmpeg (no consumer here, not in the Arch lists; use
# `nix shell` ad hoc). Also skipped: starship/thefuck (replaced by prmt/pay-respects), the AVR toolchain
# (avrdude, avr-gcc/binutils/gdb/libc), ventoy (marked insecure in
# nixpkgs), sway/kanshi/wdisplays (NixOS runs Hyprland only).
{
  environment.systemPackages = with pkgs; [
    pi-coding-agent # `pi` (aur_desk.list); hermes has no nixpkgs package
    rmlint
    mysql-workbench
    speedtest-cli
    # `sensors`: the Waybar temperature module's on-click (desktop/waybar/config-hyprland.json)
    lm_sensors
    # sbin-style system tools
    ethtool # Arch systemd/tailscale-gro.service
    mdadm
    nvme-cli
    parted
    smartmontools
    sysfsutils
    # Arch base/Garuda sets (arch.list, pkg_garuda.list) that nothing else here provides
    xdg-utils
  ];

  # thunar-archive-plugin and thunar-volman (pkg.list): plugins only load through the NixOS module,
  # which also wires the thumbnailer and volume management (gvfs, tumbler).
  programs.thunar = {
    enable = true;
    plugins = with pkgs; [
      thunar-archive-plugin
      thunar-volman
    ];
  };
  # profile-sync-daemon (pkg.list, enabled on p1): the Chrome profile lives in tmpfs and is rsynced back
  # hourly and at logout. The user config is modules/home/dotfiles/linux.nix (Chrome stable; the Arch
  # setup used google-chrome-beta). USE_OVERLAYFS is off: the NixOS module ships no psd-overlay-helper.
  services.psd.enable = true;
  services.gvfs.enable = true;
  services.tumbler.enable = true;
}
