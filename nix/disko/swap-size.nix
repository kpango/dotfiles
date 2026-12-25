# Swap size chosen at provisioning time. `make nix/install/nixos` measures the machine's RAM on the
# installer ISO (RAM rounded up to whole GiB, at least 4 GiB, at most 64 GiB: enough for hibernation
# images without a 250 GB swap on the big workstation) and passes it as NIX_INSTALL_SWAP_SIZE; it is only
# read while disko formats the disks (the installed system's fileSystems never depend on the size), so
# a plain evaluation falls back to `default`.
default:
let
  fromEnv = builtins.getEnv "NIX_INSTALL_SWAP_SIZE";
in
if fromEnv == "" then default else fromEnv
