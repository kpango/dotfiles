{ pkgs, ... }:

# Tools the Arch desktop installs (Arch pkg.list, Arch aur_desk.list) that neither home.packages
# nor the other modules provide. Imported by every host through ./default.nix: only drivers and
# the Linux UI may differ between hosts, not the tool set.
# Only what has a consumer or an Arch-list entry is kept. Dropped on purpose: pass (password-store is in home.packages), autoconf/automake
# (core/system.nix), bind/tcpdump/gdb/strace/ffmpeg (no consumer here, not in the Arch lists; use
# `nix shell` ad hoc). Also skipped: starship/thefuck (replaced by prmt/pay-respects), avr-gcc
# (see the avr-* entries below), ventoy (marked insecure in
# nixpkgs), sway/kanshi/wdisplays (NixOS runs Hyprland only).
{
  environment.systemPackages = with pkgs; [
    pi-coding-agent # `pi` (aur_desk.list); hermes has no nixpkgs package
    imv
    helvum
    ranger
    rmlint
    mysql-workbench
    keymapp
    ggshield
    delta
    avrdude
    # avr-gcc/binutils/gdb/libc of aur_desk.list and pkg_p1.list (nixpkgs has no top-level avr-* attrs)
    pkgsCross.avr.buildPackages.gcc
    pkgsCross.avr.buildPackages.binutils
    pkgsCross.avr.buildPackages.gdb
    pkgsCross.avr.avrlibc
    speedtest-cli
    iperf3
    libva-utils
    # `sensors`: the Waybar temperature module's on-click (desktop/waybar/config-hyprland.json)
    lm_sensors
    # sbin-style system tools
    ethtool # Arch systemd/tailscale-gro.service
    mdadm
    nvme-cli
    parted
    smartmontools
    powertop
    acpica-tools # acpica (aur_desk.list)
    sysfsutils
    # Arch base/Garuda sets (arch.list, pkg_garuda.list) that nothing else here provides
    man-pages
    man-pages-posix
    m4
    libtool
    net-tools
    xdg-utils
    inxi
    # archive formats (unzip/zip/unrar are in home.packages); p7zip is marked insecure in nixpkgs
    _7zz
    unar
    lrzip
    lzop
    lzip
    lhasa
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
