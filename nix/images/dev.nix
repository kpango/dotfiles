# dockers/dev.Dockerfile: everything. The union of all toolchain images (shared store paths are stored once, so
# every split build is a cache hit here), plus the dotfiles: the SAME home-manager modules as the hosts (modules/home)
# and the ~/.claude ~/.pi ~/.agy ~/.hermes trees that the Dockerfile made with `make *docker/install`.
{
  pkgs,
  lib,
  inputs,
  mkSpecialArgs,
  src,
  user,
  defs,
}:

let
  hm = inputs.home-manager.lib.homeManagerConfiguration {
    inherit pkgs;
    extraSpecialArgs =
      mkSpecialArgs {
        hostname = "dev-container";
        user = user.name;
        isDarwin = false;
      }
      // {
        # isLinux gates the desktop-only parts of modules/home (GUI apps, systemd user units, Wayland files):
        # a container is Linux but has none of them. mold/pinentry-tty come from devenv.commonLinux in base.nix.
        isLinux = false;
        dotfilesPath = "${src}";
      };
    modules = [
      ../modules/home
      ./home.nix
    ];
  };

  # ~/.claude ~/.pi ... exactly as the Dockerfile's "make *docker/install" (copies, not symlinks)
  agentHome =
    pkgs.runCommand "agent-home"
      {
        nativeBuildInputs = with pkgs; [
          gnumake
          bash
          coreutils
          findutils
          gnused
          gawk
          gnugrep
          git
          perl
          gettext
        ];
      }
      ''
        cp -r ${src} src
        chmod -R u+w src
        home=$out/home/${user.name}
        mkdir -p "$home"
        make -C src claude/docker/install pi/docker/install agy/docker/install hermes/docker/install \
          ROOTDIR="$PWD/src" HOME="$home" USER_ID="$(id -u)" GROUP_ID="$(id -g)"
        # absolute symlinks made by the recipes (memory links) must point at the final HOME
        find "$home" -type l | while read -r l; do
          t=$(readlink "$l")
          case "$t" in "$home"*) ln -sfn "${user.home}''${t#"$home"}" "$l" ;; esac
        done
      '';

  homeRel = lib.removePrefix "/" user.home;
  # ollama and vald are separate containers; vald's libraries come in through tools
  from = map (n: defs.${n}) [
    "base"
    "go"
    "rust"
    "k8s"
    "gcloud"
    "dart"
    "nim"
    "zig"
    "docker"
    "nix"
    "tools"
  ];
in
{
  # gitMinimal is in every toolchain's core; base and tools bring the full git
  packages = lib.remove pkgs.gitMinimal (
    lib.unique (
      lib.concatMap (d: d.packages) from
      ++ [
        pkgs.git
        pkgs.tmux
        pkgs.zsh
        pkgs.helix
      ]
    )
  );
  runAs = user.name;
  entrypoint = defs.docker.entrypoint;
  maxLayers = 120;
  nixConf = true; # nix-command and flakes enabled, like the nix image (the Dockerfile dev image had no nix.conf)

  extraCommands = ''
    h=${homeRel}
    cp -a --no-preserve=ownership ${agentHome}/${homeRel}/. "$h/"
    cp -rs --no-preserve=mode ${hm.config.home-files}/. "$h/"
    d=$h/go/src/github.com/kpango/dotfiles
    mkdir -p "$(dirname "$d")"
    cp -r --no-preserve=mode ${src} "$d"
    # What `make dotfiles/install` places on a host and dev.Dockerfile installed by hand: HOME-level git files, herdr, the
    # tmux.conf.d fragments, and the tmux status scripts that modules/home/dotfiles/shared.nix copies to ~/.zcache.
    install -m 644 ${src}/gitattributes "$h/.gitattributes"
    install -m 644 ${src}/.gitignore "$h/.gitignore"
    mkdir -p "$h/.config/herdr" "$h/.tmux.conf.d" "$h/.zcache"
    install -m 644 ${src}/herdr/config.toml "$h/.config/herdr/config.toml"
    for f in options keybindings status; do
      install -m 644 ${src}/tmux.conf.d/$f.conf "$h/.tmux.conf.d/$f.conf"
    done
    for pair in kube:tmux-kube status-left:tmux-status-left short-path:tmux-short-path status-branch:tmux-status-branch; do
      install -m 755 "${src}/tmux.conf.d/''${pair%%:*}" "$h/.zcache/''${pair##*:}"
    done
    # go.env is GOROOT/go.env in the Dockerfile; GOROOT is the read-only store here
    mkdir -p "$h/.config/go"
    cp ${src}/go.env "$h/.config/go/env"
    ${defs.rust.extraCommands}
  '';

  # files copied out of the Nix store are read-only; the user owns and edits them
  fakeRootCommands = ''
    chmod -R u+w ${homeRel}
    chmod 700 ${homeRel}/{.claude,.pi,.agy,.gemini,.hermes,.omh,.agent}
    ${defs.rust.fakeRootCommands}
  '';
}
