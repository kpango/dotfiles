{
  lib,
  pkgs,
  hostname,
  isLinux,
  dotfilesPath,
  ...
}:

let
  mirrors = import ./mirrors.nix;
in

{
  # mirrors.linux (gpg-agent.conf, environment.d/xdg.conf, systemd user units)
  # is placed below; .docker/config.json stays Make-managed. The
  # waybar/fcitx5/etc. entries mirror ARCH_LINK_MAP, the genuine-Arch-Linux-host
  # Make path this NixOS module is a parallel implementation of (CONTEXT.md
  # Invariant-3).
  home.file = lib.mkIf isLinux (
    lib.mkMerge [
      {
        ".config/mako/config".source = "${dotfilesPath}/desktop/mako.conf";
        ".config/waybar/style.css".source =
          if hostname == "thinkpad-p1-gen5" then
            "${dotfilesPath}/desktop/waybar/style-p1.css"
          else
            "${dotfilesPath}/desktop/waybar/style.css";
        # NixOS runs Hyprland only: the Hyprland session files (hyprland.lua, hypridle, waybar-hyprland,
        # cheatsheet, screenshot.sh) are installed by modules/nixos/desktop/hyprland.nix.
        ".config/wofi/config".source = "${dotfilesPath}/desktop/wofi/wofi.conf";
        ".config/wofi/style.css".source = "${dotfilesPath}/desktop/wofi/style.css";
        ".config/fcitx5/conf/classicui.conf".source = "${dotfilesPath}/desktop/fcitx/classicui.conf";
        ".config/fcitx5/config".source = "${dotfilesPath}/desktop/fcitx/fcitx.conf";
        ".config/fcitx5/profile".source = "${dotfilesPath}/desktop/fcitx/profile";
        # Linux/Hyprland/Wayland env; Make skipped this on Darwin and the dev image
        # (isLinux = false), so keep it out of shared.nix's plainMirrors.
        ".config/psd/psd.conf".text = ''
          # Arch psd.conf, for Chrome stable. Overlayfs needs the psd-overlay-helper the NixOS module lacks.
          USE_OVERLAYFS="no"
          USE_SUSPSYNC="no"
          BROWSERS=("google-chrome")
        '';
      }
      (lib.mapAttrs (_dest: rel: {
        source = "${dotfilesPath}/${rel}";
      }) mirrors.linux)
    ]
  );

  # Source Linux env bash profile
  programs.bash.initExtra = lib.mkIf isLinux ''
    source "${dotfilesPath}/desktop/environment"
  '';

  # systemd/user/*.service/.timer plain files are placed by mirrors.linux home.file;
  # hermes-gateway.service stays opt-in (needs ~/.local/bin/hermes) and nothing
  # enables it elsewhere, so enable it right after dotfilesAgentToolsInstall,
  # idempotently, once the unit file exists.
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
