{
  lib,
  pkgs,
  settings,
  ...
}:

{
  # Interface names via udev rules in hardware/default.nix; NetworkManager itself (dns, wifi
  # backend, bridge, capabilities) is the shared modules/nixos/network/networkmanager.nix.

  # Arch systemd/tailscale-gro.service: UDP GRO forwarding on the bond carrying the tailnet traffic
  # (https://tailscale.com/kb/1320/performance-best-practices).
  systemd.services.tailscale-gro = {
    description = "Tailscale UDP GRO forwarding optimization (bond0)";
    documentation = [ "https://tailscale.com/kb/1320/performance-best-practices" ];
    wants = [ "sys-subsystem-net-devices-bond0.device" ];
    after = [ "sys-subsystem-net-devices-bond0.device" ];
    wantedBy = [ "multi-user.target" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${pkgs.ethtool}/bin/ethtool -K bond0 rx-udp-gro-forwarding on rx-gro-list off";
    };
  };

  # tr is the subnet router for the home LAN (tailscale/setup.sh advertised it; the other hosts only
  # consume routes). useRoutingFeatures = "server" turns on IP forwarding and the UDP GRO settings.
  services.tailscale = {
    useRoutingFeatures = "server";
    extraSetFlags = [
      "--advertise-routes=10.0.0.0/24"
      # The Arch node also offered itself as an exit node (0.0.0.0/0, ::/0); approve it in the admin
      # console after the first `tailscale up`.
      "--advertise-exit-node"
    ];
  };

  # systemd-networkd manages bonding + sfp slaves.
  # NetworkManager handles eth0 (backup/DHCP).
  networking.useNetworkd = true;

  # The shared unmanaged list (docker0, virbr0) plus the bond and its slaves.
  networking.networkmanager.unmanaged = [
    "interface-name:sfp0"
    "interface-name:sfp1"
    "interface-name:bond0"
  ];

  # ────────────────────────────────────────────────
  # Bond master: 802.3ad LACP
  # ────────────────────────────────────────────────
  systemd.network.netdevs."10-bond0" = {
    netdevConfig = {
      Name = "bond0";
      Kind = "bond";
    };
    bondConfig = {
      Mode = "802.3ad";
      TransmitHashPolicy = "encap3+4";
      MIIMonitorSec = "100ms";
      LACPTransmitRate = "fast";
      AdSelect = "stable";
      MinLinks = 1;
      AllSlavesActive = true;
      UpDelaySec = "0ms";
      DownDelaySec = "0ms";
      ResendIGMP = 1;
    };
  };

  # bond0: static IP, MTU 9000
  systemd.network.networks."10-bond0" = {
    matchConfig.Name = "bond0";
    networkConfig = {
      Address = "${settings.network.bond0.address}/${toString settings.network.bond0.prefixLength}";
      Gateway = settings.network.bond0.gateway;
      DNS = settings.network.nameservers;
      IPv6AcceptRA = false;
      LinkLocalAddressing = "no";
      DHCP = "no";
    };
    linkConfig = {
      MTUBytes = "9000";
      MACAddress = settings.network.bond0.mac;
    };
    routingPolicyRules = [ ];
  };

  # ────────────────────────────────────────────────
  # Bond slaves: sfp0 / sfp1 (Intel X710 SFP+)
  # ────────────────────────────────────────────────
  systemd.network.networks."11-sfp0" = {
    matchConfig = {
      Name = "sfp0";
      MACAddress = settings.network.interfaces.sfp0;
    };
    networkConfig.Bond = "bond0";
    linkConfig.MTUBytes = "9000";
  };

  systemd.network.networks."11-sfp1" = {
    matchConfig = {
      Name = "sfp1";
      MACAddress = settings.network.interfaces.sfp1;
    };
    networkConfig.Bond = "bond0";
    linkConfig.MTUBytes = "9000";
  };

  # ────────────────────────────────────────────────
  # eth0: Intel I211 1GbE backup (DHCP, low metric)
  # ────────────────────────────────────────────────
  systemd.network.networks."50-eth0" = {
    matchConfig = {
      Name = "eth0";
      MACAddress = settings.network.interfaces.eth0;
    };
    networkConfig = {
      DHCP = "yes";
      IPv6AcceptRA = true;
    };
    dhcpV4Config.RouteMetric = 999;
  };

  # ────────────────────────────────────────────────
  # Firewall: modules/nixos/network/firewall.nix plus tr's own rules (ping allowed here)
  # ────────────────────────────────────────────────
  networking.firewall = {
    allowPing = lib.mkForce true;
    extraCommands = ''
      iptables -I INPUT -i bond0 -j ACCEPT || true
      iptables -I FORWARD -i docker0 -j ACCEPT || true
      iptables -I FORWARD -o docker0 -j ACCEPT || true
    '';
  };

  # ────────────────────────────────────────────────
  # Kernel sysctl — tuned for 10GbE bonded link
  # ────────────────────────────────────────────────
  # mkOverride 90: tr's values win over the shared settings.system.kernel.sysctl (modules/nixos/core/boot.nix)
  # where they differ; keys only the shared set has (fs.file-max, ...) still apply.
  boot.kernel.sysctl = lib.mapAttrs (_: lib.mkOverride 90) {
    # Only the values that differ from the shared settings (core/settings/system.nix kernel.sysctl)
    # or that no other host sets are listed here; an entry equal to the shared value is not repeated.
    "kernel.kptr_restrict" = 1;
    "kernel.panic_on_oops" = 1;

    # The values below are those running on the Arch desk (network/sysctl/sysctl.conf), which is what
    # this machine was tuned with; the former 600/8000/16384 were network/sysctl/tr-sysctl.conf.
    "net.core.dev_weight" = 500;
    "net.core.netdev_budget" = 3000;
    "net.core.netdev_budget_usecs" = 12000;
    "net.core.netdev_max_backlog" = 32768;
    "net.core.optmem_max" = 131072;
    "net.core.rmem_max" = 67108864;
    "net.core.rps_sock_flow_entries" = 131072;
    "net.core.wmem_max" = 67108864;

    "net.ipv4.neigh.default.gc_thresh1" = 8192;
    "net.ipv4.neigh.default.gc_thresh2" = 32768;
    "net.ipv4.neigh.default.gc_thresh3" = 65536;

    "net.ipv4.tcp_adv_win_scale" = -2;
    "net.ipv4.tcp_rmem" = "4096 87380 67108864";
    "net.ipv4.tcp_wmem" = "4096 87380 67108864";
    "net.ipv4.udp_rmem_min" = 65536;
    "net.ipv4.udp_wmem_min" = 65536;

    "net.ipv4.tcp_autocorking" = 0;
    "net.ipv4.tcp_limit_output_bytes" = 8388608;
    "net.ipv4.tcp_min_tso_segs" = 10;
    "net.ipv4.tcp_tso_win_divisor" = 8;

    "net.netfilter.nf_conntrack_max" = 4194304;

    "vm.dirty_background_bytes" = 4294967296;
    "vm.dirty_bytes" = 17179869184;
    "vm.min_free_kbytes" = 2097152;
    "vm.page-cluster" = 0;
    "vm.compaction_proactiveness" = 0;

    "net.ipv6.neigh.default.gc_thresh1" = 8192;
    "net.ipv6.neigh.default.gc_thresh2" = 32768;
    "net.ipv6.neigh.default.gc_thresh3" = 65536;

    "fs.aio-max-nr" = 1048576;
  };

  # mkForce: tr maps its own name to the bond address, not to the shared loopback entries.
  networking.extraHosts = lib.mkForce (
    lib.concatStringsSep "\n" [
      "127.0.0.1 localhost"
      "::1       localhost"
      "${settings.network.bond0.address} desk-threadripper desk-threadripper.local"
      settings.network.extraHosts
    ]
  );
}
