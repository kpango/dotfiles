_:

# The root, /boot, swap and md assembly come from disko (../disk.nix, disko.enableConfig). Only what
# disko does not describe stays here.
{
  # /var/tmp tmpfs comes from modules/nixos/core/boot.nix (shared default).

  boot.supportedFilesystems = [
    "xfs"
    "vfat"
    "ext4"
    "erofs"
  ];
}
