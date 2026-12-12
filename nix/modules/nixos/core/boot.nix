{
  config,
  lib,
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
      # Arch loader/loader.conf: no boot-time cmdline editor (a root shell on an unattended console),
      # widest console mode.
      editor = false;
      consoleMode = "max";
      # arch/loader/loader.conf: only the NixOS generations are listed (no Windows or other OS is installed
      # on any host) and no firmware entries. Not NixOS options: loader.conf is rewritten on every
      # install, so append after it.
      extraInstallCommands = ''
        echo "auto-entries 0" >> /boot/loader/loader.conf
        echo "auto-firmware 0" >> /boot/loader/loader.conf
      '';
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
    # arch/modules-load.d/{i2c_dev,erofs}.conf were installed on every Arch host
    "i2c_dev"
    "erofs"
  ];
  boot.extraModulePackages = [ config.boot.kernelPackages.acpi_call ];
  boot.kernelParams = settings.system.kernel.params;
  boot.blacklistedKernelModules = settings.system.kernel.blacklistedModules;

  # High-performance Sysctls
  boot.kernel.sysctl = settings.system.kernel.sysctl;

  # /var/tmp as a small tmpfs (Arch chroot*.sh); a host that mounts it itself (tr) wins.
  fileSystems."/var/tmp" = lib.mkDefault {
    device = "tmpfs";
    fsType = "tmpfs";
    options = [
      "nodiratime"
      "noatime"
      "nosuid"
      "nodev"
      "size=64m"
    ];
  };

  boot.tmp = {
    useTmpfs = true;
    cleanOnBoot = true;
  };
  boot.supportedFilesystems = [
    "xfs"
  ];
}
