{ pkgs, settings, ... }:

{
  # Fonts
  fonts.enableDefaultPackages = true;
  fonts.packages = with pkgs; [
    nerd-fonts.hack
    noto-fonts
    noto-fonts-color-emoji
    noto-fonts-cjk-sans
    # settings.fonts.monospace ("HackGen Console NF"): Arch gets it from ttf-hackgen.
    hackgen-nf-font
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
