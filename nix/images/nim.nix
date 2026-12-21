# dockers/nim.Dockerfile (FROM nimlang/nim). The compiler is gcc (already in nim's closure), so no core.cc; the images'
# CC=/usr/bin/clang would make `nim c` fail, so it is pointed at gcc here.
{ pkgs, core }:

{
  packages = core.shell ++ [
    pkgs.nim
    pkgs.nimble
    pkgs.gcc # nim compiles through the gcc on PATH (nimlang/nim had one)
  ];
  env = {
    CC = "gcc";
    CXX = "g++";
  };

  # Not packaged in nixpkgs: nimgrep
}
