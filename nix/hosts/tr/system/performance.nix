{ pkgs, lib, ... }:

{
  # ────────────────────────────────────────────────
  # CPU governor: performance for all cores
  # Threadripper 3990X — 64 cores / 128 threads
  # amd_pstate=disable means the legacy acpi-cpufreq driver
  # controls frequency; governor must be set explicitly.
  # ────────────────────────────────────────────────
  custom.cpuPerformance.enable = true;

  # ────────────────────────────────────────────────
  # KSM — Kernel Same-page Merging
  # Useful on a 251 GB machine running many containers/VMs
  # ────────────────────────────────────────────────
  systemd.tmpfiles.rules = [
    "w /sys/kernel/mm/ksm/run              - - - - 1"
    "w /sys/kernel/mm/ksm/sleep_millisecs  - - - - 200"
    "w /sys/kernel/mm/ksm/pages_to_scan   - - - - 1024"

    # Transparent Huge Pages: always, defrag like Arch tmpfiles.d/thp.conf
    "w /sys/kernel/mm/transparent_hugepage/enabled                        - - - - always"
    "w /sys/kernel/mm/transparent_hugepage/defrag                         - - - - defer+madvise"
    "w /sys/kernel/mm/transparent_hugepage/khugepaged/scan_sleep_millisecs - - - - 1000"
  ];

  # ────────────────────────────────────────────────
  # journald: the size limits are shared (modules/nixos/core/arch-parity.nix); tr adds a rate limit
  # ────────────────────────────────────────────────
  services.journald.settings.Journal = {
    RateLimitIntervalSec = "30s";
    RateLimitBurst = 10000;
  };

  # ────────────────────────────────────────────────
  # irqbalance — distribute IRQs across all 128 threads.
  # Exclude NVMe from balancing: NVMe controllers handle their own
  # IRQ affinity via io_uring / blk-mq and irqbalance moving them
  # causes latency spikes (matches Arch irqbalance.service drop-in).
  # ────────────────────────────────────────────────
  services.irqbalance.enable = true;
  systemd.services.irqbalance.serviceConfig.ExecStart =
    lib.mkForce "${pkgs.irqbalance}/sbin/irqbalance --foreground --banmod=nvme --banmod=i40e";

  # ────────────────────────────────────────────────
  # Security / PAM limits
  # nofile + memlock come from modules/nixos/core/security.nix (imported by tr/default.nix)
  # ────────────────────────────────────────────────
  security.pam.loginLimits = [
    {
      domain = "*";
      type = "soft";
      item = "nproc";
      value = "unlimited";
    }
    {
      domain = "*";
      type = "hard";
      item = "nproc";
      value = "unlimited";
    }
  ];
}
