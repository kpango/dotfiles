{ settings, ... }:

# Root and /boot located by label: the layout `make nix/install/nixos` creates (p1, x1, g2, proart).
# Kept out of boot.nix so a host with its own disk layout (tr: mdadm RAID0, UUID mounts) can still
# import the rest of ./core.
{
  # FileSystems root (assumes generic bootstrap labels)
  fileSystems = {
    "/" = {
      device = "/dev/disk/by-label/${settings.system.disks.rootLabel}";
      fsType = "xfs";
      options = settings.system.disks.rootOptions;
    };
    "/boot" = {
      device = "/dev/disk/by-label/${settings.system.disks.bootLabel}";
      fsType = "vfat";
      options = settings.system.disks.bootOptions;
    };
  };
}
