# Size hack 2/3: drop heavy helpers from tool wrappers. Images only.
#
# WHY   nixpkgs wraps ripgrep-all (pandoc, ffmpeg, poppler) and t-rec (ffmpeg, imagemagick) so that the helpers are on
#       PATH: 1.3 GiB of closure each. The Dockerfile images installed the plain binaries without any helper; adapters or
#       outputs that need one simply do not apply.
# HOW   a copy of the package whose wrapper scripts no longer name the helper (the store path is replaced by a
#       dummy hash that Nix does not treat as a reference). rga keeps poppler (PDF), fzf and zip; t-rec keeps imagemagick (gif).
# COST  rga cannot read docx/epub/media files, t-rec cannot write mp4.
# REMOVE delete this file and the wrappers line in size/default.nix.
{ pkgs, lib }:

let
  withoutHelpers =
    names: drv:
    pkgs.runCommand drv.name { nativeBuildInputs = [ pkgs.gnused ]; } ''
      cp -a ${drv} $out
      chmod -R u+w $out
      new=$(basename $out)
      for f in $out/bin/*; do
        if [ -f "$f" ] && [ "$(head -c2 "$f")" = '#!' ]; then
          # the wrappers also exec the original output: point them at this copy
          sed -E -i -e 's#/nix/store/[a-z0-9]{32}(-(${lib.concatStringsSep "|" names})[^/:]*)#/nix/store/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\1#g' \
            -e "s#${builtins.substring 11 32 (toString drv)}#''${new:0:32}#g" "$f"
        fi
      done
    '';
in
{
  # package name (lib.getName) -> replacement
  swap = {
    ripgrep-all = withoutHelpers [ "pandoc" "ffmpeg" ] pkgs.ripgrep-all;
    t-rec = withoutHelpers [ "ffmpeg" ] pkgs.t-rec;
  };
}
