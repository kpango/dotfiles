{
  config,
  username,
  settings,
  ...
}:

# Arch parity, identical on every host: the repo's user units, scripts and hyprland.lua hardcode
# Arch paths (/usr/bin/tmux, /usr/bin/python3, /usr/local/lib/rust/cargo/bin/herdr, ...).
let
  # Everything home-manager installs for the user (home.packages, e.g. herdr, zsh-patina).
  userBin = "${config.home-manager.users.${username}.home.path}/bin";
in
{
  # envfs makes /usr/bin resolve binaries from PATH; the fallback list covers systemd services,
  # whose PATH is minimal and which would otherwise never see home-manager's packages.
  services.envfs = {
    enable = true;
    extraFallbackPathCommands = ''
      for f in ${userBin}/*; do
        [ -e "$out/$(basename "$f")" ] || ln -s "$f" "$out/$(basename "$f")"
      done
    '';
  };

  # Arch installs rust tools under /usr/local/lib/rust/cargo/bin (zsh/20-dev.zsh points CARGO_HOME
  # there once the directory exists). Keep it a real, user-writable directory so `cargo binstall
  # cpz rmz` (installCargoBinTools) can land there, and link in only what the repo's units
  # hardcode (herdr.service, atuin.service PATH).
  systemd.tmpfiles.rules = [
    "d /usr/local/lib/rust 0755 root root -"
    "d /usr/local/lib/rust/cargo 0755 ${username} users -"
    "d /usr/local/lib/rust/cargo/bin 0755 ${username} users -"
    "L+ /usr/local/lib/rust/cargo/bin/herdr - - - - ${userBin}/herdr"
    "L+ /usr/local/lib/rust/cargo/bin/atuin - - - - ${userBin}/atuin"
  ];

  # The home-manager activation runs as a system service with a minimal environment: give it the
  # same CARGO_HOME zsh uses, so cpz/rmz land where PATH looks for them.
  systemd.services."home-manager-${username}".environment.CARGO_HOME = "/usr/local/lib/rust/cargo";

  # arch/limits.conf: the PAM-session limits are in security.nix; this is the same default for
  # systemd-managed services (docker, k3s, ollama).
  systemd.settings.Manager.DefaultLimitNOFILE = toString settings.system.fileDescriptorLimit;
  systemd.user.settings.Manager.DefaultLimitNOFILE = toString settings.system.fileDescriptorLimit;

  # arch/systemd/journald.conf.d/limits.conf
  services.journald.settings.Journal = {
    SystemMaxUse = "512M";
    SystemMaxFileSize = "64M";
    RuntimeMaxUse = "128M";
    Compress = "yes";
  };
}
