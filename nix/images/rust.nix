# dockers/rust.Dockerfile: rustup + the cargo-binstall tool list.
{
  pkgs,
  lib,
  core,
  c,
  co,
  size,
  user,
}:

let
  # rustup stays the front end (`cargo +nightly` works, RUSTUP_HOME is writable); the nixpkgs toolchain is
  # linked into it as the default toolchain "nix". A baked nightly would need rust-overlay/fenix (a new flake input).
  toolchain = pkgs.symlinkJoin {
    name = "rust-toolchain";
    paths = size.apply (
      with pkgs;
      [
        cargo
        clippy
        rust-analyzer
        rustc
        rustfmt
      ]
    );
    # rust-src is what rust-analyzer needs
    postBuild = ''
      mkdir -p $out/lib/rustlib/src
      ln -s ${pkgs.rustPlatform.rustLibSrc} $out/lib/rustlib/src/rust
    '';
  };
  # ast-grep's second binary name, which rust.Dockerfile's cargo-binstall created
  sgAlias = pkgs.runCommand "sg-alias" { } ''
    mkdir -p $out/bin
    ln -s ${lib.head (size.apply [ pkgs.ast-grep ])}/bin/ast-grep $out/bin/sg
  '';
in
{
  packages =
    core.shell
    ++ core.cc
    ++ [ pkgs.rustup ] # proxies cargo/rustc, so they are not in the profile themselves
    ++ c.rust
    ++ c.rustCli
    ++ (with pkgs; [
      bandwhich
      bottom
      broot
      cargo-binutils
      cargo-bloat
      cargo-edit
      cargo-expand
      cargo-machete
      cargo-show-asm
      cargo-watch
      deno
      eza
      nushell
      prek
      shellharden
      tokei
      tree-sitter
      watchexec
      xh
      helix
      cargo-binstall
    ])
    ++ co.atuin
    ++ [ sgAlias ];

  extraCommands = ''
    mkdir -p usr/local/lib/rust/cargo/bin usr/local/lib/rust/rustup
    RUSTUP_HOME=$PWD/usr/local/lib/rust/rustup ${pkgs.rustup}/bin/rustup toolchain link nix ${toolchain}
    RUSTUP_HOME=$PWD/usr/local/lib/rust/rustup ${pkgs.rustup}/bin/rustup default nix
  '';
  fakeRootCommands = "chown -R ${toString user.uid}:${toString user.gid} usr/local/lib/rust";

  # Not packaged in nixpkgs: cargo-asm (cargo-show-asm is its successor), kdash, leaf
}
