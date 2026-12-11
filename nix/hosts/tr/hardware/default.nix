{
  pkgs,
  lib,
  settings,
  dotfilesPath,
  ...
}:

let
  # Patched ACPI tables (arch/acpi/*.aml). The kernel overlays an *uncompressed* cpio archive that
  # holds kernel/firmware/acpi/*.aml and is the first initrd segment onto the firmware tables at
  # early boot (CONFIG_ACPI_TABLE_UPGRADE=y on the zen kernel). Arch builds the same layout with
  # the initcpio hook arch/initcpio/install/acpi_override from /etc/acpi_override.
  acpiOverride = pkgs.runCommand "acpi-override.cpio" { nativeBuildInputs = [ pkgs.cpio ]; } ''
    mkdir -p kernel/firmware/acpi
    cp ${dotfilesPath}/arch/acpi/DSDT.aml ${dotfilesPath}/arch/acpi/SSDT7.aml kernel/firmware/acpi/
    find kernel -print0 | sort -z | cpio --null --create --format=newc --reproducible > $out
  '';
in
{
  boot.initrd.prepend = [ "${acpiOverride}" ];

  # ────────────────────────────────────────────────
  # Boot loader
  # ────────────────────────────────────────────────
  boot.loader = {
    systemd-boot = {
      enable = true;
      consoleMode = "max"; # arch/loader/loader.conf: console-mode max
      editor = false;
      # Not NixOS options: loader.conf is rewritten on every install, so append after it.
      extraInstallCommands = ''
        echo "auto-entries 0" >> /boot/loader/loader.conf
        echo "auto-firmware 0" >> /boot/loader/loader.conf
      '';
    };
  };

  # ────────────────────────────────────────────────
  # Kernel
  # ────────────────────────────────────────────────
  # Modules needed in initrd for mdadm RAID0 on NVMe
  boot.initrd.availableKernelModules = [
    "nvme"
    "xhci_pci"
    "ahci"
    "usbhid"
    "usb_storage"
    "sd_mod"
    "md_mod"
    "raid0"
  ];
  boot.initrd.kernelModules = [
    "nvme"
    "raid0"
    "nvidia"
    "nvidia_modeset"
    "nvidia_uvm"
    "nvidia_drm"
  ];

  # Modules loaded post-initrd
  boot.kernelModules = [
    "kvm-amd"
    "nvidia"
    "nvidia_modeset"
    "nvidia_uvm"
    "nvidia_drm"
    "i40e"
    "bonding"
    "erofs"
    "i2c_dev"
    "crypto_user"
  ];

  # Kernel parameters — Threadripper 3990X / TRX40 / RTX 2070 SUPER
  # loglevel=1 as a kernelParam never applied: modules/nixos/core/boot.nix adds loglevel=4 after it and the
  # kernel takes the last one. boot.consoleLogLevel is the option that wins.
  boot.consoleLogLevel = 1;

  boot.kernelParams = [
    "amd_iommu=on"
    "iommu=pt"
    "amd_pstate=disable" # TRX40 CPPC reports 0 for min/max/nominal; active mode fails
    "idle=nomwait" # Use HALT instead of MWAIT for C-state entry on AMD
    "processor.max_cstate=1" # Limit C-states for low-latency workloads
    "pcie_aspm=off" # Disable ASPM; avoids latency jitter on NVMe RAID + X710
    "nvidia_drm.fbdev=1"
    "nvidia_drm.modeset=1"
    "usbcore.autosuspend=-1"
    "vt.global_cursor_default=0"
    "nvme_core.default_ps_max_latency_us=0"
    "rd.driver.blacklist=nouveau"
    "zswap.max_pool_percent=10"
    "acpi_backlight=none"
    # Warm reboot via ACPI or EFI hangs at a black screen on this board; the PCI (CF9) reset comes back
    "reboot=pci"
    # Forced modes of the two 32:9 panels (arch/loader/entries/arch.conf).
    "video=DP-1:5120x1440@60"
    "video=DP-3:5120x1440@60"
  ];

  # nouveau blocked via rd.driver.blacklist kernel param
  boot.blacklistedKernelModules = [
    "eeepc_wmi" # arch/modprobe.d/blacklist-eeepc-wmi.conf
  ];

  boot.supportedFilesystems = [
    "vfat"
    "ext4"
  ];

  boot.tmp.tmpfsSize = "32G";

  # ────────────────────────────────────────────────
  # AMD CPU microcode
  # ────────────────────────────────────────────────
  hardware.cpu.amd.updateMicrocode = true;

  # ────────────────────────────────────────────────
  # Persistent interface names via udev
  # ────────────────────────────────────────────────
  services.udev.extraRules = lib.mkAfter ''
    # Persistent interface names
    SUBSYSTEM=="net", ACTION=="add", ATTR{address}=="${settings.network.interfaces.eth0}", NAME="eth0"
    SUBSYSTEM=="net", ACTION=="add", ATTR{address}=="${settings.network.interfaces.sfp0}", NAME="sfp0"
    SUBSYSTEM=="net", ACTION=="add", ATTR{address}=="${settings.network.interfaces.sfp1}", NAME="sfp1"
  '';
}
