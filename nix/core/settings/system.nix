constants:
let
  inherit (constants)
    sysctlMaxFiles
    sysctlNetMaxBuffer
    sysctlTcpBufferLimits
    sysctlUdpMinBuffer
    sysctlSomaxconn
    ;
in
{
  linux = "x86_64-linux";
  darwin = "aarch64-darwin";
  uid = 1000;
  fileDescriptorLimit = 524288;
  # Filesystem Labels & Options
  disks = {
    rootLabel = "root";
    rootOptions = [
      "rw"
      "noatime"
      "nodiratime"
      "inode64"
      "logbufs=8"
      "logbsize=256k"
      "noquota"
    ];
    bootLabel = "boot";
    bootOptions = [
      "rw"
      "relatime"
      # /boot holds the systemd-boot random seed; bootctl warns if the mount is world accessible.
      "fmask=0077"
      "dmask=0077"
      "codepage=437"
      "iocharset=iso8859-1"
      "shortname=mixed"
      "utf8"
      "errors=remount-ro"
    ];
  };
  # Kernel & OS Performance Tuning
  kernel = {
    # Universal params applied to all generic NixOS hosts via modules/nixos/core/boot.nix.
    # zswap.zpool is intentionally absent: z3fold/zbud were removed in kernel 6.15 and the
    # zpool parameter itself in 6.18, so zsmalloc is the only allocator left.
    params = [
      "quiet"
      "nowatchdog"
      "cgroup_no_v1=all"
      "zswap.enabled=1"
      "zswap.compressor=zstd"
    ];
    blacklistedModules = [
      "pcspkr"
      "intel_pmc_bxt"
      "iTCO_vendor_support"
      "iTCO_wdt"
      "snd_pcsp"
    ];
    sysctl = {
      "fs.aio-max-nr" = sysctlMaxFiles;
      "fs.file-max" = sysctlMaxFiles;
      "fs.epoll.max_user_watches" = 39688724;
      "kernel.nmi_watchdog" = 0;
      "kernel.panic" = 30;
      "kernel.perf_event_paranoid" = 0;
      "kernel.sched_rt_runtime_us" = -1;
      "kernel.shmmax" = 17179869184;
      "kernel.threads-max" = 4000000;
      "net.core.default_qdisc" = "fq";
      "net.core.netdev_budget" = 600;
      "net.core.netdev_budget_usecs" = 8000;
      "net.core.netdev_max_backlog" = 16384;
      "net.core.optmem_max" = 40960;
      "net.core.rmem_default" = sysctlNetMaxBuffer;
      "net.core.rmem_max" = sysctlNetMaxBuffer;
      "net.core.rps_sock_flow_entries" = 32768;
      "net.core.somaxconn" = sysctlSomaxconn;
      "net.core.wmem_default" = sysctlNetMaxBuffer;
      "net.core.wmem_max" = sysctlNetMaxBuffer;
      "net.ipv4.conf.all.accept_source_route" = 0;
      "net.ipv4.conf.all.rp_filter" = 1;
      "net.ipv4.conf.default.accept_redirects" = 0;
      "net.ipv4.conf.default.accept_source_route" = 0;
      "net.ipv4.conf.lo.accept_redirects" = 0;
      "net.ipv4.conf.lo.accept_source_route" = 0;
      "net.ipv4.icmp_echo_ignore_broadcasts" = 1;
      "net.ipv4.ip_forward" = 1;
      "net.ipv4.ip_local_port_range" = "1024 65535";
      "net.ipv4.tcp_abort_on_overflow" = 1;
      "net.ipv4.tcp_congestion_control" = "bbr";
      "net.ipv4.tcp_ecn" = 1;
      "net.ipv4.tcp_fastopen" = 3;
      # Unlimited notsent bytes let a bulk transfer (docker push, nix substitution) fill the send
      # queue and stall interactive flows behind it; PMTU black holes (tailnet 1280, tunnels)
      # are probed around instead of stalling.
      "net.ipv4.tcp_notsent_lowat" = 131072;
      "net.ipv4.tcp_mtu_probing" = 1;
      "net.ipv4.tcp_fin_timeout" = 30;
      "net.ipv4.tcp_keepalive_intvl" = 5;
      "net.ipv4.tcp_keepalive_probes" = 4;
      "net.ipv4.tcp_keepalive_time" = 20;
      "net.ipv4.tcp_max_syn_backlog" = sysctlSomaxconn;
      "net.ipv4.tcp_max_tw_buckets" = 2000000;
      "net.ipv4.tcp_moderate_rcvbuf" = 1;
      "net.ipv4.tcp_no_metrics_save" = 1;
      "net.ipv4.tcp_orphan_retries" = 3;
      "net.ipv4.tcp_rfc1337" = 1;
      "net.ipv4.tcp_rmem" = sysctlTcpBufferLimits;
      "net.ipv4.tcp_sack" = 1;
      "net.ipv4.tcp_slow_start_after_idle" = 0;
      "net.ipv4.tcp_syncookies" = 1;
      "net.ipv4.tcp_timestamps" = 1; # tcp_tw_reuse and PAWS need timestamps; kernel default
      "net.ipv4.tcp_tw_reuse" = 1;
      "net.ipv4.tcp_window_scaling" = 1;
      "net.ipv4.tcp_wmem" = sysctlTcpBufferLimits;
      "net.ipv4.udp_rmem_min" = sysctlUdpMinBuffer;
      "net.ipv4.udp_wmem_min" = sysctlUdpMinBuffer;
      "net.netfilter.nf_conntrack_max" = 1048560;
      "vm.max_map_count" = 262144;
      "vm.nr_hugepages" = 0;
      "vm.overcommit_memory" = 2;
      "vm.overcommit_ratio" = 99;
      "vm.panic_on_oom" = 1;
      "vm.swappiness" = 1;
      "vm.vfs_cache_pressure" = 50;
    };
    extraModprobeConfig = ''
      # nvidia-tweaks.conf
      options nvidia NVreg_UsePageAttributeTable=1 NVreg_InitializeSystemMemoryAllocations=0 NVreg_EnableStreamMemOPs=1
      options nvidia_drm modeset=1
    '';
  };
}
