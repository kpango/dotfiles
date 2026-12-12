{ ... }:

{
  imports = [
    ../intel.nix
  ];

  boot.kernelModules = [ "kvm-intel" ];

  boot.kernelParams = [
    "i915.enable_guc=3"
    "i915.enable_fbc=1"
    # Arch chroot*.sh loader entry, identical on p1, x1 and g2 (the laptops' keyboards and touchpads
    # need the i8042 quirks; USB autosuspend off keeps the dock and input devices awake).
    "acpi.ec_no_wakeup=1"
    "acpi_backlight=native"
    "video.use_native_backlight=1"
    "i8042.nomux=1"
    "i8042.reset=1"
    "psmouse.elantech_smbus=0"
    "psmouse.synaptics_intertouch=1"
    "usbcore.autosuspend=-1"
    "vt.global_cursor_default=0"
    # Laptops have 16-64 GB RAM: cap the zswap pool at 25 % (Arch loader entries; kernel default is 20 %)
    "zswap.max_pool_percent=25"
  ];
  # loglevel=1 of the Arch entry. Not a kernelParam: NixOS puts its own loglevel=4 on the command line.
  boot.consoleLogLevel = 1;
  # Early KMS (mkinitcpio MODULES=(i915 ...)): the console switches to the native mode in the initrd.
  boot.initrd.kernelModules = [ "i915" ];

  # Intel Wi-Fi (Arch chroot*.sh /etc/modprobe.d/iwlwifi.conf). p1 appends its own extra options.
  boot.extraModprobeConfig = ''
    options iwlwifi 11n_disable=1 swcrypto=0 bt_coex_active=0 power_save=0 uapsd_disable=1
    options iwlmvm power_scheme=1 bt_coex_active=0
    options cfg80211 ieee80211_regdom=JP
  '';
  # Arch wireless-regdom (WIRELESS_REGDOM="JP"), as on proart.
  hardware.wirelessRegulatoryDatabase = true;

  # TLP for Laptops
  services.tlp.enable = true;

  # Same as proart: Bluetooth and firmware updates (Arch parity: fwupd).
  hardware.bluetooth.enable = true;
  # blueman-manager: pairing UI opened from the Waybar bluetooth module.
  services.blueman.enable = true;
  # Wi-Fi (iwlwifi), Bluetooth, SOF audio and i915 GuC/HuC (i915.enable_guc=3 above) need linux-firmware;
  # no hardware-configuration.nix here sets it (proart enables it in hosts/proart/hardware.nix).
  hardware.enableRedistributableFirmware = true;
  services.fwupd.enable = true;
}
