{ settings, ... }:

let
  audio = settings.desktop.audio;
in
{
  # Audio (Pipewire setup)
  security.rtkit.enable = audio.enable;
  services.pipewire = {
    inherit (audio) enable;
    alsa = {
      inherit (audio) enable;
      inherit (audio) support32Bit;
    };
    pulse.enable = audio.enable;
  };
}
