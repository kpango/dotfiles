{
  pkgs,
  lib,
  settings,
  ...
}:

let
  devenv = import ../../../core/devenv.nix { inherit pkgs lib settings; };
in
# The package lists live in core/devenv-common.nix / devenv-host.nix (shared with nix/images/): the common
# groups plus the CLI tools only hosts use. Per-platform deltas stay in linux.nix / darwin.nix.
#
# Left out on purpose: PUC `lua` (its bin/lua collides with luajit in a buildEnv), gfortran (same cc/gcc symlinks as
# gcc/clang), nixfmt (Makefile.d/nix.mk calls it via `nix run`), telepresence (claims aarch64-darwin but pulls the
# Linux-only conntrack-tools).
#
# `prmt` (common.rustCli) resolves to nixpkgs' package, not a local build: the old local copy built from source and
# needed crates.io at build time, which fails behind a TLS-intercepting proxy.
{
  home.packages = devenv.flat devenv.common ++ devenv.host.cli;

  # trail (@trailhq/trail-code) is npm-only, like dockers/tools.Dockerfile installs it.
  # A global npm install cannot target nodejs' own prefix (read-only Nix store), so use
  # ~/.npm-global (on PATH via zfunc/_base_path). Pinned: 0.30.5 is the version whose
  # ~/.claude/helpers/graft-hooks.cjs name agent/harnesses/claude/settings.json relies
  # on; bump trailVersion deliberately. Skipped once the pinned version is present, so
  # rebuilds stay offline-quiet; failure (offline) is non-fatal — agent/scripts/trail-guard.sh
  # and the repo's trail hooks degrade to no-ops until the next successful activation.
  home.activation.installTrail =
    let
      trailVersion = "0.30.5";
    in
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      npmPrefix="$HOME/.npm-global"
      if [ "$("$npmPrefix/bin/trail" --version 2>/dev/null)" = ${lib.escapeShellArg trailVersion} ]; then
        verboseEcho "installTrail: trail ${trailVersion} already in $npmPrefix"
      else
        $DRY_RUN_CMD env PATH="${pkgs.nodejs}/bin:$PATH" NPM_CONFIG_PREFIX="$npmPrefix" \
          npm install -g ${lib.escapeShellArg "@trailhq/trail-code@${trailVersion}"} \
          || echo "installTrail: trail install skipped (offline or npm failed)" >&2
      fi
    '';
}
