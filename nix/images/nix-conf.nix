# Using Nix inside the nix and dev images: a single-user store (no daemon) owned by the image user.
# Images only; the hosts keep their own nix settings in core/common.nix.
{
  lib,
  inputs,
  user,
}:

let
  # Same caches as the hosts (core/common.nix) plus cache.nixos.org, which the NixOS module adds there.
  cacheKeys = [
    "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="
    "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
  ];
  pin = inputs.nixpkgs;
in
{
  conf = ''
    experimental-features = nix-command flakes
    accept-flake-config = true
    max-jobs = auto
    http-connections = 128
    substituters = https://cache.nixos.org https://nix-community.cachix.org
    trusted-public-keys = ${lib.concatStringsSep " " cacheKeys}
    trusted-users = root ${user.name}
    # Single-user store owned by ${user.name}, no daemon, so no build users.
    build-users-group =
    # A plain `docker run` has no user namespaces for the build sandbox. Images only: hosts keep the sandbox.
    sandbox = false
    # profiles go to ~/.local/state/nix (PATH has its bin dir), not ~/.nix-profile
    use-xdg-base-directories = true
  '';

  # `nixpkgs#hello` resolves to the revision of this repo's flake.lock (fetched on use, not stored in the image).
  registry = builtins.toJSON {
    version = 2;
    flakes = [
      {
        from = {
          type = "indirect";
          id = "nixpkgs";
        };
        to = {
          type = "github";
          owner = "NixOS";
          repo = "nixpkgs";
          inherit (pin) rev narHash lastModified;
        };
      }
    ];
  };

  # Where `nix profile` puts the user profile when use-xdg-base-directories is on
  profileBin = "${user.home}/.local/state/nix/profile/bin";
}
