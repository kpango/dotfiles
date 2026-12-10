# Nix Configuration

This directory contains the cross-platform Nix configuration for macOS (via `nix-darwin`) and NixOS.

## Directory Structure

- `core/`: Contains core configuration files shared across different OS, including version management.
- `modules/`: Contains specific Nix modules like macOS system defaults.
- `profiles/`: Contains top-level configuration definitions for systems and home-manager.
- `hosts/`: Contains host-specific hardware configurations.
- `flake.nix`: The entry point for the Nix configurations.

## Setup

See the main `Makefile` for setup instructions (`make nix/setup`).

## Day to day (NixOS)

The host is detected from the hostname (`desk-threadripper`→`tr`, `proart`, ...); override with
`NIX_HOST_NAME=<host>`. Run from the repo root as your normal user (sudo is used only where needed).

| Command              | What it does                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------- |
| `make nix/switch`    | Rebuild and activate with the committed `flake.lock` (no input update). Use after editing `nix/`.               |
| `make nix/upgrade`   | Update `flake.lock` to the latest inputs, rebuild, activate. Falls back to the previous lock if it won't build. |
| `make nix/update`    | Only update `flake.lock` (no build).                                                                            |
| `make nix/test/eval` | Evaluate every host (fast check before committing).                                                             |

## Fresh install from the NixOS minimal ISO

Boot the ISO in **UEFI** mode, get network, then as root. The minimal ISO has `git`, `parted`, `xfsprogs`,
`dosfstools` and `mkpasswd` but **no `make`**, so borrow it from nixpkgs:

```sh
sudo -i
git clone https://github.com/kpango/dotfiles /root/dotfiles && cd /root/dotfiles   # push your changes first
nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#gnumake -c \
  make nix/install/nixos NIX_HOST_NAME=proart NIX_INSTALL_DISK=/dev/nvme0n1 NIX_INSTALL_CONFIRM=/dev/nvme0n1
```

`NIX_HOST_NAME` is mandatory here (the ISO's hostname is `nixos`, which would otherwise fall back to `tr`).
The target wipes the disk, creates the `boot`/`root` partitions (labels used by `modules/nixos/core/boot.nix`),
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
- Only hosts whose disk is one `boot` + `root` pair fit the target (proart, p1, x1, g2). **tr** has an
  mdadm RAID0 root, a swap partition and UUID-addressed filesystems (`hosts/tr/system/storage.nix`) and needs a
  manual install.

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
