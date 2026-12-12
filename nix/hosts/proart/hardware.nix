{ lib, pkgs, ... }:

# AMD Ryzen AI Max+ 395 (Strix Halo) with the integrated Radeon 8060S, 128 GB unified memory.
# There is no discrete/NVIDIA GPU, so no PRIME or nvidia driver configuration.
{
  boot.initrd.availableKernelModules = [
    "nvme"
    "xhci_pci"
    "thunderbolt"
    "usbhid"
    "usb_storage"
    "sd_mod"
  ];
  boot.initrd.kernelModules = [ "amdgpu" ];
  boot.kernelModules = [ "kvm-amd" ];
  boot.kernelParams = [ "amd_pstate=active" ];

  # amdgpu and the Wi-Fi/Bluetooth chip need redistributable firmware.
  hardware.enableRedistributableFirmware = true;
  # The speakers are SoundWire amps (tas2783) behind the AMD ACP/SOF stack (Arch: sof-firmware).
  # KNOWN ISSUE (2026-12-10, kernel 7.3.6, alsa-ucm-conf 1.2.16.1): PipeWire still offers only a
  # "Dummy Output" (card profile "off"). Findings, so this is not re-investigated from scratch:
  #  - UCM needs sof-soundwire/tas2783.conf, which exists upstream (2026-08-21) but not in 1.2.16.1.
  #    With the upstream tree via ALSA_CONFIG_UCM2 for wireplumber, UCM loads (HiFi: Speaker, Mic,
  #    Headset, Headphones) but is still rejected: the Headphones PCM (rt721-sdca jack, hw:1,0)
  #    fails to open with ENODATA (kernel: rt721-sdca "ASoC error (-61) ... pm_runtime_get") and
  #    tas2783 logs "port N not supported for TX" (-22) on its capture side.
  #  - Forcing the "pro-audio" profile exposes the speaker amp as a sink; verified audibly on
  #    2026-12-11 (both speakers play, via the "Pro 2" sink). It is pinned below as a workaround.
  #    It has no HiFi routing (no jack/speaker auto-switch, no per-port volume). Drop the pin
  #    once a kernel/driver fix and a tas2783 UCM config make the "HiFi" profile usable.
  hardware.firmware = [ pkgs.sof-firmware ];
  # The sink runs at a fixed 48 kHz, so 44.1 kHz sources (most music) are resampled. PipeWire's
  # default resample.quality is 4; 10 is the best speexdsp/soxr-class setting for a few % CPU.
  # Applies to PulseAudio clients (Chrome/YouTube etc.), which is where nearly all playback comes from.
  services.pipewire.extraConfig.pipewire-pulse."92-resample-quality" = {
    "stream.properties" = {
      "resample.quality" = 10;
    };
  };
  services.pipewire.wireplumber.extraConfig."51-proart-sdw-pro-audio" = {
    "monitor.alsa.rules" = [
      {
        matches = [ { "device.name" = "alsa_card.pci-0000_c4_00.5-platform-amd_sdw"; } ];
        actions.update-props."device.profile" = "pro-audio";
      }
      # The tas2783 SmartAmp capture PCM (current/voltage sense, pro-input-3) cannot start
      # ("port 2 not supported for TX", hw_params -EINVAL), and the failed open's hw_free powers the
      # speaker amps off (SDCA PDE23 -> OFF) while the playback stream keeps running, i.e. silence
      # until the playback stream is reopened. It is also the default source, so pavucontrol (the
      # Waybar volume click) and anything else that records opens it. Verified 2026-12-11:
      # PDE23 00 during playback, 03 right after opening it. Keep it hidden until the driver is fixed.
      {
        matches = [ { "node.name" = "alsa_input.pci-0000_c4_00.5-platform-amd_sdw.pro-input-3"; } ];
        actions.update-props."node.disabled" = true;
      }
    ];
  };
  # Arch parity: fwupd (firmware updates).
  services.fwupd.enable = true;
  # irqbalance is off: on this single-package APU it logged ~30 "Cannot change IRQ N affinity:
  # Permission denied" warnings per boot (amdgpu/PCIe MSI vectors the kernel manages itself) for no
  # gain.
  services.irqbalance.enable = false;
  hardware.cpu.amd.updateMicrocode = true;
  hardware.bluetooth.enable = true;
  # blueman-manager: pairing UI opened from the Waybar bluetooth module.
  services.blueman.enable = true;

  services.xserver.videoDrivers = [ "amdgpu" ];

  # Laptop power management: power-profiles-daemon (TLP would conflict with it).
  services.power-profiles-daemon.enable = true;
  services.tlp.enable = lib.mkForce false;
  services.thermald.enable = lib.mkForce false;
}
