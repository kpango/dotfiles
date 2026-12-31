# Size hack 3/3: UPX for big static Go tools. Images only.
#
# WHY   the Dockerfiles ran upx -9 on these (k9s alone is 177 MiB). `--lzma -1` packs tighter and much faster than -9:
#       k9s -9: 78 s / 59 MB -> --lzma -1: 16 s / 51 MB; trivy -9: 104 s / 76 MB -> --lzma -1: 21 s / 65 MB;
#       kubectl -9: 21 s / 17 MB -> --lzma -1: 5 s / 15 MB (raw bytes; registry zstd shrinks similarly).
# HOW   a copy of the package with the ELF files in bin/ packed (a failure leaves the file as it was). Wrapper scripts are
#       pointed at the copy and at the packed kubectl (k9s puts kubectl on PATH), or the unpacked originals stay in the closure.
# COST  about 150 ms at every start of such a tool (kubectl 30 ms -> 175 ms) and less than a minute per big tool; the saving is
#       on disk and smaller in the registry (packed bytes do not compress further). dockerd, containerd and runc are not packed,
#       docker-buildx/compose are not either (the docker package refers to the originals, packing them only duplicates).
# REMOVE delete this file and the upx line in size/default.nix, or shorten `names`.
{ pkgs, lib }:

let
  hash = p: builtins.substring 11 32 (toString p);

  upxed =
    deps: drv:
    pkgs.runCommand drv.name { nativeBuildInputs = [ pkgs.upx ]; } ''
      cp -a ${drv} $out
      chmod -R u+w $out
      # wrapper scripts (wrapProgram) name the original output and the tools they put on PATH: point them
      # at this copy and at the packed copies, or the unpacked originals stay in the closure
      new=$(basename $out)
      {
        echo "s|${hash drv}|''${new:0:32}|g"
        ${lib.concatMapStrings (d: ''
          echo "s|${hash d.old}|${hash d.new}|g"
        '') deps}
      } > rewrite.sed
      { grep -rlE '${
        lib.concatMapStringsSep "|" hash ([ drv ] ++ map (d: d.old) deps)
      }' $out || true; } | xargs -r sed -i -f rewrite.sed
      for f in $out/bin/* $out/bin/.[!.]*; do
        if [ -f "$f" ] && [ ! -L "$f" ] && [ "$(head -c4 "$f" | tail -c3)" = ELF ]; then
          upx --lzma -1 -q "$f" >/dev/null 2>&1 || true
        fi
      done
    '';

  kubectl = upxed [ ] pkgs.kubectl;
  deps = [
    {
      old = pkgs.kubectl;
      new = kubectl;
    }
  ];
in
{
  # package names (lib.getName)
  names = [
    "conftest"
    "dive"
    "docker-slim"
    "gh"
    "golangci-lint"
    "helm-docs"
    "istioctl"
    "k3d"
    "krew"
    "k9s"
    "kube-linter"
    "kubebuilder"
    "kubecolor"
    "kubectl"
    "kubectl-gadget"
    "kubectl-tree"
    "kubectx"
    "kubefwd"
    "kustomize"
    "kubernetes-helm"
    "linkerd-stable"
    "skaffold"
    "stern"
    "trivy"
  ];
  pack = p: if lib.getName p == "kubectl" then kubectl else upxed deps p;
}
