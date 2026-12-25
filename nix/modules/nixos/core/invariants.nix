{
  config,
  lib,
  settings,
  ...
}:

# Decisions of the Arch -> Nix migration that must hold on every host. They are NixOS assertions, so a
# change that breaks one fails evaluation (`make nix/test/eval`, `nix flake check`, nixos-rebuild)
# instead of being found on a booted machine.
{
  assertions = [
    {
      assertion = !config.services.openssh.enable;
      message = "Remote login is Tailscale SSH only: services.openssh must stay disabled (modules/nixos/network/ssh.nix).";
    }
    {
      assertion = !(builtins.elem 22 config.networking.firewall.allowedTCPPorts);
      message = "TCP 22 must not be open: there is no sshd (Tailscale SSH needs no inbound port).";
    }
    {
      assertion = builtins.all (
        p: !(builtins.elem p config.networking.firewall.allowedTCPPorts)
      ) settings.network.firewall.tailnetTCPPorts;
      message = "Development ports are tailnet-only: they must not be in the global networking.firewall.allowedTCPPorts (settings.network.firewall.tailnetTCPPorts, tailscale/CONTEXT.md D8).";
    }
    {
      assertion =
        config.services.tailscale.enable && builtins.elem "--ssh" config.services.tailscale.extraSetFlags;
      message = "Tailscale must run with --ssh: it is the only way into the host.";
    }
    {
      assertion = config.boot.loader.systemd-boot.enable && !config.boot.loader.systemd-boot.editor;
      message = "systemd-boot must be enabled with the kernel command-line editor off.";
    }
    {
      # qemu-vm generates the VM's own mounts; the disk layout invariant is for real hosts only.
      assertion =
        (lib.hasAttr "/" config.fileSystems && lib.hasAttr "/boot" config.fileSystems)
        || config.virtualisation ? useDefaultFilesystems;
      message = "Every host must declare / and /boot (labels, UUIDs, or the disko-generated mounts).";
    }
    {
      assertion = config.users.mutableUsers == false;
      message = "Users are declarative (users.mutableUsers = false); the login hash lives outside the store (/etc/secrets or sops-nix).";
    }
  ];
}
