# nix/images: the dev container images, built with Nix

One Nix definition for NixOS, macOS and Docker. It replaces the Dockerfiles in `dockers/` under the same names
(`kpango/<name>:nightly`): `base go rust k8s gcloud dart nim zig docker nix vald tools dev`.

## Where do I add a package?

| The tool is...                                                    | Add it to                                              | Visible on       |
| ----------------------------------------------------------------- | ------------------------------------------------------ | ---------------- |
| used by hosts AND was in a Dockerfile (go, kubectl, ripgrep, ...) | a group in `core/devenv-common.nix` (`common`)         | hosts and images |
| only in a Dockerfile (zig, trivy, cargo-binstall tools, ...)      | the `nix/images/<name>.nix` of the image it belongs to | that image + dev |
| only on hosts (desktop, hardware, neovim, nmap, ...)              | `core/devenv-host.nix`                                 | hosts only       |
| installed on hosts by a NixOS option (docker, sudo, git, ...)     | `commonOther.byModule` in `core/devenv-common.nix`     | (registry only)  |

The flake check `devenv-layers` (`nix flake check`) fails if a container-only package shows up in a host package list
(all five NixOS hosts and the Mac) or a host-only package in an image. `dev` takes the union of the other images, so a tool added
to `k8s.nix` is in `kpango/k8s` and `kpango/dev`.

## Use

`packages.<system>.image-<name>` for x86_64-linux and aarch64-linux. Each output is a generator script:

```sh
$(nix build ./nix#image-dev --print-out-paths) | docker load
$(nix build ./nix#image-dev --print-out-paths) | skopeo copy docker-archive:/dev/stdin docker://docker.io/kpango/dev:nightly-amd64
```

Flakes only see git-tracked files: `git add` new files first.

### Labels, tag and image config

Every image carries `maintainer` and `org.opencontainers.image.{title,source,url,revision,version,created}` (`tools` and `dev` also
`image.authors`), as the buildx `--label` flags did. `revision`, `version` (= the image tag) and `created` come from the
environment, so they need `--impure`:

```sh
IMAGE_VERSION=nightly IMAGE_REVISION=$(git rev-parse HEAD) IMAGE_CREATED=$(date -u +%FT%TZ) \
  nix build --impure ./nix#image-nix --print-out-paths
```

Without them (pure evaluation, `nix flake check`, the CI planner) the defaults are `nightly`, `unknown` and the epoch, so equal inputs
give an equal image. Only the image config changes with them, never the profile, the customisation layer or the layer
contents; the CI planner compares derivation paths in pure evaluation, which is why the revision does not default to `self.rev`.

## Layout (read an image like its Dockerfile)

| File              | What                                                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------------------- |
| `<name>.nix` (14) | one image: its packages, env, entrypoint and the tools that exist only there                                          |
| `default.nix`     | wires the 14 files together (`defs`), returns `images`                                                                |
| `mk-image.nix`    | the plumbing every image has: user kpango (1000), NOPASSWD sudo, `/.dockerenv`, TZ/LANG/TERM, PATH, layers (≤25)      |
| `core.nix`        | shell minimum + C toolchain that every image carries; the trimmed locale                                              |
| `home.nix`        | home-manager container profile; dev evaluates `modules/home` unchanged with it (same zsh/tmux/git/helix as the hosts) |
| `size/`           | three image-only size hacks and `split_layers.py`, which `mk-image.nix` uses to keep layers few and bounded           |
| `checks.nix`      | `devenv-layers`                                                                                                       |
| `nix-conf.nix`    | nix.conf, registry pin and profile PATH for using Nix inside `nix` and `dev`                                          |

