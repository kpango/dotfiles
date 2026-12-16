{ pkgs, settings, ... }:

{
  i18n.inputMethod = {
    enable = true;
    type = settings.desktop.imModule;
    fcitx5.addons = with pkgs; [
      fcitx5-mozc-ut # nixpkgs mozc-ut = all 8 UT dictionaries, like Arch fcitx5-mozc-ut-full
      fcitx5-gtk
    ];
  };
}
