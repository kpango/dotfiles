# Builds one image: a dockerTools.streamLayeredImage with the container plumbing every Dockerfile image had
# (kpango user uid/gid 1000, NOPASSWD sudo, /.dockerenv, TZ/LANG/TERM, PATH). Usage: mkImage "go" (import ./go.nix kit).
#
# The result is a generator script: `$(nix build ./nix#image-go --print-out-paths) | docker load`.
{
  pkgs,
  lib,
  settings,
  user,
  core,
  size,
  devenv,
  inputs,
}:

let
  inherit (user) home;
  nixUse = import ./nix-conf.nix { inherit lib inputs user; };
  homeRel = lib.removePrefix "/" home;
  uidgid = "${toString user.uid}:${toString user.gid}";

  # Provenance labels and the image tag. CI passes real values with `nix build --impure` (builtins.getEnv reads
  # nothing in pure evaluation, so the defaults below apply there):
  #   IMAGE_VERSION   image tag and org.opencontainers.image.version  (default nightly)
  #   IMAGE_REVISION  org.opencontainers.image.revision, the git commit   (default "unknown")
  #   IMAGE_CREATED   org.opencontainers.image.created and the image config date, ISO 8601 / anything `date -d` reads
  #                   (default: the epoch, like every other timestamp in the image, so equal inputs give equal images)
  # They reach only the image config (baseJson), so the profile and the customisation layer derivations, and the
  # layer contents, stay the same whatever their values. The revision deliberately does not default to self.rev: that
  # would change every image on every commit, and the CI planner compares derivation paths in pure evaluation to find
  # the images a commit really changes.
  fromEnv =
    var: default:
    let
      v = builtins.getEnv var;
    in
    if v == "" then default else v;
  version = fromEnv "IMAGE_VERSION" "nightly";
  revision = fromEnv "IMAGE_REVISION" "unknown";
  created = fromEnv "IMAGE_CREATED" "1970-01-01T00:00:01Z";
  repoUrl = "https://github.com/kpango/dotfiles";

  # First entry wins (dockers/dev.Dockerfile). The Nix profile itself is at /bin, /lib, ...
  # `nix profile install` (nix and dev images) adds its bin dir right after ~/.local/bin.
  mkPath =
    withNixProfile:
    lib.concatStringsSep ":" (
      lib.take 1 path ++ lib.optional withNixProfile nixUse.profileBin ++ lib.drop 1 path
    );
  path = [
    "${home}/.local/bin"
    "/usr/local/bin"
    "${home}/go/bin"
    "/usr/local/lib/rust/cargo/bin"
    "/usr/local/zig"
    "${home}/.npm-global/bin"
    "/bin"
    "/sbin"
  ];

  # EDITOR/VISUAL/PAGER/LESS are the values the NixOS shell init exports (core/devenv.nix).
  baseEnv = devenv.env // {
    PATH = mkPath false;
    LANG = settings.locale;
    LC_ALL = settings.locale;
    LOCALE_ARCHIVE = "${core.locales}/lib/locale/locale-archive";
    TZ = settings.timeZone;
    TZDIR = "/share/zoneinfo";
    TERM = "xterm-256color";
    COLORTERM = "truecolor";
    HOME = home;
    USER = user.name;
    SHELL = "/usr/bin/zsh";
    SSL_CERT_FILE = "/etc/ssl/certs/ca-bundle.crt";
    NIX_SSL_CERT_FILE = "/etc/ssl/certs/ca-bundle.crt";
    GIT_SSL_CAINFO = "/etc/ssl/certs/ca-bundle.crt";
    TERMINFO_DIRS = "/share/terminfo";
    GOPATH = "${home}/go";
    GOBIN = "${home}/go/bin";
    CARGO_HOME = "/usr/local/lib/rust/cargo";
    RUSTUP_HOME = "/usr/local/lib/rust/rustup";
    ZIG_HOME = "/usr/local/zig";
    HELIX_RUNTIME = "/lib/runtime";
    NPM_CONFIG_PREFIX = "/usr/local";
    BUN_INSTALL = "/usr/local";
    # Nix binaries carry their RPATHs; these only point the compilers at the linked headers and libraries
    CPATH = "/include";
    LIBRARY_PATH = "/lib";
    PKG_CONFIG_PATH = "/lib/pkgconfig:/share/pkgconfig";
    CC = "/usr/bin/clang";
    CXX = "/usr/bin/clang++";
  };
