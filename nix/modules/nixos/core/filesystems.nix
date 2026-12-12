{
  config,
  lib,
  settings,
  ...
}:

# Root and /boot located by label: the layout `make nix/install/nixos` creates (x1, g2, proart; the
# disko layout is disko/single-disk.nix). Kept out of boot.nix so a host with its own disk layout
# (tr: mdadm RAID0, UUID mounts) can still import the rest of ./core. A host whose disko layout
# generates the mounts itself (p1: disko.enableConfig) stands down.
{
  # FileSystems root (assumes generic bootstrap labels)
  fileSystems = lib.mkIf (!config.disko.enableConfig) {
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
