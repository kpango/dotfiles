# Exercise only the pinned Home Manager collision check, never activation.
{
  pkgs,
  home-manager,
  settings,
}:
let
  versions = import ../../../core/versions.nix;
  inherit
    (home-manager.lib.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        {
          home.username = "fixture";
          home.homeDirectory = "/home/fixture";
          home.stateVersion = versions.homeManager;
        }
      ];
    })
    config
    ;
  checker = pkgs.writeShellScript "check-link-targets-only" config.home.activation.checkLinkTargets.data;
  # The fixture hard-codes the historical five destinations, so also fail if the
  # live configuration stops managing one of them (the migration would be moot).
  mirrors = import ./mirrors.nix;
  legacy = {
    ".config/ghostty/shaders" = "ghostty/shaders";
    ".config/ghostty/themes" = "ghostty/themes";
    ".config/helix/themes" = "helix/themes";
    ".tmux.conf.d" = "tmux.conf.d";
    ".zfunc" = "zfunc";
  };
  drifted = pkgs.lib.filter (dest: mirrors.shared.${dest} or null != legacy.${dest}) (
    pkgs.lib.attrNames legacy
  );
in
assert pkgs.lib.assertMsg (
  drifted == [ ]
) "mirrors.nix no longer mirrors these legacy destinations: ${toString drifted}";
pkgs.runCommand "plain-mirror-migration"
  {
    nativeBuildInputs = [ pkgs.coreutils ];
  }
  ''
    bash ${./test-plain-mirror-migration.sh} ${../../../scripts/recover-legacy-mirrors.sh} ${checker} ${pkgs.lib.escapeShellArg settings.dotfilesRelPath}
    touch "$out"
  ''
