{ lib, settings, ... }:

{
  # Bind-mount source for the dev container's /etc/resolv.conf (devrun, zsh/20-docker.zsh).
  # Arch deploys it via `make network/install`; NixOS has no such step, so ship the same SoT file.
  environment.etc."resolv.dnsmasq.conf".source = ../../../../network/dns/resolv.dnsmasq.conf;

  services.resolved = {
    enable = true;
    # NextDNS supports DoT with SNI auth (DNS= entries carry IP#hostname). Strict mode:
    # if the TLS handshake with NextDNS fails, resolved refuses to downgrade to plain DNS —
    # this prevents profile 21553f (ad-block / parental control / logs) from being bypassed
    # when the network path to NextDNS is degraded.
    settings.Resolve = {
      DNSOverTLS = "true";
      DNSSEC = "allow-downgrade";
      Domains = "~.";
      DNS = lib.concatStringsSep " " settings.network.resolved.dns;
      # Explicit empty FallbackDNS overrides resolved's compiled-in defaults
      # (which include Cloudflare/Google) and enforces fail-closed when NextDNS is down.
      FallbackDNS = "";
      Cache = "yes";
    };
  };
}
