{
  config,
  pkgs,
  username,
  settings,
  ...
}:

{
  # udev rules (modules/nixos/hardware/udev.nix, tr) use GROUP="uinput"; without the
  # group udev logs "Failed to resolve group 'uinput'" on every device event. This
  # also loads the uinput module and creates the group.
  hardware.uinput.enable = true;

  # Security Hardening
  security.sudo = {
    wheelNeedsPassword = false;
    extraConfig = ''
      Defaults !always_set_home
      Defaults env_keep+="HOME"
    '';
  };
  security.pam.loginLimits = [
    {
      domain = "*";
      type = "soft";
      item = "nofile";
      value = "${toString settings.system.fileDescriptorLimit}";
    }
    {
      domain = "*";
      type = "hard";
      item = "nofile";
      value = "${toString settings.system.fileDescriptorLimit}";
    }
    {
      domain = "*";
      type = "soft";
      item = "memlock";
      value = "unlimited";
    }
    {
      domain = "*";
      type = "hard";
      item = "memlock";
      value = "unlimited";
    }
  ];

  # User Configuration
  users.mutableUsers = false;
  users.allowNoPasswordLogin = true;
  users.users.${username} = {
    isNormalUser = true;
    uid = settings.system.uid;
    home = "/home/${username}";
    createHome = true;
    # Arch's `loginctl enable-linger`: user services (tmux, atuin, ...) survive logout.
    linger = true;
    shell = pkgs.zsh;
    # userGroups is shared with Arch; skip the names this NixOS config does not define.
    extraGroups = builtins.filter (g: config.users.groups ? ${g}) settings.userGroups;
    # users.mutableUsers = false means no password unless one is declared (and `passwd` would be
    # reverted on every activation), so a fresh install could not be logged into at all. The hash
    # lives outside the repo; `make nix/install/nixos` creates it (mkpasswd -m yescrypt), or by hand:
    #   mkdir -p /etc/secrets && mkpasswd -m yescrypt > /etc/secrets/${username}.passwd
    # Activation fails loudly if the file is missing, which beats a silent lockout. Remote login goes
    # through Tailscale SSH (see hosts/proart, hosts/tr), so no SSH keys are declared here.
    hashedPasswordFile = "/etc/secrets/${username}.passwd";
    openssh.authorizedKeys.keys = [ ];
  };

  # root uses the same hash file, so one pass entry and `make nix/secrets/passwd` cover both
  # accounts. Without this root stays locked (users.mutableUsers = false). This only opens the
  # console / `su -`: sshd keeps PermitRootLogin = "no" (core/settings/network.nix) and sudo needs
  # no password for wheel.
  users.users.root.hashedPasswordFile = "/etc/secrets/${username}.passwd";
}
