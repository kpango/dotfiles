# Two-NVMe layout of Arch install_p1.sh and Arch install_desk.sh (p1, tr):
#   disk1: ESP | raid member        disk2: swap | raid member
#   md0 = RAID0 (512 KiB chunk, metadata 1.2) carrying a GPT whose single partition is the XFS root.
# ESP and swap are the same size on purpose: RAID0 members must match, so a smaller ESP would leave
# the difference on the larger member unused. Boot and swap are labelled; root is mounted through
# the md partition.
{
  settings,
  espDevice,
  swapDevice,
  # Both default to the RAM-derived size (disko/swap-size.nix); equal on purpose, see above.
  swapSize ? import ./swap-size.nix "64G",
  espSize ? swapSize,
}:
let
  raidMember = {
    size = "100%";
    content = {
      type = "mdraid";
      name = "md0";
    };
  };
in
{
  disk = {
    esp = {
      type = "disk";
      device = espDevice;
      content = {
        type = "gpt";
        partitions = {
          ESP = {
            size = espSize;
            type = "EF00";
            content = {
              type = "filesystem";
              format = "vfat";
              mountpoint = "/boot";
              mountOptions = settings.system.disks.bootOptions;
              extraArgs = [
                "-n"
                settings.system.disks.bootLabel
              ];
            };
          };
          raid = raidMember;
        };
      };
    };
    swap = {
      type = "disk";
      device = swapDevice;
      content = {
        type = "gpt";
        partitions = {
          swap = {
            size = swapSize;
            content = {
              type = "swap";
              resumeDevice = true;
              extraArgs = [
                "-L"
                "swap"
              ];
            };
          };
          raid = raidMember;
        };
      };
    };
  };

  mdadm.md0 = {
    type = "mdadm";
    level = 0;
    metadata = "1.2";
    extraArgs = [ "--chunk=512" ];
    content = {
      type = "gpt";
      partitions.root = {
        size = "100%";
        content = {
          type = "filesystem";
          format = "xfs";
          mountpoint = "/";
          mountOptions = settings.system.disks.rootOptions;
          extraArgs = [
            "-L"
            settings.system.disks.rootLabel
          ];
        };
      };
    };
  };
}
