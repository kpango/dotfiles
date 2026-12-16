{
  config,
  lib,
  username,
  ...
}:

# Login password hash, either from a file placed by hand (the default: /etc/secrets/<user>.passwd,
# created by `make nix/install/nixos` or `make nix/secrets/passwd`) or, with custom.secrets.enable,
# from a sops-nix secret that lives encrypted in the repo.
#
# Enabling sops (per host, e.g. in hosts/<h>/default.nix):
#   1. on the host:      make nix/secrets/sops/key          (creates /var/lib/sops-nix/key.txt, prints the age public key)
#   2. in the repo:      put the key in .sops.yaml, then `sops secrets/<host>.yaml` with the entry
#                        `login-password: <mkpasswd -m yescrypt output>`
#   3. custom.secrets = { enable = true; sopsFile = ../../../secrets/<host>.yaml; };
# The age key is the only thing that stays outside the repo (never commit it).
let
  cfg = config.custom.secrets;
in
{
  options.custom.secrets = {
    enable = lib.mkEnableOption "sops-nix managed secrets";
    sopsFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      description = "Encrypted YAML holding login-password (required when enable is set).";
    };
    ageKeyFile = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/sops-nix/key.txt";
      description = "Host age private key; created by make nix/secrets/sops/key, never in the repo.";
    };
    loginPasswordFile = lib.mkOption {
      type = lib.types.str;
      default = "/etc/secrets/${username}.passwd";
      description = "File holding the login password hash (user and root).";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.sopsFile != null;
        message = "custom.secrets.enable needs custom.secrets.sopsFile (the encrypted YAML with login-password).";
      }
    ];

    sops = {
      defaultSopsFile = cfg.sopsFile;
      age.keyFile = cfg.ageKeyFile;
      age.generateKey = false;
      # Decrypted before users are created: users.users.*.hashedPasswordFile reads it.
      secrets.login-password.neededForUsers = true;
    };
    custom.secrets.loginPasswordFile = config.sops.secrets.login-password.path;
  };
}