in
name:
{
  packages,
  env ? { },
  runAs ? "root",
  entrypoint ? null,
  cmd ? [ "/usr/bin/zsh" ],
  extraCommands ? "",
  fakeRootCommands ? "",
  # Total image layers: store layers plus the customisation layer. The seed
  # below keeps the popularity-selected groups; oversized groups are split by
  # NAR bytes, never dropping store paths, up to maxLayers - 1 store layers.
  maxLayers ? 25,
  autoLayers ? 8,
  layerTarget ? 512 * 1024 * 1024,
  # extra OCI labels on top of the common set below
  labels ? { },
  # nix and dev: use Nix inside the container (nix-conf.nix)
  nixConf ? false,
}:
let
  profile = pkgs.buildEnv {
    name = "${name}-env";
    paths = size.apply (lib.unique packages);
    # Only what is used at run time: no man/info/doc (their outputs are not even referenced).
    pathsToLink = [
      "/bin"
      "/sbin"
      "/lib"
      "/libexec"
      "/include"
      "/etc"
      "/share/terminfo"
      "/share/zsh"
      "/share/bash-completion"
      "/share/zoneinfo"
      "/share/pkgconfig"
      "/share/git-core"
    ];
  };
  # `nix-collect-garbage` deletes store paths that are unregistered or unrooted. The image database is built from the
  # closure of `contents`, so the paths that only extraCommands/fakeRootCommands mention (home-manager files, the rustup
  # toolchain link, ...) would be deleted and leave dangling symlinks. This file lists them (their text carries the
  # references), which registers and roots them.
  gcRoots = pkgs.writeTextDir "share/image-gc-roots" (extraCommands + fakeRootCommands);
  buildPkgs = pkgs.buildPackages;
  splitLayers =
    buildPkgs.runCommand "split-layers.py" { nativeBuildInputs = [ buildPkgs.python3 ]; }
      ''
        install -m 0644 ${./size/split_layers.py} split_layers.py
        install -m 0644 ${./size/test_split_layers.py} test_split_layers.py
        python3 -B -m unittest -v test_split_layers
        install -Dm644 split_layers.py "$out"
      '';
  dockerTools = pkgs.dockerTools.override {
    buildPackages = buildPkgs // {
      dockerAutoLayer =
        args:
        # A base image would consume part of the layer budget; these images have none.
        assert args.fromImage == null;
        (buildPkgs.dockerAutoLayer args).overrideAttrs (old: {
          buildCommand =
            old.buildCommand
            + "\n"
            + ''
              # auto-layer seeds the shared groups within autoLayers - 1 store
              # layers; split the large ones by NAR bytes within the remaining cap.
              python3 -P ${splitLayers} "$NIX_ATTRS_JSON_FILE" "$out" ${toString (maxLayers - 1)} ${toString layerTarget} > split-layers.json
              mv split-layers.json "$out"
            '';
        });
    };
  };
