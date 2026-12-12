{
  lib,
  settings,
  ...
}:

# Host: tr (desk-threadripper)
# Hardware: AMD Ryzen Threadripper 3990X (64C/128T), 251 GB RAM
#           Dual Intel X710 10GbE SFP+ bonded 802.3ad (bond0)
#           NVIDIA RTX 2070 (open kernel modules)
#           NVMe RAID0 root (mdadm /dev/md0), swap on /dev/nvme1n1p1
#
# tr takes every shared module except the two that assume the label-based disk layout and the
# autostarted k3s: ./core without filesystems.nix (its mdadm/UUID mounts are in ./system/storage.nix)
# and no virtualization/k3s.nix. Everything below is tr's own hardware or tuning.
{
  imports = [
    # ── Shared cross-host modules ─────────────────────────────────────────
    ../../core/common.nix
    ../../modules/nixos/core
    ../../modules/nixos/desktop
    ../../modules/nixos/hardware
    ../../modules/nixos/network
    ../../modules/nixos/virtualization/docker.nix

    # ── Threadripper-specific modules ─────────────────────────────────────
    ./hardware/default.nix
    ./hardware/nvidia.nix
    ./networking/default.nix
    ./networking/x710-tuning.nix
    ./system/performance.nix
    ./system/storage.nix
    ./disk.nix
  ];

  # High-parallelism nix settings for 64-core Threadripper.
  nix.settings = {
    cores = 128;
    max-jobs = lib.mkDefault 64;
  };

  # Login: the password hash file declared in modules/nixos/core/security.nix (console / greetd);
  # remote access is Tailscale SSH (the shared --ssh flag in
  # modules/nixos/network/ssh.nix; there is no sshd). The node must join the tailnet once (`sudo tailscale up`) and the
  # tailnet ACL must allow SSH to it.

  services.xserver = {
    enable = true;
    xkb.layout = settings.desktop.keyboard.layout;
    xkb.options = settings.desktop.keyboard.options;
  };
  # Session (greetd + tuigreet -> start-hyprland) comes from modules/nixos/desktop/hyprland.nix.

  boot.kernelModules = lib.mkAfter [
    "vfio"
    "vfio_pci"
  ];

  boot.kernelParams = lib.mkAfter [
    "rcu_nocbs=1-127"
    "rcu_nocb_poll"
    "mitigations=off" # Arch loader/entries/arch.conf; deliberate on this single-user workstation
  ];

  services.smartd = {
    enable = true;
    autodetect = true;
  };
}
