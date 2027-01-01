{
  pkgs,
  lib,
  dotfilesPath,
  ...
}:

{
  services.xserver.videoDrivers = [ "nvidia" ];

  hardware.nvidia = {
    modesetting.enable = true;
    nvidiaSettings = true;
  };

  # Arch nvidia/nvidia-tweaks.conf is the shared string in modules/nixos/hardware/nvidia.nix. Its
  # NVreg_UsePageAttributeTable and NVreg_DeviceFilePersistence are not in driver 620 ("unknown parameter
  # ignored" in the kernel log on p1 and the Arch desk), so they are not set.
  # Arch nvidia/60-nvidia.rules, installed on p1 and the desk: runtime PM on bind / always-on on unbind.
  services.udev.extraRules = builtins.readFile "${dotfilesPath}/nvidia/60-nvidia.rules";

  # Docker GPU support
  hardware.nvidia-container-toolkit.enable = true;

  # QEMU VMs have no NVIDIA hardware; qemu-vm.nix replaces videoDrivers with
  # virtio, which breaks the nvidia-container-toolkit driver assertion.
  virtualisation.vmVariant = {
    hardware.nvidia-container-toolkit.enable = lib.mkForce false;
  };

  # The CDI spec (/run/cdi/nvidia-container-toolkit.json) is generated at boot by the
  # nvidia-container-toolkit-cdi-generator unit that hardware.nvidia-container-toolkit enables. A
  # hand-written nvidia-ctk unit used to duplicate it and crashed (malloc corrupted top size) on p1.

  environment.systemPackages = with pkgs; [
    cudaPackages.cudatoolkit
  ];
}
