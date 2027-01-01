{ lib, settings, ... }:

# Arch install_desk.sh's layout (the same two-NVMe RAID0 + swap as p1). disko both provisions the disks
# (`make nix/install/nixos NIX_HOST_NAME=tr`) and generates this host's fileSystems, swap and md assembly
# (disko.enableConfig), so a wipe and reinstall needs no UUID to be copied back: the old setup pinned the
# UUIDs of the Arch install in system/storage.nix, which a re-provision regenerates.
{
  disko.devices = import ../../disko/raid0-swap.nix {
    inherit settings;
    # By serial, not nvmeNn1: the kernel numbers two identical NVMe drives differently from boot to boot
    # (the ISO and the installed system can disagree), and this layout is destructive. Replacing a
    # drive means updating its id here.
    espDevice = "/dev/disk/by-id/nvme-Seagate_FireCuda_530_ZP1000GM30013_7VQ008G5";
    swapDevice = "/dev/disk/by-id/nvme-Seagate_FireCuda_530_ZP1000GM30013_7VQ008FV";
  };

  # d2a98aaf: tr never hibernates (the unused resume device is dropped); disko would set it.
  boot.resumeDevice = lib.mkForce "";
}
