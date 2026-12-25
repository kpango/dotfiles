{ settings, ... }:

# Provisioning (`make nix/install/nixos` runs the disko script) plus the swap it creates: the
# size follows the RAM (disko/swap-size.nix), and the partition is the hibernation target. The other
# mounts of an installed system are modules/nixos/core/filesystems.nix, which finds the labels this
# layout writes.
{
  disko.enableConfig = false;
  disko.devices = import ../../disko/single-disk.nix {
    inherit settings;
    device = "/dev/nvme0n1";
    swapSize = import ../../disko/swap-size.nix "16G";
  };

  swapDevices = [ { device = "/dev/disk/by-label/swap"; } ];
  boot.resumeDevice = "/dev/disk/by-label/swap";
}
