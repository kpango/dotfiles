{ settings, ... }:

# Provisioning only (`make nix/install/nixos` runs the disko script): the mounts of an installed
# system are modules/nixos/core/filesystems.nix, which finds the labels this layout writes.
{
  disko.enableConfig = false;
  disko.devices = import ../../disko/single-disk.nix {
    inherit settings;
    device = "/dev/nvme0n1";
  };
}
