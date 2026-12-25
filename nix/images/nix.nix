# dockers/nix.Dockerfile: nix with flakes enabled plus the Nix dev tools.
{
  pkgs,
  core,
  c,
}:

{
  packages =
    core.shell
    ++ c.nix
    ++ (with pkgs; [
      nixd
      nixfmt
      nix
    ]);
  nixConf = true; # /etc/nix/nix.conf with nix-command and flakes
  cmd = [ "/bin/sh" ]; # nix.Dockerfile: CMD ["/bin/sh"]
}
