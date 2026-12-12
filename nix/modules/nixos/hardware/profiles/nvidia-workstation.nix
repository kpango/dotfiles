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

  # Arch nvidia/nvidia-tweaks.conf (the other three options are the shared string in
  # modules/nixos/hardware/nvidia.nix) and Arch nvidia/60-nvidia.rules, installed on p1 and the desk.
  boot.extraModprobeConfig = ''
    options nvidia NVreg_DeviceFilePersistence=1
  '';
  # Runtime PM on bind / always-on on unbind.
  services.udev.extraRules = builtins.readFile "${dotfilesPath}/nvidia/60-nvidia.rules";

  # Docker GPU support
  hardware.nvidia-container-toolkit.enable = true;

  # QEMU VMs have no NVIDIA hardware; qemu-vm.nix replaces videoDrivers with
  # virtio, which breaks the nvidia-container-toolkit driver assertion.
  virtualisation.vmVariant = {
    hardware.nvidia-container-toolkit.enable = lib.mkForce false;
  };

  systemd.services.nvidia-cdi-generate = {
    description = "Regenerate NVIDIA CDI spec for container runtime";
    wantedBy = [ "multi-user.target" ];
    after = [ "systemd-udev-settle.service" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = pkgs.writeShellScript "nvidia-cdi-generate" ''
        mkdir -p /etc/cdi
        ${pkgs.nvidia-container-toolkit}/bin/nvidia-ctk cdi generate \
          --output=/etc/cdi/nvidia.yaml
      '';
    };
  };

  environment.systemPackages = with pkgs; [
    cudaPackages.cudatoolkit
  ];
}
