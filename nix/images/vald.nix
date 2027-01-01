# dockers/vald.Dockerfile: a scratch image holding only what vald builds (NGT, faiss, usearch) with their runtime
# libraries. tools and dev copy it, like tools.Dockerfile did.
{ pkgs, lib }:

with pkgs;
{
  packages = [
    faiss
    ngt
    usearch
    (lib.getLib usearch) # libusearch*
    (lib.getDev usearch) # include/usearch.h
  ];
}
