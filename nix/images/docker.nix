# dockers/docker.Dockerfile: docker CLI + engine, buildx/compose, containerd, runc, trivy, dive, slim.
{
  pkgs,
  lib,
  core,
  c,
  size,
}:

let
  # Same behaviour as docker:dind's docker-entrypoint: a leading flag or a docker sub-command runs the docker CLI,
  # anything else is exec'd as is (zsh, sleep, ...). dev.Dockerfile used it as its ENTRYPOINT too.
  entrypoint = pkgs.writeShellScriptBin "docker-entrypoint" ''
    if [ "''${1#-}" != "$1" ]; then set -- docker "$@"; fi
    if command -v docker >/dev/null 2>&1 && docker help "$1" >/dev/null 2>&1; then set -- docker "$@"; fi
    exec "$@"
  '';
  # docker.Dockerfile installed the slim binary as slim, docker-slim and mint
  slimAliases = pkgs.runCommand "slim-aliases" { } ''
    mkdir -p $out/bin
    ln -s ${lib.head (size.apply [ pkgs.docker-slim ])}/bin/slim $out/bin/docker-slim
    ln -s ${lib.head (size.apply [ pkgs.docker-slim ])}/bin/slim $out/bin/mint
  '';
in
{
  packages =
    core.shell
    ++ c.docker
    ++ (with pkgs; [
      containerd
      dive
      docker-slim
      dockerfmt
      dockfmt
      runc
      tini
      trivy
      docker
      entrypoint
    ])
    ++ [ slimAliases ];
  # No ENTRYPOINT: docker.Dockerfile set none. dev.nix sets its own (dev.Dockerfile: ENTRYPOINT ["docker-entrypoint"]).
}
