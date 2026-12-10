_:

# proart-specific Hyprland settings. The session itself (programs.hyprland, greetd, packages, the
# rewritten arch/hyprland.lua) comes from modules/nixos/desktop/hyprland.nix.
#
# eDP-1 (2880x1800) deliberately keeps the shared lua's `scale = "1"`; the size is compensated by
# the host's ghostty font-size (nix/hosts/proart/default.nix, config.local). It used to be forced to
# 2 here via desktop.hyprland.extraRewrites; to go back, add this rewrite again:
#
#   desktop.hyprland.extraRewrites = [{
#     from = "    output = \"eDP-1\",\n    mode = \"preferred\",\n    position = \"auto\",\n    scale = \"1\",";
#     to = "    output = \"eDP-1\",\n    mode = \"preferred\",\n    position = \"auto\",\n    scale = \"2\",";
#   }];
{
}
