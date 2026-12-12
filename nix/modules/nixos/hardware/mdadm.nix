{
  config,
  lib,
  pkgs,
  ...
}:

# No mail system here: mdadm --monitor reports events (Fail, DegradedArray, ...) to the journal.
# Without a PROGRAM or MAILADDR the mdmon service crashes (nixpkgs warns about it). Applies to every
# host that assembles an md array (p1 via disko, tr via system/storage.nix).
{
  config = lib.mkIf config.boot.swraid.enable {
    boot.swraid.mdadmConf = lib.mkBefore ''
      PROGRAM ${pkgs.writeShellScript "mdadm-event" ''
        exec ${pkgs.util-linux}/bin/logger -t mdadm -p daemon.warning -- "$@"
      ''}
    '';
  };
}
