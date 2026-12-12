{ ... }:

{
  imports = [
    ../../modules/nixos/hardware/profiles/thinkpad-laptop.nix
    ../../modules/nixos/hardware/profiles/nvidia-workstation.nix
  ];

  # ThinkPad P1 Specific Kernel Params
  boot.kernelParams = [
    "acpi_osi=!"
    "acpi_osi=\"Windows 2013\""
    "iommu=force,merge,nopanic,nopt"
    "mitigations=off"
    "swiotlb=noforce"
    "sysrq_always_enabled=1"
    "nvidia-drm.modeset=1"
    "mem_sleep_default=deep"
    "intel_pstate=active"
  ];

  # Intel Wi-Fi: the common options are in profiles/intel-laptop.nix; these two are p1's own
  # (Arch chroot_p1.sh).
  boot.extraModprobeConfig = ''
    options iwlwifi d0i3_disable=1 lar_disable=1
  '';

  # arch/chroot_p1.sh enabled cpu-performance.service
  custom.cpuPerformance.enable = true;

  hardware.nvidia = {
    # NVIDIA Prime offload disabled until PCI Bus IDs are filled in.
    # Run: sudo lshw -c display  (look for "bus info: pci@0000:XX:YY.Z")
    # Then set intelBusId / nvidiaBusId and re-enable offload.
    # prime.offload.enable = true;
    # prime.intelBusId = "PCI:0:2:0";
    # prime.nvidiaBusId = "PCI:1:0:0";
    powerManagement.enable = true;
    powerManagement.finegrained = false;
    open = true;
  };
}
