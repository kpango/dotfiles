# Packages used by hosts AND images. Add a tool here only if a host really installs it and a Dockerfile did too;
# otherwise it is host-only (devenv-host.nix) or container-only (nix/images/<name>.nix).
{ pkgs, lib }:

{
  common = with pkgs; {
    cpp = [
      clang
      clang-tools
      cmake
      # clang and gcc both ship bin/{cc,c++,cpp}; a buildEnv rejects the collision. cc-wrapper packages already
      # have priority 10, so lowPrio is a tie: setPrio 20 lets clang win (like Xcode on macOS), gcc stays as gcc/g++.
      (lib.setPrio 20 gcc)
      gnumake
      lld
      llvm
      pkg-config
    ];

    shell = [
      axel
      # home-manager's activation runs a bare xargs -0 bash; without a nix bash it falls back to macOS's bash 3.2.
      bash
      coreutils
      curl
      direnv
      duf
      findutils
      # macOS has no flock(1); the swarm-* hook scripts assume it.
      flock
      fzf
      gawk
      gettext
      gh
      ghq
      gnupg
      gnused
      gnutar
      gzip
      jq
      less
      mtr
      nkf
      pass
      translate-shell
      ugrep
      unzip
      upx
      wget
      which
      yq-go
      zip
    ];

    go = [
      buf
      go
      go-task
      go-tools # staticcheck
      gofumpt
      golangci-lint
      gopls
      grpcurl
      protoc-gen-go
    ];

    # rustup owns the toolchain; the rest are nixpkgs binaries (rust.Dockerfile cargo-binstalled them).
    rust = [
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
      typos-lsp
      zoxide
    ];

    rustCli = [
      bat
      fuc # cpz/rmz, preferred by zsh/04-aliases.zsh and Makefile.d/fuc.mk
      dutree
      fd
      gitui
      herdr
      hyperfine
      lsd
      lumen
      pay-respects
      prmt
      procs
      ripgrep
      rtk
      sheldon
      stylua
      zsh-patina
    ];

    python = [
      (python3.withPackages (ps: [ ps.pyyaml ])) # agent/ scripts and hooks import yaml
      python3Packages.pip
    ];

    node = [
      bun
      nodejs
    ];

    lspFormat = [
      actionlint
      bash-language-server
      dockerfile-language-server
      hadolint
      prettier
      pyright
      shellcheck
      shfmt
      typescript
      typescript-language-server
      yaml-language-server
    ];

    # tools.Dockerfile bun-installed these; @byterover/cipher and @google/jules have no nixpkgs package.
    aiCli = [
      claude-code
      codegraph
      copilot-language-server
      antigravity-cli
    ];

    lua = [ luajit ]; # its bin/lua would collide with PUC lua in a buildEnv

    proto = [ protobuf ];

    k8s = [
      k3d
      k9s
      kubecolor
      kubectl
      kubectx
      kubernetes-helm
      kustomize
      stern
    ];

    # kubectl's GKE credential helper
    cloud = [
      (google-cloud-sdk.withExtraComponents [ google-cloud-sdk.components.gke-gcloud-auth-plugin ])
    ];

    docker = [
      docker-buildx
      docker-compose
      docker-credential-helpers
    ];

    nix = [
      deadnix
      nil
      nix-output-monitor
      nix-tree
      statix
    ];
  };

  # Linux only (macOS has pinentry_mac and Xcode's linker), but hosts and images both want them.
  commonLinux = with pkgs; {
    cpp = [ mold ];
    shell = [ pinentry-tty ]; # GPG TTY prompts, zsh/20-ssh-gpg.zsh
  };

  # Tools a host also has, but installed by a module or option rather than a common group (so host package
  # sets stay as they were). rust.nix takes atuin and tools.nix takes pi from here; byModule is only a registry
  # (images/checks.nix treats all these names as common).
  commonOther = with pkgs; {
    # NixOS: programs.atuin.enable. darwin has no such option, so modules/home/packages/darwin.nix installs it.
    atuin = [ atuin ];
    # the NixOS workstations (workstation-packages.nix)
    pi = [ pi-coding-agent ];
    # NixOS options/defaults (virtualisation.docker, services.ollama, security.sudo, programs.ssh, programs.git,
    # programs.tmux, programs.zsh, programs.helix, ...). A registry for the layer check, not a package list.
    byModule = [
      diffutils
      docker
      git
      glibcLocales
      gnugrep
      helix
      ncurses
      nix
      ollama
      openssl
      openssh
      perl
      sudo
      tmux
      xz
      zsh
    ];
  };
}
