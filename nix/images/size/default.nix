# Image-only size reductions. Each hack is one file with its WHY / HOW / REMOVE notes; drop a line below to turn it off.
# Hosts never import any of this. `apply` is used by mk-image.nix on every package list and by rust.nix on the Rust toolchain.
{ pkgs, lib }:

let
  llvm = import ./llvm.nix { inherit pkgs lib; };
  wrappers = import ./wrappers.nix { inherit pkgs lib; };
  upx = import ./upx.nix { inherit pkgs lib; };
  swap = llvm.swap // wrappers.swap;
in
{
  apply = map (
    p:
    let
      n = lib.getName p;
    in
    swap.${n} or (if builtins.elem n upx.names then upx.pack p else p)
  );
}
