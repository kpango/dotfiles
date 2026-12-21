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
}:

let
  inherit (user) home;
  homeRel = lib.removePrefix "/" home;
  uidgid = "${toString user.uid}:${toString user.gid}";

  # First entry wins (dockers/dev.Dockerfile). The Nix profile itself is at /bin, /lib, ...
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
    PATH = lib.concatStringsSep ":" path;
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
  maxLayers ? 100,
  exposedPorts ? { },
  # `nix` image only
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
in
pkgs.dockerTools.streamLayeredImage {
  name = "kpango/${name}";
  tag = "nightly";
  inherit maxLayers;
  contents = [ profile ];

  # Runs as the build user, in the image root.
  extraCommands = ''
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
      mkdir -p etc/nix
      printf '%s\n' 'experimental-features = nix-command flakes' 'accept-flake-config = true' \
        'max-jobs = auto' 'http-connections = 128' > etc/nix/nix.conf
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
    if [ -e bin/sudo ]; then
      rm -f bin/sudo
      cp ${pkgs.sudo}/bin/sudo bin/sudo
      chmod 4755 bin/sudo
    fi
    ${fakeRootCommands}
  '';

  config = {
    Env = lib.mapAttrsToList (n: v: "${n}=${v}") (baseEnv // env);
    User = runAs;
    WorkingDir = home;
    Cmd = cmd;
    ExposedPorts = exposedPorts;
    Labels = {
      maintainer = "${settings.fullName} <${settings.email}>";
      "org.opencontainers.image.source" = "https://github.com/kpango/dotfiles";
    };
  }
  // lib.optionalAttrs (entrypoint != null) { Entrypoint = entrypoint; };
}
