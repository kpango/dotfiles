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
        isContainer = true;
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

  buildPkgs = pkgs.buildPackages;
  splitLayers =
    buildPkgs.runCommand "split-layers.py" { nativeBuildInputs = [ buildPkgs.python3 ]; }
      ''
        cp ${./size/split_layers.py} split_layers.py
        cp ${./size/test_split_layers.py} test_split_layers.py
        python3 -B -m unittest -v test_split_layers
        cp split_layers.py "$out"
      '';

  homeRel = lib.removePrefix "/" user.home;
  # vald is a separate container; its libraries come in through tools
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
  runAs = user.name; # dev.Dockerfile: USER ${WHOAMI}
  # nim's compiler needs gcc (mk-image's default CC=clang breaks `nim c`).
  env = defs.nim.env;
  inherit (defs.tools) labels; # image.authors, inherited from FROM tools
  entrypoint = [ "/bin/docker-entrypoint" ]; # built into the docker toolchain (docker.nix)
  # Keep dockerTools' original selection budget: 119 store layers plus customisation.
  # The splitter below can spend up to five more slots without changing that selection.
  maxLayers = 120;
  # Remove this dev-only dockerTools override to disable size-based splitting.
  dockerTools = pkgs.dockerTools.override {
    buildPackages = buildPkgs // {
      dockerAutoLayer =
        args:
        # Moby v28.5.2 classic layer store (layer/layer_store.go) caps depth at
        # 125. With no base image, allow 124 store layers plus one customisation layer.
        assert args.fromImage == null;
        (buildPkgs.dockerAutoLayer args).overrideAttrs (old: {
          buildCommand =
            old.buildCommand
            + "\n"
            + ''
              # NAR sizes are a proxy for unpacked bytes; singletons can't be split.
              python3 -P ${splitLayers} "$NIX_ATTRS_JSON_FILE" "$out" 124 ${toString (512 * 1024 * 1024)} > split-layers.json
              mv split-layers.json "$out"
            '';
        });
    };
  };
  nixConf = true; # Nix is usable in dev like in the nix image (nix-conf.nix); the Dockerfile dev image had no nix.conf

  extraCommands = ''
    h=${homeRel}
    cp -a --no-preserve=ownership ${agentHome}/${homeRel}/. "$h/"
    # copies of store files are read-only (dirs too); the lines below add files to them
    chmod -R u+w "$h"
    cp -rs --no-preserve=mode ${hm.config.home-files}/. "$h/"
    d=$h/go/src/github.com/kpango/dotfiles
    mkdir -p "$(dirname "$d")"
    cp -r --no-preserve=mode ${src} "$d"
    # A git checkout, not a bare copy: `nix flake check` of nix/ needs the repo root (the `path:..` input) to be a git tree.
    (
      export HOME=$TMPDIR GIT_AUTHOR_DATE="@$SOURCE_DATE_EPOCH +0000" GIT_COMMITTER_DATE="@$SOURCE_DATE_EPOCH +0000"
      cd "$d"
      ${pkgs.git}/bin/git init -q -b main
      ${pkgs.git}/bin/git add -A
      ${pkgs.git}/bin/git -c user.name=${user.name} -c user.email=${user.name}@localhost commit -q -m "dotfiles snapshot of the image"
    )
    # Files moved to modules/home/dotfiles/shared.nix plain mirrors (gitattributes, .gitignore,
    # herdr, tmux.conf.d) arrive via ${hm.config.home-files} above. Only ~/.zcache needs
    # real copies so zcompile can write .zwc alongside them.
    mkdir -p "$h/.zcache"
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
