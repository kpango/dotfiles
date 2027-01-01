{
  dotfilesPath,
  lib,
  pkgs,
  isContainer ? false,
  ...
}:

# Plain mirrors of repo files that have no Make-specific behaviour: Nix places
# them for both hosts and the dev image (nix/images/dev.nix), and
# Makefile.d/install.mk skips these destinations when NIX_MANAGED=1 so the two
# do not fight. Entries that need Make-side logic (agent harness installs,
# docker config) stay in DOTFILES_MAP. See mirrors.nix and this directory's
# CONTEXT.md.
#
# ~/.ssh/config remains intentionally NOT managed anywhere: it's a symlink
# into the separate kpango/pass secrets repo (the real Host/IdentityFile
# config), not this dotfiles-repo's sshconfig (a placeholder template).
let
  mirrors = import ./mirrors.nix;
  mkMirrorSet = lib.mapAttrs (
    _dest: rel: {
      source = "${dotfilesPath}/${rel}";
    }
  );
  # tmux status helper: stdlib-only Go module in the repo (previously built by
  # `make tmux/go/install` into ~/.zcache). Nix builds it for hosts and image.
  tmuxPaneInfo = pkgs.buildGoModule {
    pname = "tmux-pane-info";
    version = "0.0.0";
    # builtins.path copies only this subdirectory into its own store path, so
    # unrelated repo edits do not invalidate the Go build.
    src = builtins.path {
      path = ../../../../tmux.conf.d/tmux-pane-info;
      name = "tmux-pane-info-src";
    };
    vendorHash = null;
    ldflags = [
      "-s"
      "-w"
    ];
  };
  # Every destination that Nix may have placed; stale symlink *.hm-bak cleanup
  # covers all of them regardless of platform guards in the home.file wiring.
  managedDests = lib.unique (
    lib.concatMap lib.attrNames (lib.attrValues mirrors) ++ [ ".zcache/tmux-pane-info" ]
  );
in
{
  home = {
    # Do not set force = true: pre-existing real directories (e.g. from `make
    # mac/copy`) are moved to <path>.hm-bak once by the backupFileExtension
    # activation step. That step cannot adopt legacy Make *symlinks* (it skips
    # symlinks and cmp -s fails on directories); migrate those once with
    # nix/scripts/recover-legacy-mirrors.sh instead (see nix/README.md).
    file = lib.mkMerge [
      (mkMirrorSet mirrors.shared)
      (lib.mkIf (!isContainer) (mkMirrorSet mirrors.localBin))
      { ".zcache/tmux-pane-info".source = "${tmuxPaneInfo}/bin/tmux-pane-info"; }
    ];

    activation = {
      # Stale symlink backup from an earlier non-HM layout (or a direct `make ...`
      # run that replaced a store symlink) would make checkLinkTargets abort with
      # "Existing file '...hm-bak' would be clobbered". Only remove backups that are
      # symlinks, leaving any real user file backup intact; the exception is the
      # generated ~/.zcache/tmux-pane-info binary (old `go install` output).
      cleanPlainMirrorBackups = lib.hm.dag.entryBefore [ "checkLinkTargets" ] (
        lib.concatStringsSep "\n" (
          map (dest: ''
            if [ -L "$HOME/${dest}.hm-bak" ] ${
              lib.optionalString (dest == ".zcache/tmux-pane-info") ''|| [ -f "$HOME/${dest}.hm-bak" ]''
            }; then
              $DRY_RUN_CMD ${pkgs.coreutils}/bin/rm -f "$HOME/${dest}.hm-bak"
            fi
          '') (managedDests ++ [ ".config/systemd/user/hyprland-session.target" ])
        )
      );

      # Tmux scripts live in tmux.conf.d/ and must be real copies in ~/.zcache so
      # zcompile can write .zwc alongside them (nix-store paths are read-only).
      # Mirrors the `make dotfiles/compile` step.
      # Use cpz/rmz (nixpkgs' fuc) like zsh/04-aliases.zsh does. The activation PATH is empty
      # (home.emptyActivationPath, stateVersion >= 22.11), so reference the store path directly.
      compileTmuxScripts = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        # cpz refuses to overwrite without -f; rmz has no -r and is always recursive.
        cpCmd=(${pkgs.fuc}/bin/cpz -f)
        rmCmd=(${pkgs.fuc}/bin/rmz -f)
        $DRY_RUN_CMD mkdir -p "$HOME/.zcache"
        for pair in "kube:tmux-kube" "status-left:tmux-status-left" "short-path:tmux-short-path" "status-branch:tmux-status-branch"; do
          src="''${pair%%:*}"
          dst="''${pair##*:}"
          # Delete before copying. Files in the nix store are mode r-xr-xr-x, and a
          # plain `cp` reproduces that mode, so the copy lands read-only and the next
          # activation fails with "cp: Permission denied" — this step worked exactly
          # once and broke every rebuild after it. Removing first is enough because
          # ~/.zcache itself is user-writable, and it also clears the stale .zwc so
          # zcompile below regenerates rather than failing to overwrite it.
          $DRY_RUN_CMD "''${rmCmd[@]}" "$HOME/.zcache/$dst" "$HOME/.zcache/$dst.zwc"
          $DRY_RUN_CMD "''${cpCmd[@]}" "${dotfilesPath}/tmux.conf.d/$src" "$HOME/.zcache/$dst"
          $DRY_RUN_CMD chmod 0755 "$HOME/.zcache/$dst"
        done
        $DRY_RUN_CMD ${pkgs.zsh}/bin/zsh -c '
          zcompile "$HOME/.zcache/tmux-kube"
          zcompile "$HOME/.zcache/tmux-status-left"
          zcompile "$HOME/.zcache/tmux-short-path"
          zcompile "$HOME/.zcache/tmux-status-branch"
        ' || true
      '';
    };
  };
}
