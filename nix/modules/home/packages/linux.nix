{
  pkgs,
  lib,
  isLinux,
  ...
}:

{
  # discord/ghostty/slack/zoom-us are also already covered for darwin via
  # modules/darwin/applications.nix (as discord/ghostty-bin/slack/zoom-us).
  #
  # workstyle builds for aarch64-darwin per nixpkgs meta.platforms, but it
  # renames workspaces by querying Sway/i3/Hyprland's IPC socket — there is no
  # macOS window manager it can talk to, so shipping the binary would be dead
  # weight, not a working feature. Not added.
  home.packages = lib.mkIf isLinux (
    with pkgs;
    [
      mold
      discord
      ghostty
      # PipeWire TUI mixer (Waybar volume click -> output tab, mic right-click -> input tab; see
      # desktop/waybar/config-hyprland.json). Replaces pavucontrol.
      wiremix
      # dockers/base.Dockerfile apt-installs pinentry-tty for GPG TTY prompts
      # (zsh/20-ssh-gpg.zsh wires gpg-agent's pinentry to the tmux TTY).
      # darwin already gets pinentry_mac via dotfiles/darwin.nix.
      pinentry-tty
      slack
      zoom-us
    ]
  );
}
