{ lib, ... }:

{
  imports = [
    ../../modules/nixos/hardware/profiles/thinkpad-laptop.nix
  ];

  # thinkfan on the X1 Carbon Gen 9 (Tiger Lake): read only the ThinkPad EC sensors. The shared list
  # also reads thermal_zone0/temp, whose number and type differ per platform (with DPTF it can be a
  # zone without a temp file) and makes thinkfan fail at boot. /proc/acpi/ibm/thermal covers the CPU.
  services.thinkfan.sensors = lib.mkForce [
    {
      type = "tpacpi";
      query = "/proc/acpi/ibm/thermal";
      indices = [
        0
        1
      ];
    }
  ];

  # ThinkPad X1 Carbon Gen 9 specific kernels/tools
  boot.kernelParams = [
    "i915.fastboot=1"
    "mem_sleep_default=s2idle"
    "idle=nomwait" # Arch chroot.sh
  ];
}
