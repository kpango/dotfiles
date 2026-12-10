{ pkgs, ... }:

# Tools the Arch desktop installs (arch/pkg.list, arch/aur_desk.list) that neither home.packages
# nor the other modules provide. Imported by every host through ./default.nix: only drivers and
# the Linux UI may differ between hosts, not the tool set.
# Only what has a consumer or an Arch-list entry is kept. Dropped on purpose: alacritty/kitty
# (ghostty is the terminal), pass (password-store is in home.packages), autoconf/automake
# (core/system.nix), bind/tcpdump/gdb/strace/ffmpeg (no consumer here, not in the Arch lists; use
# `nix shell` ad hoc). Also skipped: starship/thefuck (replaced by prmt/pay-respects), avr-gcc
# (decide per host), psd (psd.conf targets google-chrome-beta), ventoy (marked insecure in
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
    speedtest-cli
    iperf3
    libva-utils
    # `sensors`: the Waybar temperature module's on-click (arch/waybar-hyprland.json) and zsh/20-os-arch.zsh
    lm_sensors
    # sbin-style system tools
    ethtool # arch/systemd/tailscale-gro.service
    mdadm
    nvme-cli
    parted
    smartmontools
    powertop
    acpica-tools # acpica (aur_desk.list)
    sysfsutils
  ];
}
