# The dev environment shared by the hosts (NixOS, nix-darwin) and the container images (nix/images/).
#
#   import ../core/devenv.nix { inherit pkgs lib settings; }
#
# Three layers of packages, kept apart on purpose (they are different sets today):
#
#   common  (devenv-common.nix)  tools a host already uses AND a Dockerfile installs. Named groups: a host takes
#                                all of them, an image takes the groups it needs. Do not widen it to "unify".
#   host    (devenv-host.nix)    only on hosts: desktop, hardware, system tooling, CLIs no Dockerfile had.
#   (container-only packages are listed in the nix/images/<name>.nix files; they never reach a host.)
#
# The flake check "devenv-layers" (nix/images/checks.nix) fails when a container-only package shows up in a
# host package list or a host-only package in an image.
# Invariant-1 (nix/CONTEXT.md) holds: this only uses nixpkgs attributes, version pins live in overlays/.
{
  pkgs,
  lib,
  settings,
}:

let
  inherit (settings) username;
  inherit (settings.system) uid;
in
{
  user = {
    name = username;
    inherit uid;
    gid = uid;
    home = "${settings.homeDirectories.linux}/${username}";
  };

  # Exported by the NixOS shell init (modules/nixos/core/programs.nix) and by the images.
  env = {
    EDITOR = settings.desktop.editor;
    VISUAL = settings.desktop.editor;
    PAGER = "less";
    LESS = "-R";
  };

  inherit (import ./devenv-common.nix { inherit pkgs lib; }) common commonLinux commonOther;
  host = import ./devenv-host.nix { inherit pkgs; };

  # [ group ... ] -> [ package ... ] for an attrset of groups
  flat = groups: lib.concatLists (lib.attrValues groups);
}
