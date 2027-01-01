# Constants shared by the settings sections (core/settings.nix and core/settings/*.nix):
# identity, paths, the NextDNS profile, common sysctl values and ports.
rec {
  # User identity — used to derive homeDirectories below
  username = "kpango";
  homeLinux = "/home";
  homeDarwin = "/Users";

  # Path of this repository relative to $HOME. Kept separate from dotfilesDir so
  # that per-host modules can join it with their own homeDirectory (which may use
  # a different account name than `username` above).
  dotfilesRelPath = "go/src/github.com/kpango/dotfiles";

  # NextDNS Configuration Profile — single source of truth for the profile ID.
  # Change this constant to switch every DNS consumer (resolved, dnsmasq, Docker, resolv.conf)
  # at once; downstream modules read it via settings.network.nextdns.*.
  nextdnsProfileId = "21553f";
  nextdnsHostname = "${nextdnsProfileId}.dns.nextdns.io";
  # Linked-IP endpoints (IPv4) that every client device uses. The anycast addresses 45.90.28.0 and
  # 45.90.30.0 are not used by clients: the UDM "DoT lockdown" policies only pass TCP 853 to the
  # addresses in unifi/controller/firewall-policies.json (these four plus dns.nextdns.io), so DoT
  # to the anycast IPs timed out and a host without Tailscale had no DNS at all.
  nextdnsLinkedV4Primary = "45.90.28.74";
  nextdnsLinkedV4Secondary = "45.90.30.74";
  # Direct IPv6 endpoints — profile ID is embedded in the address and works without IP linking.
  nextdnsDirectV6Primary = "2a07:a8c0::21:553f";
  nextdnsDirectV6Secondary = "2a07:a8c1::21:553f";

  # Common Sysctl Values
  sysctlMaxFiles = 19349474;
  sysctlNetMaxBuffer = 33554432;
  sysctlTcpBufferLimits = "4096 87380 16777216";
  sysctlUdpMinBuffer = 8192;
  sysctlSomaxconn = 65535;

  # Common Ports
  portHTTP = 80;
  portHTTPS = 443;
  portDev3000 = 3000;
  portDev8000 = 8000;
  portDev8080 = 8080;
  portDev8443 = 8443;
  portDev9999 = 9999;

  portSteamRemotePlayTCP1 = 27036;
  portSteamRemotePlayTCP2 = 27037;
  portSteamRemotePlayUDP1 = 27031;
  portSteamRemotePlayUDP2 = 27037;

  portMoshStart = 60000;
  portMoshEnd = 61000;
}
