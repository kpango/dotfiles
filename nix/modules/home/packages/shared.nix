{
  pkgs,
  lib,
  ...
}:

# `prmt` in the list below now resolves to nixpkgs' package rather than a local
# copy. The local pkgs/prmt.nix pinned v0.5.0 and built from source, which meant
# fetchCargoVendor had to reach crates.io at build time — that fails outright
# behind a TLS-intercepting proxy, because the build sandbox uses nixpkgs'
# `cacert` bundle and cannot see a corporate root CA. Upstream ships v0.7.0
# prebuilt in the binary cache, so no crates.io access is needed at all.
{
  home.packages = with pkgs; [
    # C / C++
    # ccache's elfutils dependency is Linux-only inside nixpkgs now (package.nix guards it with
    # isLinux), so it builds on aarch64-darwin too (cached, checked 2026-12-11).
    ccache
    # dockers/base.Dockerfile apt-installs the plain `clang` compiler alongside
    # clang-tools/llvm; the bare compiler binary was missing here.
    clang
    clang-tools
    cmake
    # Both clang and gcc provide generic bin/{cc,c++,cpp} symlinks, which
    # collide when home-manager merges home.packages into one profile via
    # pkgs.buildEnv ("two given paths contain a conflicting subpath").
    # lib.lowPrio alone doesn't help here: cc-wrapper packages already carry
    # meta.priority = 10 by default (verified via `nix eval
    # ...home.packages --apply '...meta.priority...'`: clang-wrapper's own
    # priority is already 10), and lowPrio also sets exactly 10 — an equal
    # priority is still a tie, which buildEnv still treats as a hard conflict.
    # setPrio 20 gives gcc a strictly higher (i.e. lower-precedence) number so
    # buildEnv resolves in clang's favor (matching macOS's native Xcode/clang
    # toolchain) while gcc/g++ stay fully available under their own specific
    # names.
    (lib.setPrio 20 gcc)
    # home-manager's own generated activate script resolves "orphan link
    # cleanup" via a bare `xargs -0 bash /nix/store/.../cleanup` (no absolute
    # path to bash) -- confirmed on-host: without a nix-provided bash on
    # PATH, this falls through to macOS's ancient system /bin/bash (3.2,
    # pre-dates the -v test operator home-manager.sh's setupColors uses),
    # breaking every `nix/switch` with "conditional binary operator
    # expected" the moment there's anything to clean up. dotfilesAgentTools
    # Install's PATH export (agent-tools.nix) carries forward into this same
    # activation shell, so having a real bash here is enough to fix it.
    bash
    gnumake
    lld
    llvm
    # dockers/base.Dockerfile apt-installs pkg-config, and dockers/{base,arch
    # pkg.list} both need it for build dependency resolution. gfortran is
    # deliberately NOT added here: it's a cc-wrapper derivative that ships the
    # exact same bin/{cc,gcc,c++,cpp,g++} symlink set as gcc/clang (verified
    # via a scratch-store buildEnv comparison), so it would collide with the
    # existing clang/gcc priority dance above rather than add anything new.
    pkg-config

    # Go
    buf
    go
    go-task
    go-tools # staticcheck
    gofumpt
    golangci-lint
    golangci-lint-langserver
    gopls
    grpcurl
    protoc-gen-go

    # Rust
    # rustup manages the toolchain itself; everything below is a prebuilt
    # nixpkgs binary (matches dockers/rust.Dockerfile's `cargo binstall` list),
    # not something that needs building via the rustup-managed cargo.
    rustup
    ast-grep
    erdtree
    frawk
    gping
    hx-lsp
    lsp-ai
    ripgrep-all
    sad
    sd
    t-rec
    typos
    typos-lsp
    zoxide

    # Python
    # python-yaml (pkg.list): agent/ scripts, hooks and CI helpers `import yaml`.
    (python3.withPackages (ps: [ ps.pyyaml ]))
    # dockers/base.Dockerfile apt-installs python3-pip alongside python3; pip
    # is a separate nixpkgs derivation, not bundled with the interpreter.
    python3Packages.pip
    pyright
    ruff

    # Node / JS / Web
    bun
    nodejs
    bash-language-server
    dockerfile-language-server
    prettier
    typescript
    typescript-language-server
    vscode-langservers-extracted
    yaml-language-server

    # AI CLI assistants (dockers/tools.Dockerfile installs these via
    # `bun install -g`; nixpkgs ships prebuilt equivalents). @byterover/cipher
    # and @google/jules have no nixpkgs equivalent (nixpkgs' own `cipher` is
    # an unrelated elementary-OS text encoder, not byterover/cipher) — left
    # as bun-global installs.
    claude-code
    # nixpkgs attr for npm's @colbymchenry/codegraph (same upstream project,
    # same homepage/description) — used as an MCP server, see CLAUDE.md.
    codegraph
    copilot-language-server
    # nixpkgs attr providing the `agy` binary — Google's Antigravity CLI
    # (successor to Gemini CLI); ~/.agy/ and ~/.gemini/ config is deployed both
    # by Makefile.d/install.mk's DOTFILES_MAP/agy/install and, on a home-manager
    # host, by dotfiles/agent-tools.nix (and dotfiles/shared.nix, for the two
    # entries that predate that module) — see those for the full mapping.
    antigravity-cli

    # Other Languages
    # `lua` (PUC-Rio) removed — both it and luajit ship a `bin/lua`, and
    # pkgs.buildEnv hard-errors on the colliding path ("two given paths
    # contain a conflicting subpath"). luajit's `bin/lua` covers the CLI use
    # case.
    luajit

    # K8s / Cloud
    # google-cloud-cli-gke-gcloud-auth-plugin (aur.list): kubectl's GKE credential helper.
    (google-cloud-sdk.withExtraComponents [ google-cloud-sdk.components.gke-gcloud-auth-plugin ])
    k3d
    k9s
    kubecolor
    kubectl
    kubectx
    kubernetes-helm
    kustomize
    stern
    talosctl
    # telepresence claims aarch64-darwin in meta.platforms but actually pulls
    # in conntrack-tools (Linux-only, hard dependency) at this pinned nixpkgs
    # revision — `nix build` fails outright ("Refusing to evaluate package
    # 'conntrack-tools' ... not available on aarch64-darwin"), a nixpkgs
    # packaging gap between declared and actual platform support. Left out
    # rather than worked around; revisit if a later nixpkgs revision fixes it.

    # Nix devtools (dockers/nix.Dockerfile's nix-devtools stage installs these
    # via `nix profile install`; mirrored here so the same tooling is
    # available outside the Docker image too). nixfmt-rfc-style itself is
    # intentionally NOT added here — Makefile.d/nix.mk's nix/fmt targets call
    # it via `nix run`, not a persistent home.packages install.
    deadnix
    nil
    nix-output-monitor
    nix-tree
    statix

    # CLI / Utilities
    actionlint
    axel
    bat
    btop
    coreutils
    curl
    direnv
    gitui
    docker-buildx
    docker-compose
    docker-credential-helpers
    duf
    dutree
    fastfetch
    fd
    findutils
    # macOS has no flock(1) at all (util-linux is Linux-only); nixpkgs' own
    # `flock` package is an explicit cross-platform reimplementation. Several
    # swarm-* hook/skill scripts (e.g. harness-record.sh) assume it exists.
    flock
    # cpz/rmz (cp/rm replacements preferred by zsh/04-aliases.zsh's _cp/_rm, Makefile.d/fuc.mk and the
    # activation steps in dotfiles/shared.nix). nixpkgs builds both binaries; they used to be
    # cargo-binstalled at activation, which needed crates.io access on every fresh host.
    fuc
    fzf
    gawk
    gettext
    gh
    ghq
    gnupg
    graphviz
    gzip
    hadolint
    # dockers/rust.Dockerfile fetches this from GitHub releases via download.mk's
    # generic install-tool (not cargo/apt); nixpkgs ships a prebuilt equivalent.
    herdr
    hyperfine
    jq
    less
    lsd
    lsof
    mtr
    neovim
    nkf
    nmap
    pass
    patch
    procs
    protobuf
    ripgrep
    rtk
    gnused
    sheldon
    shellcheck
    shfmt
    prmt
    # Re-added 2026-08-06: was removed entirely (here and from
    # nixos/core/programs.nix) because jnsahaj/lumen didn't exist yet at the
    # flake's then-pinned nixpkgs revision — see nix/overlays/default.nix for
    # the full account. flake.lock now pins a revision (2026-08-05) where
    # `pkgs.lumen` resolves; verified with `nix eval --impure` directly
    # against the flake's own `inputs.nixpkgs`, not the always-current flake
    # registry (the registry gave a false positive the first time around).
    lumen
    stylua
    taplo
    gnutar
    pay-respects
    tmux-xpanes
    translate-shell
    ugrep
    unrar
    unzip
    upx
    wakeonlan
    wget
    which
    whois
    yq-go
    zip
    # dockers/rust.Dockerfile cargo-binstalls this; Arch aur_desk.list has
    # the matching AUR package (zsh-patina-bin) for the desk host.
    zsh-patina
  ];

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
