# dockers/tools.Dockerfile: base + the AI CLIs, LSPs and formatters that were bun/pip-installed + the vald libraries.
{
  pkgs,
  c,
  co,
  defs,
  settings,
  user,
}:

{
  packages =
    defs.base.packages
    ++ c.aiCli
    ++ c.lspFormat
    ++ c.proto
    ++ (with pkgs; [
      github-copilot-cli
      markdownlint-cli
      mbake
      beautysh
      node-gyp
      opencode
      qwen-code
      trail-code
    ])
    ++ co.pi
    ++ defs.vald.packages;
  # tools.Dockerfile: USER ${USER_ID}:${GROUP_ID}. Numeric, so that Kubernetes runAsNonRoot can verify it.
  runAs = "${toString user.uid}:${toString user.gid}";
  # tools.Dockerfile: LABEL org.opencontainers.image.authors (dev.Dockerfile is FROM tools, so it inherits it)
  labels."org.opencontainers.image.authors" = "${settings.fullName} <${settings.email}>";

  # Not packaged in nixpkgs: @byterover/cipher, @google/jules (npm only). @trailhq/trail-code is the
  # trail-code fixed-output build in overlays/default.nix, so dev's trail shim has a real binary.
}
