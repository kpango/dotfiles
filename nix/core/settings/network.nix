constants:
let
  inherit (constants)
    nextdnsProfileId
    nextdnsHostname
    nextdnsAnycastV4Primary
    nextdnsAnycastV4Secondary
    nextdnsAnycastV6Primary
    nextdnsAnycastV6Secondary
    nextdnsDirectV6Primary
    nextdnsDirectV6Secondary
    portSSH
    portHTTP
    portHTTPS
    portDev3000
    portDev8000
    portDev8080
    portDev8443
    portDev9999
    portSteamRemotePlayTCP1
    portSteamRemotePlayTCP2
    portSteamRemotePlayUDP1
    portSteamRemotePlayUDP2
    portMoshStart
    portMoshEnd
    ;
in
{
  # NextDNS profile — exposed so modules (dnsmasq add-cpe-id, raw conf templating) can read it.
  nextdns = {
    profileId = nextdnsProfileId;
    hostname = nextdnsHostname;
  };
  # System nameservers (used by networking.nameservers). Strict NextDNS-only (Zero Leak)
  # design: only NextDNS direct IPv6 endpoints (profile ID embedded in dest IP). No
  # public fallbacks — a Cloudflare/Quad9 fallback would bypass the NextDNS profile
  # (ad-block / parental control / logs) whenever the resolver races a reply.
  # Fail-closed is intentional: if NextDNS is unreachable, DNS stops rather than leak.
  nameservers = [
    nextdnsDirectV6Primary
    nextdnsDirectV6Secondary
  ];
  # systemd-resolved configuration. DNS entries use "IP#hostname" DoT-SNI form so resolved
  # authenticates NextDNS via TLS certificate hostname (profile is identified by the SNI
  # hostname, not source IP — WAN-independent). Strict mode: no FallbackDNS so resolved
  # never leaks to a non-NextDNS resolver during NextDNS outages.
  resolved = {
    dns = [
      "${nextdnsAnycastV6Primary}#${nextdnsHostname}"
      "${nextdnsAnycastV4Primary}#${nextdnsHostname}"
      "${nextdnsAnycastV6Secondary}#${nextdnsHostname}"
      "${nextdnsAnycastV4Secondary}#${nextdnsHostname}"
    ];
    fallbackDns = [ ];
  };
  # Docker daemon DNS — Tailscale MagicDNS first (host NAT for .ts.net resolution),
  # then NextDNS direct-IPv6 only (profile embedded, WAN-independent). No public
  # fallbacks per the strict Zero Leak policy.
  dockerDns = [
    "100.100.100.100"
    nextdnsDirectV6Primary
    nextdnsDirectV6Secondary
  ];
  # Dnsmasq upstream servers — NextDNS anycast endpoints, profile identified via add-cpe-id
  # (configured in nix/modules/nixos/network/dnsmasq.nix from settings.network.nextdns.profileId).
  dnsmasqCacheSize = 10000;
  dnsmasqServers = [
    nextdnsAnycastV6Primary
    nextdnsAnycastV6Secondary
    nextdnsAnycastV4Primary
    nextdnsAnycastV4Secondary
  ];
  # NTP Servers
  ntpServers = [
    "0.jp.pool.ntp.org"
    "1.jp.pool.ntp.org"
    "2.jp.pool.ntp.org"
    "3.jp.pool.ntp.org"
    "ntp.dnsbalance.ring.gr.jp"
    "ntp.jst.mfeed.ad.jp"
    "ntp.nict.jp"
    "ntp.ring.gr.jp"
    "ntp1.jst.mfeed.ad.jp"
    "ntp1.v6.mfeed.ad.jp"
    "ntp2.jst.mfeed.ad.jp"
    "ntp2.v6.mfeed.ad.jp"
    "ntp3.jst.mfeed.ad.jp"
    "ntp3.v6.mfeed.ad.jp"
    "s2csntp.miz.nao.ac.jp"
    "time.google.com"
  ];
  # Custom Extra Hosts Mapping
  extraHosts = ''
    127.0.0.2 other-localhost
    10.0.1.1 kpango-router
    10.0.1.2 kpango-switch
    192.168.1.1 kato-router
    192.168.1.2 kato-switch
  '';
  # Firewall Configuration
  firewall = {
    allowedTCPPorts = [
      portSSH
      portHTTP
      portHTTPS
      portDev3000
      portDev8000
      portDev8080
      portDev8443
      portDev9999
      portSteamRemotePlayTCP1
      portSteamRemotePlayTCP2
    ];
    allowedUDPPorts = [
      portSteamRemotePlayUDP1
      portSteamRemotePlayUDP2
    ];
    allowedUDPPortRanges = [
      {
        from = portMoshStart;
        to = portMoshEnd;
      }
    ];
    externalInterface = "wlan0";
    extraCommands = "iptables -I INPUT -p udp -m udp --dport 32768:60999 -j ACCEPT";
  };
  # Bridge network configuration
  bridge = {
    name = "cbr0";
    address = "10.10.0.1";
    prefixLength = 24;
  };
  # NetworkManager specifics
  networkManager = {
    dns = "systemd-resolved";
    wifiBackend = "iwd";
    unmanaged = [
      "interface-name:docker0"
      "interface-name:virbr0"
    ];
  };
  # Local loopback addresses
  localHosts = {
    ipv4 = "127.0.0.1";
    ipv6 = "::1";
  };
  # Persistent network interfaces (udev rules)
  interfaces = {
    eth0 = "f0:2f:74:d4:37:35";
    sfp0 = "64:9d:99:b1:03:44";
    sfp1 = "64:9d:99:b1:03:45";
  };
  # TR desk-threadripper bond0 — static IP and randomised MAC (cloned from NM profile)
  bond0 = {
    address = "10.0.0.40";
    prefixLength = 24;
    gateway = "10.0.0.1";
    mac = "1a:fd:3d:9c:b0:4d";
  };
  # SSH & VPN settings
  ssh = {
    enable = true;
    passwordAuthentication = false;
    permitRootLogin = "no";
    extraConfig = "StreamLocalBindUnlink yes";
  };
  tailscale = {
    enable = true;
  };
}
