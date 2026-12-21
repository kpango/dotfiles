# Nix-built replacements for the dockers/*.Dockerfile image family: packages.<system>.image-<name> (see flake.nix).
# One file per image next to this one (read it like the Dockerfile it replaces); shared pieces:
#   core.nix      shell minimum + C toolchain every image carries     mk-image.nix  user, sudo, env, layers
#   home.nix      home-manager container profile (dev only)          size/         the three image-only size hacks
#   checks.nix    flake check "devenv-layers"
# Package lists: ../core/devenv*.nix (common to hosts and images) and the image files (container-only).
{
  inputs,
  pkgs,
  lib,
  settings,
  mkSpecialArgs,
  dotfilesPath,
}:

let
  devenv = import ../core/devenv.nix { inherit pkgs lib settings; };
  core = import ./core.nix { inherit pkgs lib; };
  size = import ./size { inherit pkgs lib; };
  mkImage = import ./mk-image.nix {
    inherit
      pkgs
      lib
      settings
      core
      size
      devenv
      inputs
      ;
    inherit (devenv) user;
  };

  # Every <name>.nix is called with this (and picks what it needs). `defs` lets tools and dev reuse the other images.
  args = {
    inherit
      pkgs
      lib
      core
      size
      defs
      inputs
      mkSpecialArgs
      settings
      ;
    inherit (devenv) user;
    c = devenv.common;
    cl = devenv.commonLinux;
    co = devenv.commonOther;
    src = dotfilesPath;
  };

  names = [
    "base"
    "go"
    "rust"
    "k8s"
    "gcloud"
    "dart"
    "nim"
    "zig"
    "docker"
    "nix"
    "ollama"
    "vald"
    "tools"
    "dev"
  ];
  defs = lib.genAttrs names (
    n:
    let
      f = import (./. + "/${n}.nix");
    in
    f (lib.intersectAttrs (lib.functionArgs f) args)
  );
in
{
  images = lib.mapAttrs mkImage defs;
  # for checks.nix
  inherit devenv;
  sets = lib.mapAttrs (_: d: d.packages) defs;
}
