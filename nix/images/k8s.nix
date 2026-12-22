# dockers/k8s.Dockerfile: kubectl, helm and friends (all UPX-packed there; see size/upx.nix).
{
  pkgs,
  lib,
  core,
  c,
  size,
}:

let
  # k8s.Dockerfile installed these tools under a second name; same (packed) binaries via symlinks
  packed = p: lib.head (size.apply [ p ]);
  aliases = pkgs.runCommand "k8s-aliases" { } ''
    mkdir -p $out/bin
    ln -s ${packed pkgs.krew}/bin/krew $out/bin/kubectl-krew
    ln -s ${packed pkgs.kube-linter}/bin/kube-linter $out/bin/kubectl-lint
    ln -s ${packed pkgs.kubefwd}/bin/kubefwd $out/bin/kubectl-fwd
  '';
in
{
  packages =
    core.shell
    ++ c.k8s
    ++ (with pkgs; [
      conftest
      helm-docs
      istioctl
      krew
      kube-linter
      kubebuilder # its wrapper brings go (228 MiB)
      kubectl-gadget
      kubectl-tree
      kubefwd
      linkerd
      skaffold
      telepresence # brings python (138 MiB)
    ])
    ++ [ aliases ];

  # Not packaged in nixpkgs: kubebox, kubectl-rolesum
}
