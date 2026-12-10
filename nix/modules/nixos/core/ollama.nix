{ lib, pkgs, ... }:

# Local LLM serving on every host (Arch installs ollama). The default package is the Vulkan build:
# one cached binary that runs on the AMD, Intel and NVIDIA GPUs of every host. proart overrides it
# with ollama-rocm (hosts/proart). ollama-cuda is deliberately not used: it is unfree, so it is
# not in the binary cache and every NVIDIA host would compile it on `nix switch`.
{
  services.ollama = {
    enable = true;
    package = lib.mkDefault pkgs.ollama-vulkan;
  };
}
