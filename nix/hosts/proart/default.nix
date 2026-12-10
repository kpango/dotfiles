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
    ./hyprland.nix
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

  # The shared system.nix keeps the RTC in local time (dual-boot hosts). proart is a single-OS
  # install whose RTC holds UTC, so reading it as JST made every boot start 9 hours ahead
  # (journal timestamps in the "future") until NTP stepped the clock back.
  time.hardwareClockInLocalTime = false;

  # Remote maintenance goes through Tailscale SSH only: no sshd on this host (the `--ssh` flag is
  # shared, modules/nixos/network/ssh.nix).
  services.openssh.enable = lib.mkForce false;

  # ── Network performance (Wi-Fi only laptop: MT7925 on wlan0, MTU 1500; tailnet MTU 1280) ──
  # Power save was on (`iw dev wlan0 get power_save`): it adds latency and throttles bursts.
  networking.networkmanager.wifi.powersave = false;
  networking.wireless.iwd.settings.DriverQuirks.PowerSaveDisable = "*";
  # dockers/daemon.json sets mtu 9000 for the jumbo-frame Arch desk; on this Wi-Fi host that
  # exceeds the uplink MTU (1500) and breaks/slows registry traffic from containers and buildkit.
  virtualisation.docker.daemon.settings.mtu = lib.mkForce 1500;

  # ── NextDNS enforcement ──
  # resolved already speaks DoT to NextDNS only (modules/nixos/network/resolved.nix) and the
  # tailnet's resolver is NextDNS too. Close the two remaining leaks:
  # 1. Chrome's built-in DoH would bypass the system resolver (and its cache) entirely.
  environment.etc."opt/chrome/policies/managed/dns.json".text = builtins.toJSON {
    DnsOverHttpsMode = "off";
  };
  # 2. Plain DNS (53) from this host: only loopback, the tailnet (MagicDNS 100.100.100.100, split-DNS
  #    resolvers behind tailscale0) and Tailscale's own ts.net resolvers may use it. Everything else is
  #    rejected, so no application can silently ask the router or a public resolver.
  networking.firewall.extraCommands = ''
    for ipt in iptables ip6tables; do
      for p in udp tcp; do
        while $ipt -w -D OUTPUT -p $p --dport 53 -j nixos-dns-guard 2>/dev/null; do :; done
      done
      $ipt -w -F nixos-dns-guard 2>/dev/null && $ipt -w -X nixos-dns-guard 2>/dev/null || true
      $ipt -w -N nixos-dns-guard
      $ipt -w -A nixos-dns-guard -o lo -j RETURN
      $ipt -w -A nixos-dns-guard -o tailscale0 -j RETURN
    done
    iptables  -w -A nixos-dns-guard -d 100.100.100.100 -j RETURN
    iptables  -w -A nixos-dns-guard -d 199.247.155.53 -j RETURN
    ip6tables -w -A nixos-dns-guard -d fd7a:115c:a1e0::53 -j RETURN
    ip6tables -w -A nixos-dns-guard -d 2620:111:8007::53 -j RETURN
    for ipt in iptables ip6tables; do
      $ipt -w -A nixos-dns-guard -j REJECT
      for p in udp tcp; do
        $ipt -w -I OUTPUT 1 -p $p --dport 53 -j nixos-dns-guard
      done
    done
  '';
  networking.firewall.extraStopCommands = ''
    for ipt in iptables ip6tables; do
      for p in udp tcp; do
        while $ipt -w -D OUTPUT -p $p --dport 53 -j nixos-dns-guard 2>/dev/null; do :; done
      done
      $ipt -w -F nixos-dns-guard 2>/dev/null && $ipt -w -X nixos-dns-guard 2>/dev/null || true
    done
  '';

  # arch/wireless-regdom (WIRELESS_REGDOM="JP"): regulatory domain for Wi-Fi channels/power.
  hardware.wirelessRegulatoryDatabase = true;
  # mt7925e disable_aspm: ASPM on the MT7925 PCIe link causes latency spikes; costs a little idle power.
  boot.extraModprobeConfig = ''
    options cfg80211 ieee80211_regdom=JP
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
