{
  # Homebrew is intentionally disabled: every cask that used to live here is
  # now a nixpkgs package, so GUI apps are pinned by the same flake.lock as
  # the rest of the system. See modules/darwin/applications.nix for the
  # cask -> nixpkgs mapping.
  #
  # Two former casks have no aarch64-darwin equivalent in nixpkgs and are
  # deliberately dropped — install them by hand if they are ever needed:
  #   google-japanese-ime  (mozc is meta.platforms = linux only)
  #   messenger            (not packaged at all)
  #
  # `cleanup` stays "none" rather than "zap": if Homebrew is ever re-enabled
  # on a machine, "zap" would uninstall every brew package missing from the
  # (now empty) casks list below.
  homebrew = {
    enable = false;
    autoUpdate = false;
    upgrade = false;
    cleanup = "none";
    taps = [ ];
    casks = [ ];
  };
  masApps = { };
  # `aliases.colima` (colima's own VM sizing flags) lived here; removed along with colima
  # itself — see modules/darwin/containerization.nix for its apple/container replacement.
  dock = {
    wvous-br-corner = 14; # 14 = Put Display to Sleep
    # macOS only fires a hot corner without a modifier when the matching
    # wvous-*-modifier key is present and 0. Without it the corner silently
    # requires a modifier chord, which reads as "the hot corner is broken".
    # nix-darwin has no typed option for it, so it goes through
    # CustomUserPreferences in modules/darwin/preferences.nix.
    wvous-br-modifier = 0;
    autohide = true;
    # largesize only has an effect while magnification is on; it was
    # previously set without it, making the value dead config.
    magnification = true;
    largesize = 68;
    mineffect = "genie";
    showRecents = false;
  };
  keyboard = {
    # macOS counterpart of desktop.keyboard.options = "ctrl:nocaps" further
    # down, which only applies to the Linux/X11 hosts.
    remapCapsLockToControl = true;
  };
  preferences = {
    AppleInterfaceStyle = "Dark";
    AppleLanguages = [
      "en-JP"
      "ja-JP"
    ];
    screencaptureType = "png";
  };
}
