# Flake check "devenv-layers": the three package layers must stay apart.
#   1. a container-only package (in an image, not common) must not appear in any host package list
#   2. a host-only package (devenv.host, not common) must not appear in any image
#   3. a common package must be on at least one host (otherwise it is container-only and belongs in an image file)
# "Common" names (devenv.common*, commonOther) are allowed on both sides.
{
  pkgs,
  lib,
  devenv,
  imageSets,
  hostPackageLists,
}:

let
  names = ps: lib.unique (map lib.getName ps);
  inter = a: b: lib.filter (x: builtins.elem x b) a;

  common = names (
    devenv.flat devenv.common ++ devenv.flat devenv.commonLinux ++ devenv.flat devenv.commonOther
  );
  containerOnly = lib.subtractLists common (names (lib.concatLists (lib.attrValues imageSets)));
  hostOnly = lib.subtractLists common (names (devenv.flat devenv.host));
  onHosts = names (lib.concatLists hostPackageLists);
  inImages = names (lib.concatLists (lib.attrValues imageSets));
  # commonLinux is Linux-only: it is checked against the union of all hosts, which includes the Linux ones.
  # For devenv.common this holds by construction (hosts install all groups); it catches commonOther entries
  # (atuin, pi, the byModule registry) that no host provides any more.
  unusedCommon = lib.subtractLists onHosts common;

  errors =
    map (n: "container-only package on a host: ${n}") (inter containerOnly onHosts)
    ++ map (n: "host-only package in an image: ${n}") (inter hostOnly inImages)
    ++ map (n: "common package on no host (move it to an image file): ${n}") unusedCommon;
in
pkgs.runCommand "devenv-layers" { } (
  if errors == [ ] then
    "touch $out"
  else
    throw "devenv layer violations:\n  ${lib.concatStringsSep "\n  " errors}"
)