Folding decisions: `env.Dockerfile` is the user setup in `mk-image.nix` plus the tools in `base.nix`. `vald` is only what
`vald.Dockerfile` builds (NGT, faiss, usearch). Toolchain images are standalone (minimal shell + their toolchain), not "FROM base";
`tools` is base + AI CLIs/LSPs + vald; `dev` is the union. Rust keeps rustup as the front end (a baked nightly would need
rust-overlay/fenix, a new input). `go.env` is installed as `~/.config/go/env` (the Dockerfile wrote into GOROOT, a read-only store
path here). dev keeps `ENTRYPOINT docker-entrypoint` (docker:dind's behaviour) and `CMD /usr/bin/zsh`.

### Layer policy

Every image seeds dockerTools' popularity layering with `autoLayers` (8, at most 7 store groups), then
`split_layers.py` splits oversized groups by NAR bytes up to `maxLayers - 1` store layers; the customisation
layer takes the last slot (`maxLayers = 25`, soft target 512 MiB NAR per layer; single store paths cannot be
split). Every store path stays in exactly one layer, so no package or binary is dropped.

## Using Nix inside `nix` and `dev`

Single-user Nix, no daemon: `/nix` and `/nix/store` belong to kpango (the image's own store paths stay root's, because sudo refuses
plugins that another user owns, so `nix-collect-garbage` only removes what you add), and the image's paths are registered in
`/nix/var/nix/db` (`includeNixDB`), so `nix build`/`nix shell` reuse them instead of downloading. `/etc/nix/nix.conf` (see
`nix-conf.nix`): flakes, cache.nixos.org + nix-community, `trusted-users`, `build-users-group =` and **`sandbox = false`**
(plain `docker run` has no user namespaces; this is for the images only, hosts keep the sandbox). `nixpkgs` in the registry is
pinned to this repo's `flake.lock` revision (fetched on first use, not stored in the image), `NIX_PATH=nixpkgs=flake:nixpkgs`.
`nix profile` lives in `~/.local/state/nix` (`use-xdg-base-directories`) and its `bin` is on PATH. `share/image-gc-roots` lists
the store paths that only the build scripts mention (home-manager files, the rustup link), so `nix-collect-garbage` keeps them.
dev's `~/go/src/github.com/kpango/dotfiles` is a git checkout (one commit), which `nix flake check` of `nix/` needs.

## Size hacks (images only, `size/`)

| File           | What it does                                                                                    | Cost                                                |
| -------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `llvm.nix`     | one LLVM 23 instead of 21 + 23; drops the static `.a` archives of clang/llvm (-1.3 GiB in dev)  | cannot link against LLVM itself                     |
| `wrappers.nix` | ripgrep-all and t-rec lose the ffmpeg/pandoc helpers their wrappers put on PATH (-1.3 GiB each) | rga reads no docx/epub/media, t-rec writes no mp4   |
| `upx.nix`      | `upx --lzma -1` on big static Go tools (k9s, trivy, helm, kubectl, ...)                         | ~150 ms per start, under a minute per big tool, small registry gain |

Delete a line in `size/default.nix` to turn one off; each file says how.

## Not packaged in nixpkgs (nothing is faked)

- go.tools: see the end of `go.nix`; `go-tools-sync` installs the whole `dockers/go.tools` list at run time.
- rust: `cargo-asm` (`cargo-show-asm` is shipped), `kdash`, `leaf`, the baked nightly toolchain. k8s: `kubebox`, `kubectl-rolesum`. nim: `nimgrep`.
- tools: `@byterover/cipher`, `@google/jules` (npm only). `@trailhq/trail-code` is packaged as `pkgs.trail-code` (fixed-output npm build in `overlays/default.nix`) so the `trail` shim from `make claude/docker/install` in dev resolves to a real binary. dev: the hermes installer, `tmux-pane-info`.
- base: the cross compilers `x86_64-linux-gnu-gcc` / `aarch64-linux-gnu-gcc`, `llvm-config` (the llvm dev output needs the static archives that `size/llvm.nix` removes).
- docker: the docker:dind helpers `dind`, `dockerd-entrypoint`, `modprobe`; `docker-proxy` is in moby's libexec where dockerd finds it, not on PATH.
- vald: the C API header `usearch.h` / `libusearch_c` (nixpkgs installs `include/usearch/` and `libusearch_sqlite`); faiss is static only.