in
assert autoLayers >= 2 || throw "autoLayers must be at least 2";
assert maxLayers > autoLayers || throw "maxLayers must exceed autoLayers";
dockerTools.streamLayeredImage {
  name = "${user.name}/${name}";
  tag = version;
  inherit created;
  maxLayers = autoLayers;
  contents = [ profile ] ++ lib.optional nixConf gcRoots;
  # The Nix database holds the image's own store paths. /nix and /nix/store belong to the image user (single-user Nix,
  # below); the store paths themselves stay root's, because sudo refuses plugins and config that another user owns.
  includeNixDB = nixConf;

  # Runs as the build user, in the image root.
  extraCommands = ''
    # What the profile puts under etc/ (sudoers, sudo.conf, ...) is a symlink into the read-only store. Replace each
    # file and directory this script writes to, never write through the link: a non-root build user cannot.
    for d in etc/pam.d etc/sudoers.d etc/nix; do
      if [ -L $d ]; then
        t=$(readlink -f $d)
        rm $d
        mkdir -p $d
        cp -r --no-preserve=mode "$t"/. $d/
      fi
    done
    rm -f etc/passwd etc/group etc/nsswitch.conf etc/localtime etc/timezone etc/sudoers etc/pam.d/sudo \
      etc/nix/nix.conf etc/nix/registry.json
    mkdir -p etc/pam.d etc/sudoers.d tmp var/tmp root run usr/local/bin usr/local/lib usr/local/include \
      usr/local/share home
    ln -s ../bin usr/bin
    ln -s ../bin usr/sbin
    touch .dockerenv
    echo 'root:x:0:0:root:/root:/bin/bash' > etc/passwd
    echo 'nobody:x:65534:65534:nobody:/var/empty:/bin/false' >> etc/passwd
    echo '${user.name}:x:${toString user.uid}:${toString user.gid}::${home}:/usr/bin/zsh' >> etc/passwd
    printf '%s\n' 'root:x:0:' 'sudo:x:27:${user.name}' 'users:x:${toString user.gid}:${user.name}' \
      'docker:x:${toString user.gid}:${user.name}' 'wheel:x:${toString user.gid}:${user.name}' \
      'nobody:x:65534:' > etc/group
    echo 'hosts: files dns' > etc/nsswitch.conf
    echo 'passwd: files' >> etc/nsswitch.conf
    echo 'group: files' >> etc/nsswitch.conf
    ln -sf /share/zoneinfo/${settings.timeZone} etc/localtime
    echo '${settings.timeZone}' > etc/timezone
    printf '%s\n' 'root ALL=(ALL:ALL) ALL' '%sudo ALL=(ALL) NOPASSWD:ALL' \
      '${user.name} ALL=(ALL) NOPASSWD:ALL' '%users ALL=(ALL) NOPASSWD: ALL' > etc/sudoers
    for s in auth account password session; do
      echo "$s sufficient ${pkgs.linux-pam}/lib/security/pam_permit.so" >> etc/pam.d/sudo
    done
    mkdir -p ${homeRel}/{.config,.cache,.local/bin,.zcache,.data,go/bin}
    ${lib.optionalString nixConf ''
      mkdir -p etc/nix nix/store
      install -m 644 ${pkgs.writeText "nix.conf" nixUse.conf} etc/nix/nix.conf
      install -m 644 ${pkgs.writeText "registry.json" nixUse.registry} etc/nix/registry.json
    ''}
    ${extraCommands}
  '';

  # Runs under fakeroot: ownership and the setuid bit of sudo (a store file cannot be setuid).
  fakeRootCommands = ''
    chown -R 0:0 etc
    chmod 0440 etc/sudoers
    chmod 1777 tmp var/tmp
    chmod 0700 root
    chown -R ${uidgid} ${homeRel}
    ${lib.optionalString nixConf "chown -R ${uidgid} nix"}
    if [ -e bin/sudo ]; then
      rm -f bin/sudo
      install -m 4755 ${pkgs.sudo}/bin/sudo bin/sudo
    fi
    ${fakeRootCommands}
  '';

  config = {
    Env = lib.mapAttrsToList (n: v: "${n}=${v}") (
      baseEnv
      // lib.optionalAttrs nixConf {
        PATH = mkPath true;
        NIX_PATH = "nixpkgs=flake:nixpkgs";
      }
      // env
    );
    User = runAs;
    WorkingDir = home;
    Cmd = cmd;
    Labels = {
      maintainer = "${settings.fullName} <${settings.email}>";
      "org.opencontainers.image.created" = created;
      "org.opencontainers.image.revision" = revision;
      "org.opencontainers.image.source" = repoUrl;
      "org.opencontainers.image.title" = "${user.name}/${name}";
      "org.opencontainers.image.url" = repoUrl;
      "org.opencontainers.image.version" = version;
    }
    // labels;
  }
  // lib.optionalAttrs (entrypoint != null) { Entrypoint = entrypoint; };
}
