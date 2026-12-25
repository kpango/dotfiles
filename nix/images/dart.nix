# dockers/dart.Dockerfile (FROM dart:beta).
{ pkgs, core }:

{
  packages = core.shell ++ [ pkgs.dart ];
}
