# Container profile for home-manager. ../modules/home is evaluated unchanged (the same zsh/tmux/git/helix modules
# as the hosts, so the dotfiles are identical); only what makes no sense in a container is switched off.
{ lib, pkgs, ... }:

{
  # No home-manager CLI, manuals or man-db (size).
  programs.home-manager.enable = lib.mkForce false;
  programs.man.enable = lib.mkForce false;
  manual = {
    manpages.enable = lib.mkForce false;
    html.enable = lib.mkForce false;
    json.enable = lib.mkForce false;
  };

  # hm-session-vars.sh points LOCALE_ARCHIVE at i18n.glibcLocales (the full set by default): use the trimmed
  # archive the image already carries.
  i18n.glibcLocales = (import ./core.nix { inherit pkgs lib; }).locales;
}
