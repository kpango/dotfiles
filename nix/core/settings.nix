let
  constants = import ./settings/constants.nix;
  inherit (constants)
    username
    homeLinux
    homeDarwin
    dotfilesRelPath
    portHTTP
    ;
in
{
  # User settings
  inherit username;
  fullName = "kpango";
  # Matches dotfiles/gitconfig. These two were previously "kpango@local.dev",
  # which never took effect: gitconfig is included last and overrode it.
  email = "kpango@vdaas.org";

  git = {
    # Git identity per local account name.
    #
    # dotfiles/gitconfig hardcodes an identity and a signing key, and
    # home-manager appends `includes` last, so it wins over anything set via
    # programs.git.settings. modules/home/programs/git.nix re-applies the entry
    # below *after* the include so that per-account values actually take effect.
    #
    # signingKey = null disables commit/tag signing for that account. This is
    # required for any account that does not hold the key: gitconfig sets
    # commit.gpgsign and tag.gpgsign to true, so inheriting a key that is not in
    # the local keyring makes every commit and tag fail to sign.
    identities = {
      kpango = {
        name = "kpango";
        email = "kpango@vdaas.org";
        signingKey = "89013853239E4E9A";
      };
    };
  };

  # Home directories base paths (parent of ~, not the dotfiles repo)
  homeDirectories = {
    linux = homeLinux;
    darwin = homeDarwin;
  };

  # Path of this repository relative to $HOME
  inherit dotfilesRelPath;

  # Localization settings
  timeZone = "Asia/Tokyo";
  locale = "en_US.UTF-8";

  # UI / Font settings
  fonts = {
    monospace = "HackGen Console NF";
    emoji = "Noto Color Emoji";
  };

  # Network & Infrastructure settings
  network = import ./settings/network.nix constants;

  # Services Configuration
  services = {
    gopls = {
      # Loopback only. The daemon used to be started with `-listen=:37374`,
      # which binds every interface — on a laptop that exposes a Go language
      # server to whatever network it is joined to, and macOS does not filter
      # it by default.
      host = "127.0.0.1";
      port = 37374;
      logfile = "/tmp/gopls.daemon.log";
    };
  };

  # Virtualization Configuration
  virtualisation = {
    docker = {
      enable = true;
      enableOnBoot = true;
      autoPrune = true;
      insecureRegistryPort = portHTTP;
    };
    libvirtd = {
      enable = true;
    };
    k3s = {
      enable = true;
      role = "server";
      extraFlags = [
        "--cluster-init"
        "--disable=traefik,servicelb"
      ];
    };
  };

  # macOS Specific Configuration
  darwin = import ./settings/darwin.nix;

  # Hardware/Platform architecture settings
  system = import ./settings/system.nix constants;

  # Hardware Power & Cooling settings
  hardware = import ./settings/hardware.nix;

  # User groups configuration
  userGroups = [
    "audio"
    "autologin"
    "disk"
    "docker"
    "input"
    "libvirtd"
    "networkmanager"
    "power"
    "pulse"
    "pulse-access"
    "storage"
    "systemd-journal"
    "uinput"
    "video"
    "wheel"
    "wireshark"
  ];

  # Nix and Nixpkgs Settings
  nix = {
    # No host shares its disk with Windows or another OS (boot.nix lists only NixOS generations), so
    # the RTC holds UTC. A local-time RTC made boots start 9 h ahead until chrony stepped the clock.
    hardwareClockInLocalTime = false;
  };

  # Desktop Environment Settings
  desktop = {
    editor = "hx";
    keyboard = {
      layout = "us";
      options = "ctrl:nocaps";
    };
    imModule = "fcitx5";
    audio = {
      enable = true;
      support32Bit = true;
    };
    printing = {
      enable = true;
    };
  };
}
