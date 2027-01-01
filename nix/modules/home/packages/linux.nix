{
  pkgs,
  lib,
  isLinux,
  settings,
  ...
}:

let
  devenv = import ../../../core/devenv.nix { inherit pkgs lib settings; };
in
{
  # discord/ghostty/slack/zoom-us are also already covered for darwin via
  # modules/darwin/applications.nix (as discord/ghostty-bin/slack/zoom-us).
  #
  # workstyle builds for aarch64-darwin per nixpkgs meta.platforms, but it
  # renames workspaces by querying Sway/i3/Hyprland's IPC socket — there is no
  # macOS window manager it can talk to, so shipping the binary would be dead
  # weight, not a working feature. Not added.
  #
  # mold and pinentry-tty (dockers/base.Dockerfile apt-installs both; darwin gets
  # pinentry_mac via dotfiles/darwin.nix) are devenv.commonLinux; the desktop
  # applications are devenv.host.linuxDesktop.
  home.packages = lib.mkIf isLinux (devenv.flat devenv.commonLinux ++ devenv.host.linuxDesktop);
}
