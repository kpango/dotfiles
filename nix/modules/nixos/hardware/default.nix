{ lib, ... }:

{
  imports = [
    ./nvidia.nix
    ./opengl.nix
    ./power.nix
    ./udev.nix
    ./time.nix
    ./maintenance.nix
    ./mdadm.nix
    ./cpu-performance.nix
    ./tmp-orphan-clean.nix
  ];

  # linux-firmware (Arch: linux-firmware, sof-firmware, alsa-firmware) and fwupd on every host; also
  # what applies the CPU microcode (hardware.cpu.*.updateMicrocode is gated on redistributable
  # firmware), which tr lacked. The laptop profiles and proart set the same values themselves.
  hardware.enableRedistributableFirmware = lib.mkDefault true;
  services.fwupd.enable = lib.mkDefault true;
}
