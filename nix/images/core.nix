# What every image carries so that a shell session works (the Ubuntu base layer gave this for free), and the
# minimal C toolchain the Go/Rust/Nim images need. Plain package lists; nothing here is shared with hosts except by name.
{ pkgs, lib }:

with pkgs;
rec {
  # Only en_US.UTF-8 is built (C.UTF-8 is built into glibc): the full glibcLocales is ~220 MB.
  # images/home.nix points home-manager at the same derivation, otherwise it would pull the full one in.
  locales = glibcLocales.override {
    allLocales = false;
    locales = [ "en_US.UTF-8/UTF-8" ];
  };

  shell = [
    bash
    coreutils
    curl
    findutils
    gawk
    gnused
    gnutar
    gzip
    jq
    less
    which
    gnugrep
    diffutils
    sudo
    cacert
    # buildEnv installs only the bin output of tzdata/ncurses; the zoneinfo and terminfo data are in out
    (lib.getOutput "out" tzdata)
    (lib.getOutput "out" ncurses)
    locales
    gitMinimal # no perl/python (about 250 MiB of closure); base and dev use the full git
    openssh
    xz
    zsh
  ];

  # clang is what go.env's CC and the Rust linker use (gcc comes with base only)
  cc = [
    clang
    gnumake
    lld
    pkg-config
    mold
  ];
}
