{ pkgs, settings, ... }:

{
  # Fonts
  fonts.enableDefaultPackages = true;
  fonts.packages = with pkgs; [
    nerd-fonts.hack
    noto-fonts
    # noto-fonts-color-emoji and noto-fonts-cjk-sans come from fonts.enableDefaultPackages; hackgen-nf-font
    # (settings.fonts.monospace, "HackGen Console NF"; Arch gets it from ttf-hackgen) from core/common.nix.
  ];
  fonts.fontconfig.defaultFonts = {
    monospace = [
      settings.fonts.monospace
    ];
    emoji = [
      settings.fonts.emoji
    ];
  };
}
