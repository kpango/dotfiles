{ ... }:

{
  imports = [
    ../intel.nix
  ];

  boot.kernelModules = [ "kvm-intel" ];

  boot.kernelParams = [
    "i915.enable_guc=3"
    "i915.enable_fbc=1"
  ];

  # TLP for Laptops
  services.tlp.enable = true;

  # Same as proart: Bluetooth and firmware updates (Arch parity: fwupd).
  hardware.bluetooth.enable = true;
  # Wi-Fi (iwlwifi), Bluetooth, SOF audio and i915 GuC/HuC (i915.enable_guc=3 above) need linux-firmware;
  # no hardware-configuration.nix here sets it (proart enables it in hosts/proart/hardware.nix).
  hardware.enableRedistributableFirmware = true;
  services.fwupd.enable = true;
}
