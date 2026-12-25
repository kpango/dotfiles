{
  pkgs,
  lib,
  isDarwin,
  settings,
  ...
}:

let
  devenv = import ../../../core/devenv.nix { inherit pkgs lib settings; };
in
{
  # atuin: NixOS gets it from programs.atuin.enable (devenv.commonOther.atuin explains why it is
  # installed here). colima + docker (CLI) removed — apple/container replaces the whole container
  # backend, see modules/darwin/containerization.nix. The `container` CLI itself comes from
  # inputs.nix-apple-container, not nixpkgs.
  home.packages = lib.mkIf isDarwin (devenv.commonOther.atuin ++ devenv.host.darwinCli);
  # cpz/rmz come from nixpkgs' fuc, installed for every host in shared.nix.
}
