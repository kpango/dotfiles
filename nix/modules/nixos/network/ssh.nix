{ settings, ... }:

{
  services.openssh = {
    enable = settings.network.ssh.enable;
    settings = {
      PasswordAuthentication = settings.network.ssh.passwordAuthentication;
      PermitRootLogin = settings.network.ssh.permitRootLogin;

      # Hardening, same as arch/sshd_config.d/10-tailscale.conf (what the Arch desk runs).
      HostKeyAlgorithms = "ssh-ed25519";
      KexAlgorithms = [
        "sntrup761x25519-sha512@openssh.com"
        "curve25519-sha256"
        "curve25519-sha256@libssh.org"
      ];
      Ciphers = [
        "chacha20-poly1305@openssh.com"
        "aes256-gcm@openssh.com"
        "aes128-gcm@openssh.com"
      ];
      Macs = [
        "hmac-sha2-512-etm@openssh.com"
        "hmac-sha2-256-etm@openssh.com"
        "umac-128-etm@openssh.com"
      ];
      PubkeyAuthentication = true;
      # arch/sshd_config.d/99-archlinux.conf: with UsePAM this would otherwise leave a password
      # login open through keyboard-interactive even though PasswordAuthentication is off.
      KbdInteractiveAuthentication = false;
      ClientAliveInterval = 30;
      ClientAliveCountMax = 6;
      LoginGraceTime = 30;
      MaxAuthTries = 3;
      MaxSessions = 10;
      X11Forwarding = false;
      AllowTcpForwarding = true;
    };
    extraConfig = settings.network.ssh.extraConfig;
  };
  services.tailscale.enable = settings.network.tailscale.enable;
  # Tailscale SSH on every host, applied on each tailscaled start. The node still has to join the
  # tailnet once (`sudo tailscale up`) and the tailnet ACL must allow SSH to it.
  services.tailscale.extraSetFlags = [ "--ssh" ];
}
