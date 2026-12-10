{
  pkgs,
  ...
}:

let
  # No mail system here: mdadm --monitor reports events (Fail, DegradedArray, ...) to the journal.
  mdadmEvent = pkgs.writeShellScript "mdadm-event" ''
    exec ${pkgs.util-linux}/bin/logger -t mdadm -p daemon.warning -- "$@"
  '';
in
{
  # ────────────────────────────────────────────────
  # mdadm RAID0 on NVMe
  # /dev/md0 assembled from nvme*n*p* partitions
  # UUID from live system: 24419f2a:d88cf8d1:cb2b437a:96cbf870
  # ────────────────────────────────────────────────

  # initrd mdadm configuration (embedded into initramfs)
  boot.swraid = {
    enable = true;
    mdadmConf = ''
      DEVICE partitions
      PROGRAM ${mdadmEvent}
      ARRAY /dev/md0 metadata=1.2 name=archiso:0 UUID=24419f2a:d88cf8d1:cb2b437a:96cbf870
    '';
  };

  # mdadm daemon for monitoring / mail alerts
  systemd.services.mdmonitor = {
    description = "MD RAID monitoring";
    wantedBy = [ "multi-user.target" ];
    after = [ "multi-user.target" ];
    serviceConfig = {
      Type = "forking";
      ExecStart = "${pkgs.mdadm}/bin/mdadm --monitor --scan --daemonise --delay=60";
      PIDFile = "/run/mdadm/monitor.pid";
    };
  };

  # ────────────────────────────────────────────────
  # Root filesystem (XFS on md0p1)
  # md0 carries a partition table; the filesystem is on md0p1 (verified on the Arch desk with
  # lsblk: md0p1 UUID b6089bce-..., PARTUUID 713a6825-...). Options are arch/desk/fstab's, i.e. the
  # geometry of the 2-disk 512k-chunk RAID0, not the shared settings.system.disks.rootOptions.
  # ────────────────────────────────────────────────
  fileSystems."/" = {
    device = "/dev/disk/by-uuid/b6089bce-f495-4ff6-b9a3-16dba13aec79";
    fsType = "xfs";
    options = [
      "rw"
      "noatime"
      "logbufs=8"
      "logbsize=32k"
      "sunit=1024"
      "swidth=2048"
      "noquota"
    ];
  };

  # ────────────────────────────────────────────────
  # EFI system partition
  # ────────────────────────────────────────────────
  # nvme0n1p1 (vfat UUID C088-2652). The PARTUUID 713a6825-... used here before is md0p1, the XFS
  # ROOT partition (Arch's root=PARTUUID=), so /boot could never have mounted.
  fileSystems."/boot" = {
    device = "/dev/disk/by-uuid/C088-2652";
    fsType = "vfat";
    # arch/desk/fstab (stricter masks than the shared bootOptions).
    options = [
      "rw"
      "relatime"
      "fmask=0137"
      "dmask=0027"
      "codepage=437"
      "iocharset=ascii"
      "shortname=mixed"
      "utf8"
      "errors=remount-ro"
    ];
  };

  # /var/tmp as a small tmpfs (arch/desk/fstab).
  fileSystems."/var/tmp" = {
    device = "tmpfs";
    fsType = "tmpfs";
    options = [
      "nodiratime"
      "noatime"
      "nosuid"
      "nodev"
      "size=64m"
    ];
  };

  # ────────────────────────────────────────────────
  # Swap — nvme1n1p1 partition
  # ────────────────────────────────────────────────
  swapDevices = [
    # by UUID like arch/desk/fstab: NVMe numbering can swap between boots
    { device = "/dev/disk/by-uuid/f9d5f646-0f05-4922-a666-19bcbe9c9269"; }
  ];

  # ────────────────────────────────────────────────
  # Supported filesystems
  # ────────────────────────────────────────────────
  boot.supportedFilesystems = [
    "xfs"
    "vfat"
    "ext4"
    "erofs"
  ];
}
