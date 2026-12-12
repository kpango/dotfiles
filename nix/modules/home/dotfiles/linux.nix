{
  lib,
  pkgs,
  hostname,
  isLinux,
  dotfilesPath,
  ...
}:

{
  # .gnupg/gpg-agent.conf and .docker/config.json were plain mirrors of repo
  # files already covered by Makefile.d/install.mk's DOTFILES_MAP (unlike
  # darwin.nix's gpg-agent.conf, which substitutes in a Nix-built pinentry
  # wrapper path and must stay Nix-managed). Removed here — placed by
  # dotfiles/install instead. The waybar/fcitx5/etc. entries below stay:
  # they mirror ARCH_LINK_MAP, the genuine-Arch-Linux-host Make path this
  # NixOS module is a parallel implementation of, not a duplicate of anything
  # DOTFILES_MAP already covers (CONTEXT.md Invariant-3).
  home.file = lib.mkIf isLinux {
    ".config/mako/config".source = "${dotfilesPath}/desktop/mako.conf";
    ".config/waybar/style.css".source =
      if hostname == "thinkpad-p1-gen5" then
        "${dotfilesPath}/desktop/waybar/style-p1.css"
      else
        "${dotfilesPath}/desktop/waybar/style.css";
    # NixOS runs Hyprland only: the Hyprland session files (hyprland.lua, hypridle, waybar-hyprland,
    # cheatsheet, screenshot.sh) are installed by modules/nixos/desktop/hyprland.nix.
    ".Xdefaults".source = "${dotfilesPath}/desktop/Xdefaults";
    ".config/wofi/config".source = "${dotfilesPath}/desktop/wofi/wofi.conf";
    ".config/wofi/style.css".source = "${dotfilesPath}/desktop/wofi/style.css";
    ".config/fcitx5/conf/classicui.conf".source = "${dotfilesPath}/desktop/fcitx/classicui.conf";
    ".config/fcitx5/config".source = "${dotfilesPath}/desktop/fcitx/fcitx.conf";
    ".config/fcitx5/profile".source = "${dotfilesPath}/desktop/fcitx/profile";
    ".config/psd/psd.conf".text = ''
      # Arch psd.conf, for Chrome stable. Overlayfs needs the psd-overlay-helper the NixOS module lacks.
      USE_OVERLAYFS="no"
      USE_SUSPSYNC="no"
      BROWSERS=("google-chrome")
    '';
    ".Xmodmap".source = "${dotfilesPath}/desktop/Xmodmap";
  };

  # Source Linux env bash profile
  programs.bash.initExtra = lib.mkIf isLinux ''
    source ${dotfilesPath}/desktop/environment
  '';

  # The one repo-provided user unit that is still a plain file (systemd/user/hermes-gateway.service,
  # opt-in: it needs ~/.local/bin/hermes). The other user services are declared in ../services.nix.
  # The repo links it (dotfilesAgentToolsInstall) but nothing enables it, so do it right after,
  # idempotently.
  home.activation.enableRepoUserUnits = lib.mkIf isLinux (
    lib.hm.dag.entryAfter [ "dotfilesAgentToolsInstall" ] ''
      export XDG_RUNTIME_DIR="''${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
      export PATH="${pkgs.systemd}/bin:$PATH"
      if [ -S "$XDG_RUNTIME_DIR/systemd/private" ] || [ -S "$XDG_RUNTIME_DIR/bus" ]; then
        for u in hermes-gateway.service; do
          if [ -e "$HOME/.config/systemd/user/$u" ]; then
            $DRY_RUN_CMD systemctl --user enable "$u" >/dev/null 2>&1 \
              || echo "enableRepoUserUnits: could not enable $u" >&2
          fi
        done
        $DRY_RUN_CMD systemctl --user daemon-reload || true
      else
        echo "enableRepoUserUnits: no user systemd bus yet; units will be enabled on the next activation" >&2
      fi
    ''
  );
}
