# Size hack 1/3: one LLVM, no static archives. Images only; hosts never import this.
#
# WHY   nixpkgs' default clang/llvm (what the hosts use) is 21, while tinygo and rustc bring LLVM 23, so go/rust/dev
#       held two complete LLVM closures (2.8 GiB). The lib outputs of clang and llvm also carry about 1 GiB of static
#       archives (libclang*.a, libLLVM*.a) that only matter when linking against LLVM itself.
# HOW   images use llvmPackages_23, and its two lib outputs are re-packaged without lib/*.a (lib/clang, the
#       compiler-rt resource directory, stays). Everything that refers to them is then rewritten to the slim copies
#       with replaceDirectDependencies (copy + replace store hashes; unlike replaceDependencies it needs no
#       import-from-derivation, so `nix eval` for aarch64 still works). A replacement must keep its name, only the hash changes.
# GOTCHA a package that refers to one of these paths and is missing from `spec` brings the unslimmed original
#       back as a duplicate: look for two paths with the same name in `nix path-info -rS <image>`.
# REMOVE delete this file and the llvm line in size/default.nix; images fall back to the nixpkgs outputs
#       (about 1.3 GiB larger in dev, and clang 21 next to LLVM 23 again).
{ pkgs, lib }:

let
  llvm = pkgs.llvmPackages_23;

  # The script text is part of the derivation hash: edit the logic, not the comment inside it, unless you want a rebuild.
  dropStatic =
    drv:
    pkgs.runCommand
      (builtins.substring 33 (-1) (baseNameOf (builtins.unsafeDiscardStringContext (toString drv))))
      { }
      ''
        cp -a ${drv} $out
        chmod -R u+w $out
        find $out/lib -maxdepth 1 -name '*.a' -delete
        # the copy still names the original path (RPATHs, symlinks): point it at itself
        old=$(basename ${drv}); new=$(basename $out)
        grep -rlF "$old" $out | xargs -r sed -i "s|''${old:0:32}|''${new:0:32}|g"
        find $out -type l | while read -r l; do
          t=$(readlink "$l")
          case "$t" in *"''${old:0:32}"*) ln -sfn "''${t//''${old:0:32}/''${new:0:32}}" "$l" ;; esac
        done
      '';

  # drv: what is replaced. deps: the earlier entries whose store paths appear inside drv. prep: applied first.
  spec = {
    llvmLib = {
      drv = llvm.libllvm.lib;
      prep = dropStatic;
      deps = [ ];
    };
    clangLib = {
      drv = llvm.libclang.lib;
      prep = dropStatic;
      deps = [ "llvmLib" ];
    };
    lld = {
      drv = llvm.lld;
      deps = [
        "llvmLib"
        "clangLib"
      ];
    };
    llvm = {
      drv = llvm.llvm;
      deps = [
        "llvmLib"
        "clangLib"
      ];
    };
    clang = {
      drv = llvm.clang-unwrapped;
      deps = [
        "llvmLib"
        "clangLib"
      ];
    };
    clangWrapper = {
      drv = llvm.clang;
      deps = [
        "llvmLib"
        "clangLib"
        "clang"
      ];
    };
    clangTools = {
      drv = llvm.clang-tools;
      deps = [
        "llvmLib"
        "clangLib"
        "clang"
        "clangWrapper"
      ];
    };
    tinygo = {
      drv = pkgs.tinygo;
      deps = [
        "llvmLib"
        "clangLib"
        "clang"
        "lld"
      ];
    };
    # rustc links libLLVM; the wrapper refers to it, cargo to the wrapper, clippy and rustfmt to rustc and cargo
    rustcUnwrapped = {
      drv = pkgs.rustc.unwrapped;
      deps = [ "llvmLib" ];
    };
    rustc = {
      drv = pkgs.rustc;
      deps = [
        "llvmLib"
        "rustcUnwrapped"
      ];
    };
    cargo = {
      drv = pkgs.cargo;
      deps = [
        "llvmLib"
        "rustcUnwrapped"
        "rustc"
      ];
    };
    clippy = {
      drv = pkgs.clippy;
      deps = [
        "llvmLib"
        "rustcUnwrapped"
        "rustc"
        "cargo"
      ];
    };
    rustfmt = {
      drv = pkgs.rustfmt;
      deps = [
        "llvmLib"
        "rustcUnwrapped"
        "rustc"
        "cargo"
      ];
    };
  };

  slim = lib.mapAttrs (
    _: s:
    pkgs.replaceDirectDependencies {
      drv = (s.prep or lib.id) s.drv;
      replacements = map (d: {
        oldDependency = spec.${d}.drv;
        newDependency = slim.${d};
      }) s.deps;
    }
  ) spec;
in
{
  # package name (lib.getName) -> slim replacement
  swap = {
    clang-wrapper = slim.clangWrapper;
    clang-tools = slim.clangTools;
    inherit (slim)
      lld
      llvm
      tinygo
      rustc
      cargo
      clippy
      rustfmt
      ;
  };
}
