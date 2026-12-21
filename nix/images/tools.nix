# dockers/tools.Dockerfile: base + the AI CLIs, LSPs and formatters that were bun/pip-installed + the vald libraries.
{
  pkgs,
  c,
  co,
  defs,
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
    ])
    ++ co.pi
    ++ defs.vald.packages;
  runAs = user.name;

  # Not packaged in nixpkgs: @byterover/cipher, @google/jules, @trailhq/trail-code (npm only)
}
