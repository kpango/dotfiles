{
  isDarwin,
  dotfilesPath,
  pkgs,
  ...
}:

{
  programs.tmux = {
    enable = true;
    clock24 = true;
    mouse = true;
    plugins = with pkgs.tmuxPlugins; [
      cpu
      resurrect
      {
        # continuum's @continuum-boot defaults to "off", and on every tmux start it then runs
        # `systemctl --user disable tmux.service` (scripts/handle_tmux_automatic_start/
        # systemd_disable.sh). The repo's own systemd/user/tmux.service is linked into
        # ~/.config/systemd/user, so systemd removed that link ~1s after each start. Boot
        # autostart is owned by that unit, not the plugin: neutralise the plugin's disable hook.
        plugin = continuum.overrideAttrs (old: {
          postInstall = (old.postInstall or "") + ''
            printf '#!/usr/bin/env bash\n# neutralised: see nix/modules/home/programs/tmux.nix\nexit 0\n' \
              > $out/share/tmux-plugins/continuum/scripts/handle_tmux_automatic_start/systemd_disable.sh
          '';
        });
        extraConfig = ''
          set -g @continuum-restore 'on'
          set -g @continuum-save-interval '15'
        '';
      }
    ];
    extraConfig =
      let
        # Lines managed by TPM (tmux plugin manager) in the plain-file tmux.conf,
        # stripped here because programs.tmux.plugins above installs the same
        # plugins declaratively instead.
        tpmLines = [
          "set -g @plugin 'tmux-plugins/tpm'\n"
          "set -g @plugin 'tmux-plugins/tmux-cpu'\n"
          "set -g @plugin 'tmux-plugins/tmux-resurrect'\n"
          "set -g @plugin 'tmux-plugins/tmux-continuum'\n"
          "set -g @continuum-restore 'on'\n"
          "set -g @continuum-save-interval '15'\n"
          "if-shell '[ -x ~/.tmux/plugins/tpm/tpm ]' \"run -b '~/.tmux/plugins/tpm/tpm'\"\n"
        ];
        stripTPM = builtins.replaceStrings tpmLines (map (_: "") tpmLines);
        baseConfig = stripTPM (builtins.readFile "${dotfilesPath}/tmux.conf");
      in
      if isDarwin then
        builtins.replaceStrings [ "# set-environment -g PATH" ] [ "set-environment -g PATH" ] baseConfig
      else
        baseConfig;
  };
}
