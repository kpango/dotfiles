{ settings, username, ... }:

# Remote access is Tailscale SSH only, on every host: no sshd is run and port 22 is not opened (the
# firewall list has no SSH port). The node still has to join the tailnet once (`sudo tailscale up`)
# and the tailnet ACL must allow SSH to it. The flags are applied on each tailscaled start
# (what tailscale/setup.sh used to run by hand).
{
  services.openssh.enable = false;
  services.tailscale.enable = settings.network.tailscale.enable;
  services.tailscale.extraSetFlags = [
    "--ssh"
    "--operator=${username}"
    "--accept-routes=true"
    "--accept-dns=true"
    "--shields-up=false"
    "--stateful-filtering=false"
  ];
}
