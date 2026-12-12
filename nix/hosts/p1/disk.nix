{ settings, ... }:

# Arch install_p1.sh: ESP + RAID0 member on nvme0n1, swap + RAID0 member on nvme1n1. disko also
# generates this host's fileSystems, swap, resume device and mdadm assembly (disko.enableConfig),
# so core/filesystems.nix stands down (it checks the same option).
{
  disko.devices = import ../../disko/raid0-swap.nix {
    inherit settings;
    espDevice = "/dev/nvme0n1";
    swapDevice = "/dev/nvme1n1";
  };
  boot.initrd.availableKernelModules = [ "raid0" ];
}
