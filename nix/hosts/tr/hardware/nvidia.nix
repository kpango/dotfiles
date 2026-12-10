{
  config,
  pkgs,
  lib,
  dotfilesPath,
  ...
}:

# tr's NVIDIA deltas (desktop Threadripper: proprietary driver, no Prime offload, no power
# management, always on). The driver selection, modesetting, container toolkit, CDI generation and the
# CUDA toolkit come from the shared profile; the module unload on shutdown and the
# shared modprobe options from modules/nixos/hardware/nvidia.nix; hardware.graphics from
# modules/nixos/hardware/opengl.nix.
{
  imports = [ ../../../modules/nixos/hardware/profiles/nvidia-workstation.nix ];

  hardware.nvidia = {
    open = false;
    powerManagement.enable = false;
    powerManagement.finegrained = false;
    package = config.boot.kernelPackages.nvidiaPackages.stable;
  };

  boot.blacklistedKernelModules = lib.mkAfter [ "nouveau" ];

  # nvidia_drm.modeset=1 is also set via kernelParams; kept here for completeness
  boot.extraModprobeConfig = ''
    # The Arch desk's /etc/modprobe.d/nvidia-tweaks.conf also sets this one (the shared settings
    # string in modules/nixos/hardware/nvidia.nix has the other three).
    options nvidia NVreg_DeviceFilePersistence=1
    blacklist nouveau
    options nouveau modeset=0
  '';

  # Runtime PM on bind / always-on on unbind (Arch: /etc/udev/rules.d/60-nvidia.rules).
  services.udev.extraRules = builtins.readFile "${dotfilesPath}/nvidia/60-nvidia.rules";

  environment.systemPackages = with pkgs; [
    nvtop # replaces nvtopPackages.nvidia (supports all GPU families)
  ];

  hardware.graphics.extraPackages = with pkgs; [
    egl-wayland
    libvdpau-va-gl
  ];
}
