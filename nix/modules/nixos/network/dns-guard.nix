_:

# DNS enforcement shared by every host (proart, x1, p1, g2, tr, ...): all DNS goes through the
# strict-DoT NextDNS resolved config in resolved.nix. Close the two remaining leaks.
{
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

}
