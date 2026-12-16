{
  lib,
  pkgs,
  username,
  ...
}:

# Host: proart
# Hardware: AMD Ryzen AI Max+ 395 + Radeon 8060S (iGPU only), 128 GB RAM.
# Root/boot are located by label (modules/nixos/core/boot.nix: "root" XFS, "boot" vfat).
{
  imports = [
    ./hardware.nix
    ./disk.nix
  ];

  # k3s stays installed but is started by hand (`sudo systemctl start k3s`). Autostarting it hung
  # boot: its embedded etcd (--cluster-init) recorded the Wi-Fi DHCP address as the peer URL, the
  # lease changed (10.0.3.57 -> 10.0.3.29), etcd then rejected the node ("not a member of the etcd
  # cluster") and Type=notify kept the unit "starting" forever, so multi-user.target never finished.
  # If it is started again after an IP change, run `k3s server --cluster-init --cluster-reset ...` once.
  systemd.services.k3s.wantedBy = lib.mkForce [ ];

  # Quiet, fast boot: nothing the kernel/initrd/systemd print reaches the console (the journal still
  # has everything: `journalctl -b -k`). Hold Space for the boot menu and use `dmesg` / journalctl to
  # inspect the (firmware/driver) errors that are otherwise only noise on screen.
  boot.consoleLogLevel = 0;
  boot.kernelParams = [
    "systemd.show_status=false"
    "rd.systemd.show_status=false"
    "udev.log_level=3"
    "rd.udev.log_level=3"
  ];

  # The login password hash (/etc/secrets/<user>.passwd) and linger are declared for every host in
  # modules/nixos/core/security.nix.

  # ── Network performance (Wi-Fi only laptop: MT7925 on wlan0, MTU 1500; tailnet MTU 1280) ──
  # Power save was on (`iw dev wlan0 get power_save`): it adds latency and throttles bursts.
  # Wi-Fi power save is off for every host (modules/nixos/network/wifi.nix).
  # dockers/daemon.json sets mtu 9000 for the jumbo-frame Arch desk; on this Wi-Fi host that
  # exceeds the uplink MTU (1500) and breaks/slows registry traffic from containers and buildkit.
  virtualisation.docker.daemon.settings.mtu = lib.mkForce 1500;

  # DNS enforcement (NextDNS-only, DoH off, port-53 guard) is shared: modules/nixos/network/dns-guard.nix.

  # mt7925e disable_aspm: ASPM on the MT7925 PCIe link causes latency spikes; costs a little idle power.
  boot.extraModprobeConfig = ''
    options mt7925e disable_aspm=1
  '';

  # ghostty.conf (shared, font-size = 14) ends with `config-file = "?config.local"`; this host's
  # override is 2pt larger. Ghostty resolves that path next to ~/.config/ghostty/config (the symlink).
  home-manager.users.${username}.home.file.".config/ghostty/config.local".text = ''
    font-size = 16
  '';

  # Local LLM serving is shared (modules/nixos/core/ollama.nix); this box runs it on the GPU.
  # Strix Halo (gfx1151) is not in ROCm's official target list, so the override pins the ISA;
  # 128 GB of unified memory is the point of this box.
  services.ollama = {
    package = pkgs.ollama-rocm;
    rocmOverrideGfx = "11.5.1";
  };
}
