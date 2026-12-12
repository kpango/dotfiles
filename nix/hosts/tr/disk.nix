{ settings, ... }:

# Provisioning only: Arch install_desk.sh's layout for a rebuild from scratch. The running host
# mounts by the UUIDs of its existing disks (system/storage.nix), which a re-provision regenerates;
# after one, copy the new UUIDs (blkid, mdadm --detail --scan) into storage.nix.
{
  disko.enableConfig = false;
  disko.devices = import ../../disko/raid0-swap.nix {
    inherit settings;
    espDevice = "/dev/nvme0n1";
    swapDevice = "/dev/nvme1n1";
  };
}
