{
  config,
  pkgs,
  settings,
  ...
}:

{
  # Bootloader setup
  boot.loader = {
    systemd-boot = {
      enable = true;
      # Every switch adds a boot entry (kernel + initrd on the 2 GiB ESP); keep the list bounded.
      configurationLimit = 30;
    };
    # Boot straight into the default entry. The menu is still reachable by holding Space (or any
    # key) while the firmware hands over to systemd-boot.
    timeout = 0;
    efi = {
      canTouchEfiVariables = true;
      efiSysMountPoint = "/boot";
    };
  };

  # Kernel configuration (shared)
  boot.kernelPackages = pkgs.linuxPackages_zen;
  boot.kernelModules = [
    "tcp_bbr"
    "nf_conntrack"
    "acpi_call"
  ];
  boot.extraModulePackages = [ config.boot.kernelPackages.acpi_call ];
  boot.kernelParams = settings.system.kernel.params;
  boot.blacklistedKernelModules = settings.system.kernel.blacklistedModules;

  # High-performance Sysctls
  boot.kernel.sysctl = settings.system.kernel.sysctl;

  boot.tmp = {
    useTmpfs = true;
    cleanOnBoot = true;
  };
  boot.supportedFilesystems = [
    "xfs"
  ];
}
