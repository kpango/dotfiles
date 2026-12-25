_:

# Wi-Fi latency/throughput tuning shared by every host. Hosts without a Wi-Fi radio are unaffected.
{
  # Power save adds latency and throttles bursts (measured on proart; x1 showed multi-second RTT).
  networking.networkmanager.wifi.powersave = false;
  # Wi-Fi backend is iwd (core/settings/network.nix): NetworkManager's powersave key is not enough there.
  networking.wireless.iwd.settings.DriverQuirks.PowerSaveDisable = "*";

  # Arch wireless-regdom (WIRELESS_REGDOM="JP"): regulatory domain for Wi-Fi channels/power.
  hardware.wirelessRegulatoryDatabase = true;
  boot.extraModprobeConfig = ''
    options cfg80211 ieee80211_regdom=JP
  '';
}
