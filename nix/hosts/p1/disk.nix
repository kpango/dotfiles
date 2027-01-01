{ settings, ... }:

# Arch install_p1.sh: ESP + RAID0 member on one 2 TB Samsung 970 EVO Plus, swap + RAID0 member on the
# other (by serial: the kernel numbers the two identical drives differently from boot to boot, and the
# installed p1 already has them the other way round from nvme0n1/nvme1n1 here). disko also
# generates this host's fileSystems, swap, resume device and mdadm assembly (disko.enableConfig),
# so core/filesystems.nix stands down (it checks the same option).
{
  disko.devices = import ../../disko/raid0-swap.nix {
    inherit settings;
    espDevice = "/dev/disk/by-id/nvme-Samsung_SSD_970_EVO_Plus_2TB_S4J4NJ0N311458W";
    swapDevice = "/dev/disk/by-id/nvme-Samsung_SSD_970_EVO_Plus_2TB_S4J4NJ0N311460R";
  };
  boot.initrd.availableKernelModules = [ "raid0" ];
}
