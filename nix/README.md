# Nix Configuration

This directory contains the cross-platform Nix configuration for macOS (via `nix-darwin`) and NixOS.

## Directory Structure

- `core/`: Contains core configuration files shared across different OS, including version management.
- `core/devenv.nix`: The dev environment shared by hosts and container images (identity/env, the `common` and `host` package
  groups in `devenv-common.nix` / `devenv-host.nix`). See [Container images](#container-images).
- `images/`: Nix-built replacements for the `dockers/*.Dockerfile` image family (`packages.<system>.image-<name>`), one file per image.
- `modules/`: Contains specific Nix modules like macOS system defaults.
- `profiles/`: Contains top-level configuration definitions for systems and home-manager.
- `hosts/`: Contains host-specific hardware configurations.
- `flake.nix`: The entry point for the Nix configurations.

## Setup

See the main `Makefile` for setup instructions (`make nix/setup`).

## Day to day (NixOS)

The host is detected from the hostname (`desk-threadripper`→`tr`, `proart`, ...); override with
`NIX_HOST_NAME=<host>`. Run from the repo root as your normal user (sudo is used only where needed).

| Command                | What it does                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------- |
| `make nix/switch`      | Rebuild and activate with the committed `flake.lock` (no input update). Use after editing `nix/`.               |
| `make nix/upgrade`     | Update `flake.lock` to the latest inputs, rebuild, activate. Falls back to the previous lock if it won't build. |
| `make nix/update`      | Only update `flake.lock` (no build).                                                                            |
| `make nix/test/eval`   | Evaluate every host (fast check before committing).                                                             |
| `make nix/test/mirror` | Build the pinned Home Manager regression for the legacy Make directory mirrors (needs a non-root builder).      |

## Nix build caches

Use [Cachix](https://docs.cachix.org/) as a read-only Nix binary cache: Nix verifies signatures and downloads existing store outputs (including their dependencies) instead of rebuilding them. The existing public `nix-community` cache is enabled on NixOS, in the `nix` and `dev` images, in the Docker fallback for Make, and in CI jobs using `nix-setup`. It is additive to `cache.nixos.org`; CI's existing Magic Nix Cache integration is unchanged. Standalone Determinate Nix on macOS is managed separately.

[ccache](https://ccache.dev/manual/latest.html) reuses C/C++ compiler results. [sccache](https://github.com/mozilla/sccache) also supports Rust and remote compiler-cache storage. Both require wrapping the relevant compiler and can help repeated source compiles, but neither can substitute an entire Nix store output. Keep ccache as a development tool, without changing the compiler used by Nix derivations; do not add sccache for this use case.

The public cache does not store this repository's custom builds on our behalf. Sharing those outputs across hosts and CI would require a repository-controlled cache, its verified public signing key, and write access kept out of untrusted jobs. No cache credentials or upload permissions are configured by these settings.

## One-time recovery for legacy Make directory links (NixOS)

On x1 and p1, Home Manager's `checkLinkTargets` can report `would be clobbered` for five old
Make directory links: `~/.zfunc`, `~/.tmux.conf.d`, `~/.config/helix/themes`, and
`~/.config/ghostty/{themes,shaders}`. Home Manager's `.hm-bak` setting does not back up those symlinks.

From the repo root, run as the affected user (no sudo). Do not run Make installs, Home Manager
activation, or other changes to these paths at the same time. The command is manual, not part of activation.
`--apply` refuses root and refuses any host whose `/etc/os-release` `ID` is not `nixos`, because a
Make-managed link is only a collision where Home Manager has to adopt it. Eligibility is based on the
exact links, not the hostname; x1 and p1 are the hosts where this collision has been confirmed.

```sh
nix/scripts/recover-legacy-mirrors.sh          # preview; makes no changes
nix/scripts/recover-legacy-mirrors.sh --apply  # only after reviewing the preview
```

The script only moves links whose literal targets are the corresponding directories in
`~/go/src/github.com/kpango/dotfiles`, even if the checkout is a symlink. It skips real
files/directories, other links, and destinations with symlinked parents. Each link is renamed
in place to `<path>.make-link-bak` using GNU `mv` with no copy or overwrite. If a backup
already exists for a matching link, the script stops.

An exact link whose checkout directory is gone is reported and left alone. If a rename moves an
unexpected entry, the script restores only that object (pinned by a hardlink, so a sidecar replaced
at the last moment keeps its own object) without overwriting anything, then stops. If the original
name is occupied, it preserves and reports every path involved. If the destination parent moved, it reports
the sidecar's location without trying to restore it.
Prior moves are not rolled back. After successful recovery, retry your normal deployment.
Unrelated collisions still need to be resolved separately.

To undo a move, inspect the saved link with `readlink` and make sure both parent paths are real
directories and the original name is vacant. For example:

```sh
mv --no-copy --update=none-fail -T -- "$HOME/.zfunc.make-link-bak" "$HOME/.zfunc"
```

If Home Manager has already installed a new link there, do not overwrite it. Keep the sidecar
until you have deliberately vacated the original path. Restoring an old link brings back its
Home Manager collision.

## Adding a host and checking invariants

Create `hosts/<name>/` (`default.nix` importing `hardware.nix` and `disk.nix`) and add one line to `nixosHosts` in `flake.nix`.
`modules/nixos/core/invariants.nix` holds the migration's must-hold decisions (no sshd and no TCP 22, Tailscale `--ssh`,
systemd-boot editor off, declarative users) as NixOS assertions, so `make nix/test/eval` and `nix flake check` fail when
one is broken; `nix flake check` also builds every host's disko script.

## Secrets (sops-nix, opt-in)

By default the login hash is `/etc/secrets/<user>.passwd` (`make nix/install/nixos`, `make nix/secrets/passwd`).
To keep it encrypted in the repo instead: `make nix/secrets/sops/key` on the host (prints the age public key), add it
to `.sops.yaml`, `sops secrets/<host>.yaml` with `login-password: <mkpasswd -m yescrypt>`, then set
`custom.secrets = { enable = true; sopsFile = ../../secrets/<host>.yaml; }` in the host. The age key never enters the repo.

## Fresh install from the NixOS minimal ISO

Boot the ISO in **UEFI** mode, get network, then as root. The minimal ISO has `git` and `mkpasswd` but **no `make`**, so borrow it from nixpkgs:

```sh
sudo -i
git clone https://github.com/kpango/dotfiles /root/dotfiles && cd /root/dotfiles   # push your changes first
nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#gnumake -c \
  make nix/install/nixos NIX_HOST_NAME=proart          # lists the disks it would erase and stops
nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#gnumake -c \
  make nix/install/nixos NIX_HOST_NAME=proart NIX_INSTALL_CONFIRM=/dev/nvme0n1
```

`NIX_HOST_NAME` is mandatory here (the ISO's hostname is `nixos`, which would otherwise fall back to `tr`).
The disks and their layout are declared per host with [disko](https://github.com/nix-community/disko)
(`hosts/<host>/disk.nix`, layouts in `disko/`: `single-disk.nix` for x1/g2/proart, `raid0-swap.nix` for the
two-NVMe p1 and tr). The first run only prints the declared disks; `NIX_INSTALL_CONFIRM` must repeat that list
(`"/dev/nvme0n1 /dev/nvme1n1"` for p1). The target then wipes them, creates the partitions (the `boot`/`root`
labels `modules/nixos/core/filesystems.nix` mounts; p1's mounts, swap and resume device come from disko itself),
asks for the login password hash (`/etc/secrets/<user>.passwd`, or `NIX_INSTALL_PASSWD_FILE=`), copies the repo to
`~/go/src/github.com/kpango/dotfiles` and runs `nixos-install --flake`. Installs use the working tree, so
uncommitted changes are included but not recorded anywhere: commit and push first.

What it does **not** reproduce (state that lives outside the repo):

- `tailscale up` (the node must join the tailnet; proart is reachable over Tailscale SSH only)
- `gh auth login` (needed once by `wallpapers-sync`, the wallpapers repo is private)
- the secrets repo: `gh auth login` first, then `ghq get kpango/pass` and, from that checkout, `make link`
  (`~/.password-store`, `~/.netrc`, `~/.ssh/config`, `~/.ssh/github`) and `make restore` (imports the
  GPG key; asks for its passphrase, so run it in your tmux session). Commit signing and `pass` need it.
  `make claude/install` (run by the first home-manager activation) already creates `pass/claude` as a
  plain directory, which makes `ghq get` refuse and leaves the checkout empty: if the clone fails, repair
  it in place (`git restore --staged --worktree --source=HEAD -- . ':(exclude)claude/history.jsonl'`)
  instead of moving `pass/claude` away while Claude Code is running
- Wi-Fi networks, SSH/GPG keys, browser and chat-app logins, hermes
- Every host has a disko layout: one `boot` + `root` pair (proart, x1, g2) or a two-NVMe RAID0 root with swap
  (p1, tr; `disko/raid0-swap.nix`). The disks to erase are listed by the target and must be repeated in
  `NIX_INSTALL_CONFIRM`. Back up first: the RAID0 has no redundancy.

## Login password from kpango/pass

The install prompt password can be temporary. Afterwards, `pass insert nixos/<host>/login` once on each device (one entry per host, e.g. `nixos/proart/login`), then
`make nix/secrets/passwd && make nix/switch` replaces `/etc/secrets/kpango.passwd` with a yescrypt hash of that
entry (plaintext never written to disk; needs an unlocked gpg-agent, so run it in your logged-in session).
`NIX_PASS_ENTRY=` overrides the entry name; the host comes from the hostname (or `NIX_HOST_NAME=`).

## Wi-Fi PSK from kpango/pass

`pass insert wifi/<ssid>` (first line = the PSK), then `make nix/secrets/wifi` (SSIDs: `NIX_WIFI_SSIDS="a b"`,
default `kpango-home`) writes `/etc/NetworkManager/system-connections/<ssid>.nmconnection` (root 600) and reloads
NetworkManager; no `nix/switch` needed. Tailscale uses Google login, so no auth key is stored.

Flakes only see git-tracked files: `git add` new files before `nix/switch` (it refuses otherwise).
After `nix/upgrade`, review and commit `nix/flake.lock`. Hyprland picks up the new config by itself;
`Super+Shift+C` forces a reload.

## Container images

`nix build ./nix#image-<name>` (base go rust k8s gcloud dart nim zig docker nix vald tools dev; x86_64-linux and
aarch64-linux) builds the dev containers from the same definition as the hosts: common package groups from `core/`, the
image's own tools from `images/<name>.nix`, and the same home-manager modules (`modules/home`) for the dotfiles. Host-only
packages never reach an image and container-only packages never reach a host; `nix flake check` enforces it
(`devenv-layers`). Where to add a package, layout and size hacks: [images/README.md](images/README.md).
