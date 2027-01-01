# dockers/zig.Dockerfile: the Zig SDK and zls.
{ pkgs, core }:

{
  packages = core.shell ++ [
    pkgs.zig
    pkgs.zls
  ];
}
