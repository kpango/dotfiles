# dockers/base.Dockerfile + env.Dockerfile (ubuntu + apt packages, node, bun, translate-shell, the kpango user):
# the compilers and build libraries every other build step needed. The user and sudo setup is in mk-image.nix.
{
  pkgs,
  lib,
  core,
  c,
  cl,
}:

with pkgs;
{
  packages =
    # core.shell has gitMinimal; base wants the full git (perl, send-email, ...)
    lib.remove gitMinimal core.shell
    ++ c.cpp
    ++ core.cc
    ++ [ (lib.setPrio 30 gfortran) ] # same cc/gcc/c++ symlinks as gcc and clang: lowest priority
    ++ [
      xclip
      universal-ctags
      shellcheck
      openblas # libopenblas.so (the -dev output below has the headers)
    ]
    # the -dev packages of the apt list; headers are kept because the vald builds need them
    ++ [
      (lib.getDev hdf5)
      (lib.getDev openblas) # also what liblapack-dev was
      (lib.getDev libaec)
      (lib.getDev fp16)
      (lib.getDev ncurses)
      (lib.getDev openssl)
      llvmPackages_23.openmp
      (lib.getDev llvmPackages_23.openmp)
    ]
    ++ lib.concatLists (lib.attrValues cl) # mold, pinentry-tty
    ++ c.shell
    ++ c.node
    ++ c.lua
    ++ c.pythonTools
    # python-setuptools is part of the interpreter here (Debian: python3-setuptools); same pyyaml as common.python
    ++ [
      (python3.withPackages (ps: [
        ps.pyyaml
        ps.setuptools
        zvec
      ]))
      python3Packages.pip
    ]
    ++ [
      git
      tmux
      perl
    ];
}
