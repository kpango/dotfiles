{
  pkgs,
  lib,
  settings,
  ...
}:

let
  devenv = import ../../core/devenv.nix { inherit pkgs lib settings; };
in
{
  # GUI applications, formerly Homebrew casks (see core/settings.nix).
  #
  # These belong in environment.systemPackages rather than home.packages so that
  # nix-darwin's `system.activationScripts.applications` picks them up: it rsyncs
  # the .app bundles into "/Applications/Nix Apps" as real directories (not
  # symlinks), which is what makes them visible to Spotlight and Launchpad.
  #
  # cask -> nixpkgs mapping:
  #   ghostty             -> ghostty-bin   (`ghostty` itself is platforms.linux)
  #   google-chrome       -> google-chrome
  #   slack               -> slack
  #   zoom                -> zoom-us
  #   discord             -> discord
  #   visual-studio-code  -> vscode
  #   tailscale           -> tailscale     (CLI + tailscaled only; the macOS GUI
  #                                         and its Network Extension are not
  #                                         packaged, so this runs in userspace
  #                                         networking mode)
  #   font-hackgen-nerd   -> hackgen-nf-font, already installed by
  #                          core/common.nix via fonts.packages
  #
  # These apps self-update on macOS, but /nix/store is read-only, so their
  # updaters will fail. Updates come from `make nix/update` + `nix-update`.
  environment.systemPackages = devenv.host.darwinApps;
}
