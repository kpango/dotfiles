# Single NVMe layout of `make nix/install/nixos` (x1, g2, proart): 2 GiB ESP, an optional swap
# partition (labelled "swap", the hibernation target) and the XFS root, located by the labels
# modules/nixos/core/filesystems.nix mounts. Replaces Arch install.sh (partition + mkfs).
{
  settings,
  device,
  swapSize ? null,
}:
{
  disk.main = {
    type = "disk";
    inherit device;
    content = {
      type = "gpt";
      partitions = {
        ESP = {
          size = "2G";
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
        root = {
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
      }
      // (
        if swapSize == null then
          { }
        else
          {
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
          }
      );
    };
  };
}
