{ pkgs, lib, ... }:

# tr's NVIDIA deltas (desktop Threadripper, RTX 2070: open kernel modules, no Prime offload, no power
# management, always on). The driver selection, modesetting, container toolkit, CDI generation and the
# CUDA toolkit come from the shared profile; the module unload on shutdown and the
# shared modprobe options from modules/nixos/hardware/nvidia.nix; hardware.graphics from
# modules/nixos/hardware/opengl.nix.
{
  imports = [ ../../../modules/nixos/hardware/profiles/nvidia-workstation.nix ];

  hardware.nvidia = {
    # RTX 2070 (Turing): supported by NVIDIA's open kernel modules, which are the upstream default since
    # driver 560 and what p1 already uses.
    open = true;
    powerManagement.enable = false;
    powerManagement.finegrained = false;
    branch = "stable";
  };

  boot.blacklistedKernelModules = lib.mkAfter [ "nouveau" ];

  # nvidia_drm.modeset=1 is also set via kernelParams; kept here for completeness
  # (NVreg_DeviceFilePersistence and the 60-nvidia.rules udev rule are in the shared profile)
  boot.extraModprobeConfig = ''
    blacklist nouveau
    options nouveau modeset=0
  '';

  environment.systemPackages = with pkgs; [
    nvtop # replaces nvtopPackages.nvidia (supports all GPU families)
  ];

  hardware.graphics.extraPackages = with pkgs; [
    egl-wayland
    egl-gbm # Arch aur_desk.list
    egl-x11
    libvdpau-va-gl
  ];
}
