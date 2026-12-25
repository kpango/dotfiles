# Repo file destinations placed by Nix home.file instead of Makefile DOTFILES_MAP.
# Keep in sync with NIX_PLAIN_MIRRORS in Makefile.d/install.mk
# (make test/dotfiles-map enforces it).
{
  # Shared by hosts and the dev image.
  shared = {
    ".config/atuin/config.toml" = "atuin/config.toml";
    ".config/atuin/themes/zed_kpango.toml" = "atuin/themes/zed_kpango.toml";
    ".config/chrome-flags.conf" = "chrome-flags.conf";
    ".editorconfig" = "editorconfig";
    ".config/ghostty/config" = "ghostty.conf";
    ".config/ghostty/shaders" = "ghostty/shaders";
    ".config/ghostty/themes" = "ghostty/themes";
    ".gitattributes" = "gitattributes";
    ".gitignore" = ".gitignore";
    ".config/gitui/key_bindings.ron" = "gitui/key_bindings.ron";
    ".config/gitui/theme.ron" = "gitui/theme.ron";
    ".config/helix/config.toml" = "helix/config.toml";
    ".config/helix/languages.toml" = "helix/languages.toml";
    ".config/helix/themes" = "helix/themes";
    ".config/herdr/config.toml" = "herdr/config.toml";
    ".config/lumen/lumen.config.json" = "lumen.json";
    ".config/sheldon/plugins.toml" = "sheldon.toml";
    ".tmux.conf.d" = "tmux.conf.d";
    ".zfunc" = "zfunc";
  };

  # Host-only (.local/bin/xdg-open would change zsh/00-env.zsh's BROWSER fallback inside
  # the dev container, which intentionally ships without ~/.local/bin/xdg-open).
  # pa-sandbox/trail stay Make-managed: they resolve the live agent tree from
  # their own script location (and sync-manifest expects live symlinks).
  localBin = {
    ".local/bin/xdg-open" = "bin/xdg-open";
    ".local/bin/google-chrome" = "bin/xdg-open";
    ".local/bin/google-chrome-stable" = "bin/xdg-open";
    ".local/bin/open" = "bin/xdg-open";
    ".local/bin/x-www-browser" = "bin/xdg-open";
  };

  # Linux-only (isLinux hosts; excluded from Darwin and the dev image).
  linux = {
    ".config/environment.d/xdg.conf" = "systemd/environment.d/xdg.conf";
    ".gnupg/gpg-agent.conf" = "gpg-agent.conf";
    ".config/systemd/user/agent-decide.service" = "systemd/user/agent-decide.service";
    ".config/systemd/user/hermes-gateway.service" = "systemd/user/hermes-gateway.service";
    ".config/systemd/user/pi-model-catalog-update.service" =
      "systemd/user/pi-model-catalog-update.service";
    ".config/systemd/user/pi-model-catalog-update.timer" = "systemd/user/pi-model-catalog-update.timer";
    ".config/systemd/user/rmlint-scan.service" = "systemd/user/rmlint-scan.service";
    ".config/systemd/user/rmlint-scan.timer" = "systemd/user/rmlint-scan.timer";
  };
}
