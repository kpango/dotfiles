# Host-only packages (NixOS and nix-darwin). Never in an image: nix/images/checks.nix enforces it.
{ pkgs }:

with pkgs;
{
  # home.packages of every host (modules/home/packages/shared.nix); no Dockerfile installs these.
  cli = [
    btop
    ccache
    fastfetch
    golangci-lint-langserver
    graphviz
    lsof
    neovim
    nmap
    patch
    ruff
    talosctl
    taplo
    tmux-xpanes
    typos
    unrar
    vscode-langservers-extracted
    wakeonlan
    whois
  ];

  # modules/home/packages/linux.nix
  linuxDesktop = [
    discord
    ghostty
    wiremix # PipeWire TUI mixer, replaces pavucontrol (Waybar volume click)
    slack
    zoom-us
  ];

  # modules/home/packages/darwin.nix (atuin is devenv.commonOther.atuin)
  darwinCli = [ reattach-to-user-namespace ];

  # modules/darwin/applications.nix (the cask mapping is documented there)
  darwinApps = [
    discord
    ghostty-bin
    google-chrome
    slack
    tailscale
    vscode
    zoom-us
  ];

  # modules/nixos/core/programs.nix: what a root/rescue shell needs before home-manager is active
  nixosRescue = [
    clang
    file
    gnugrep
    helix
    htop
    iproute2
    openssl
  ];

  # modules/nixos/core/system.nix
  nixosSystem = [
    acpi
    autoconf
    automake
    binutils
    cryptsetup
    dmidecode
    dosfstools
    efibootmgr
    fakeroot
    fwupd
    iptables
    iputils
    lshw
    patchelf
    pciutils
    psmisc
    usbutils
    xfsprogs
  ];

  # modules/nixos/desktop/workstation-packages.nix (see there for what was dropped)
  nixosWorkstation = [
    rmlint
    mysql-workbench
    speedtest-cli
    lm_sensors # Waybar temperature module
    ethtool # Arch systemd/tailscale-gro.service
    mdadm
    nvme-cli
    parted
    smartmontools
    sysfsutils
    xdg-utils
  ];
}
