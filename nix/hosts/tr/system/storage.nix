_:

# The root, /boot, swap and md assembly come from disko (../disk.nix, disko.enableConfig). Only what
# disko does not describe stays here.
{
  # /var/tmp as a small tmpfs (Arch desk/fstab).
  fileSystems."/var/tmp" = {
    device = "tmpfs";
    fsType = "tmpfs";
    options = [
      "nodiratime"
      "noatime"
      "nosuid"
      "nodev"
      "size=64m"
    ];
  };

  boot.supportedFilesystems = [
    "xfs"
    "vfat"
    "ext4"
    "erofs"
  ];
}
