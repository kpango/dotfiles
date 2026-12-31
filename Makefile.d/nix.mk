# Paths the flake reads (dotfiles-root path:..); untracked files there are invisible to flakes.
NIX_FLAKE_PATHS := .

.PHONY: nix/setup nix/install/nixos nix/secrets/sops/key nix/secrets/passwd nix/secrets/wifi \
	nix/test nix/test/eval nix/test/eval/darwin nix/test/check nix/test/mirror \
	nix/test/dry-run nix/test/dry-run/darwin \
	nix/test/build nix/test/build/darwin \
	nix/test/vm nix/test/vm/build \
	nix/test/docker \
	nix/fmt nix/fmt/check nix/lint \
	nix/update nix/switch nix/upgrade nix/nixos/rebuild nix/pull

# ─────────────────────────────────────────────────────────────────────────────
# Variables
# ─────────────────────────────────────────────────────────────────────────────

# Flake attribute of the machine this runs on, from its hostname (networking.hostName of each
# nixosConfigurations entry in nix/flake.nix). Unknown hosts (CI, installer ISO) fall back to tr.
NIX_HOST_MAP := desk-threadripper=tr thinkpad-p1-gen5=p1 thinkpad-x1-gen9=x1 hp-dragonfly-g2=g2 proart=proart
NIX_HOSTNAME := $(shell hostname 2>/dev/null)
NIX_HOST_AUTO := $(patsubst $(NIX_HOSTNAME)=%,%,$(filter $(NIX_HOSTNAME)=%,$(NIX_HOST_MAP)))

# Default host for single-host build/vm targets (override: make nix/test/build NIX_HOST_NAME=tr)
NIX_HOST_NAME ?= $(or $(NIX_HOST_AUTO),tr)

# Hosts evaluated in nix/test/eval (space-separated)
NIX_TEST_HOSTS ?= tr p1 x1 g2 proart

# The single darwin host (nix/flake.nix darwinConfigurations attribute) used by every
# *-darwin test target. Checked unconditionally so a plain `make nix/test` catches
# darwin regressions from Linux without waiting on the macOS CI runner.
NIX_DARWIN_HOST := mac

# NixOS container image used when nix is not installed natively
NIX_DOCKER_IMAGE ?= ghcr.io/nixos/nix:latest

# Script that dispatches nix commands to native nix or the NixOS container
# (uses named Docker volume NIX_VOLUME_NAME for persistent nix store)
NIX_RUN := DOTFILES_ROOT="$(ROOTDIR)" \
           NIX_DOCKER_IMAGE="$(NIX_DOCKER_IMAGE)" \
           $(ROOTDIR)/nix/scripts/nix-run.sh

# Flags for test/check targets: use pinned lock file, never update it accidentally
NIX_FLAGS ?= --no-update-lock-file --show-trace --option warn-dirty false \
             --max-jobs auto --cores 0 \
             --option eval-cache true --option download-buffer-size 134217728 --option http-connections 50 \
             --extra-experimental-features 'nix-command flakes'

# Set NIX_PIN_LOCK=1 to make nix/setup build against the committed flake.lock as-is
# instead of first updating to the latest inputs (default: track latest, falling back to
# the committed lock if the latest fails to build).
NIX_PIN_LOCK ?=

# Flags for flake update: allow writing flake.lock
NIX_UPDATE_FLAGS ?= --show-trace \
                    --extra-experimental-features 'nix-command flakes'

# ─────────────────────────────────────────────────────────────────────────────
# nix/setup — install Nix (Determinate), initialise git and build the config
# ─────────────────────────────────────────────────────────────────────────────

define NIX_SETUP_DARWIN
	echo "=> Apple Container is managed by nix-darwin now (modules/darwin/containerization.nix, inputs.nix-apple-container) — no ad-hoc pkg-installer bootstrap needed here."; \
	echo "=> Extracting macOS defaults to all-defaults.nix..."; \
	if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then \
		. /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh; \
	fi; \
	$$(command -v nix) run github:joshryandavis/defaults2nix -- -all -filter dates,state,uuids -out ./all-defaults.nix; \
	if [ -n "$$SUDO_USER" ]; then sudo chown $$SUDO_USER ./all-defaults.nix || true; fi; \
	if [ ! -s ./all-defaults.nix ]; then \
		echo "Warning: defaults2nix failed or returned empty. Creating an empty fallback."; \
		echo "{}" > ./all-defaults.nix; \
	fi
endef

define NIX_BUILD_NIXOS
	if mountpoint -q /mnt 2>/dev/null; then \
		echo "Error: /mnt is mounted (NixOS ISO). Use: make nix/install/nixos NIX_HOST_NAME=$(NIX_HOST_NAME) NIX_INSTALL_CONFIRM=..."; \
		exit 1; \
	fi; \
	echo "=> NixOS detected. Building as the repo owner, then registering + activating as root"; \
	echo "=> (nixos-rebuild as root fails with 'repository path is not owned by current user';"; \
	echo "=>  switch-to-configuration alone would activate without registering the generation)"; \
	_nix=$$(command -v nix) && _nixenv=$$(command -v nix-env) || { echo "Error: nix not found in PATH."; exit 1; }; \
	if [ -n "$$SUDO_USER" ]; then _asuser="sudo -u $$SUDO_USER"; else _asuser=""; fi; \
	_nixf() { $$_asuser "$$_nix" --extra-experimental-features 'nix-command flakes' --option warn-dirty false "$$@"; }; \
	_build() { _nixf build --no-link --print-out-paths "./nix#nixosConfigurations.$(NIX_HOST_NAME).config.system.build.toplevel"; }; \
	_system=""; \
	if [ -z "$(NIX_PIN_LOCK)" ]; then \
		echo "=> Tracking latest inputs: updating flake.lock (previous lock kept as last-known-good)"; \
		_lock_old=$$(cat nix/flake.lock); \
		if _nixf flake update --flake ./nix; then \
			_system=$$(_build) || { \
				echo "warning: build with the latest flake.lock failed - restoring the last-known-good lock"; \
				printf '%s\n' "$$_lock_old" > nix/flake.lock; _system=""; }; \
		else \
			echo "warning: flake update failed - using the existing flake.lock"; \
		fi; \
	fi; \
	[ -n "$$_system" ] || _system=$$(_build) || exit 1; \
	if ! $$_asuser git diff --quiet -- nix/flake.lock 2>/dev/null; then \
		echo "=> flake.lock changed (inputs moved to latest). Review and commit it:"; \
		$$_asuser git diff --stat -- nix/flake.lock; \
	fi; \
	sudo -H "$$_nixenv" -p /nix/var/nix/profiles/system --set "$$_system" || exit 1; \
	sudo -H "$$_system/bin/switch-to-configuration" switch || exit 1
endef

## install Nix (Determinate), init git, and build the NixOS/nix-darwin config for NIX_HOST_NAME
nix/setup:
	@echo "=========================================================="
	@echo " Starting Nix Development Environment Setup"
	@echo " User: $$(whoami), Hostname: $(NIX_HOST_NAME), OS: $$(uname -s)"
	@echo "=========================================================="
	@# The installer binary comes straight from GitHub Releases rather than through
	@# install.determinate.systems (blocked on some networks, e.g. the corporate one
	@# macbook-pro-m3 sits on): it is the same binary that script fetches, and it
	@# embeds both the Determinate Nix tarball and determinate-nixd, so installing
	@# needs no other host. --determinate is explicit to match the existing hosts.
	@if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh; fi; \
	if command -v nix >/dev/null 2>&1; then \
		echo "=> Nix is already installed."; \
	else \
		echo "=> Installing Nix (Determinate Systems)..."; \
		_arch=$$(uname -m); [ "$$_arch" = arm64 ] && _arch=aarch64; \
		_os=$$(uname -s | tr '[:upper:]' '[:lower:]'); \
		_tmp=$$(mktemp -d) || exit 1; \
		curl --retry 3 --retry-all-errors --retry-delay 3 --proto '=https' --tlsv1.2 -sSfL \
			-o "$$_tmp/nix-installer" \
			"https://github.com/DeterminateSystems/nix-installer/releases/latest/download/nix-installer-$$_arch-$$_os" \
			&& chmod +x "$$_tmp/nix-installer" \
			&& "$$_tmp/nix-installer" install --determinate --no-confirm \
			|| { echo "Error: Nix installation failed."; exit 1; }; \
		$(RM) "$$_tmp/nix-installer"; rmdir "$$_tmp"; \
	fi
	@if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh; fi; \
	command -v nix >/dev/null 2>&1 || { echo "Error: nix not found after install."; exit 1; }
	@if [ "$$(uname -s)" = "Darwin" ]; then \
		$(NIX_SETUP_DARWIN); \
	fi
	@echo "=> Initializing Git repository (Flakes require files to be tracked by Git)..."
	@if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then \
		if [ -n "$$SUDO_USER" ]; then sudo -u $$SUDO_USER git init; else git init; fi; \
	fi
	@# Tracking (git add) is all a flake needs. No commit: it would sweep the user's
	@# uncommitted work into an "Initial commit", and on a fresh Mac it fails anyway
	@# (commit.gpgsign is on, but gpg only arrives with nix-darwin).
	@if [ -n "$$SUDO_USER" ]; then sudo -u $$SUDO_USER git add .; else git add .; fi
	@echo "=> Running initial nix build for host: $(NIX_HOST_NAME)..."
	@if [ "$$(uname -s)" = "Darwin" ]; then \
		echo "=> Building as the repo owner, then registering + activating as root"; \
		echo "=> (same split as nix-update: evaluating the flake as root fails with"; \
		echo "=>  'repository path is not owned by current user')"; \
		if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh; fi; \
		_nix=$$(command -v nix) && _nixenv=$$(command -v nix-env) || { echo "Error: nix not found in PATH."; exit 1; }; \
		if [ -n "$$SUDO_USER" ]; then _asuser="sudo -u $$SUDO_USER"; else _asuser=""; fi; \
		_nixf() { $$_asuser "$$_nix" --extra-experimental-features 'nix-command flakes' --option warn-dirty false "$$@"; }; \
		_build() { _nixf build --impure --no-link --print-out-paths "./nix#darwinConfigurations.$(NIX_HOST_NAME).system"; }; \
		_system=""; \
		if [ -z "$(NIX_PIN_LOCK)" ]; then \
			echo "=> Tracking latest inputs: updating flake.lock (previous lock kept as last-known-good)"; \
			_lock_old=$$(cat nix/flake.lock); \
			if _nixf flake update --flake ./nix; then \
				_system=$$(_build) || { \
					echo "warning: build with the latest flake.lock failed - restoring the last-known-good lock"; \
					printf '%s\n' "$$_lock_old" > nix/flake.lock; _system=""; }; \
			else \
				echo "warning: flake update failed - using the existing flake.lock"; \
			fi; \
		fi; \
		[ -n "$$_system" ] || _system=$$(_build) || exit 1; \
		if ! git diff --quiet -- nix/flake.lock 2>/dev/null; then \
			echo "=> flake.lock changed (inputs moved to latest). Review and commit it:"; \
			git diff --stat -- nix/flake.lock; \
		fi; \
		sudo "$$_nixenv" -p /nix/var/nix/profiles/system --set "$$_system" || exit 1; \
		sudo "$$_system/sw/bin/darwin-rebuild" activate || exit 1; \
	elif grep -q "NixOS" /etc/os-release >/dev/null 2>&1 || [ -f /etc/NIXOS ]; then \
		$(NIX_BUILD_NIXOS); \
	else \
		if command -v nixos-rebuild >/dev/null 2>&1; then \
			if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh; fi; sudo nixos-rebuild switch --flake ./nix#$(NIX_HOST_NAME); \
		else \
			echo "=> nixos-rebuild not found, assuming non-NixOS Linux. Skipping NixOS rebuild."; \
		fi; \
	fi
	@echo "=========================================================="
	@echo " Setup complete! Please open a new terminal or run 'exec zsh'"
	@echo "=========================================================="

# ─────────────────────────────────────────────────────────────────────────────
# nix/update — update flake.lock
# ─────────────────────────────────────────────────────────────────────────────

# ─────────────────────────────────────────────────────────────────────────────
# nix/install/nixos — fresh install from the NixOS minimal ISO (DESTRUCTIVE)
# ─────────────────────────────────────────────────────────────────────────────

# The disks to erase are the ones nix/hosts/<host>/disk.nix declares (disko.devices.*.device); the
# installer prints them and NIX_INSTALL_CONFIRM must repeat that exact list (typo/wrong-host guard).
NIX_INSTALL_CONFIRM ?=
# Swap partition size (disko/swap-size.nix); empty = derived from the installer machine's RAM.
NIX_INSTALL_SWAP_SIZE ?=
NIX_INSTALL_PASSWD_FILE ?=
# Home of the installed user's checkout, so later `nixos-rebuild` works in place.
NIX_INSTALL_REPO ?= /mnt/home/$(NIX_INSTALL_USER)/go/src/github.com/kpango/dotfiles
NIX_INSTALL_USER ?= kpango

## disko-provision the host's disks (nix/hosts/<host>/disk.nix: wipe, GPT, RAID0, labelled XFS/vfat/swap, mount on /mnt) and nixos-install NIX_HOST_NAME
## usage (root, on the ISO): make nix/install/nixos NIX_HOST_NAME=proart            (prints the disks it would erase)
##                           make nix/install/nixos NIX_HOST_NAME=proart NIX_INSTALL_CONFIRM=/dev/nvme0n1
##                           make nix/install/nixos NIX_HOST_NAME=p1 NIX_INSTALL_CONFIRM="<the disks it printed>"
##                           (p1 and tr name their disks by /dev/disk/by-id, so the NVMe numbering of the ISO is irrelevant)
nix/install/nixos:
	@# On the ISO the hostname is "nixos", so NIX_HOST_NAME would silently default to tr: always require it.
	@[ -n "$(filter-out file default,$(origin NIX_HOST_NAME))" ] || { \
		echo "Error: name the host explicitly, e.g. NIX_HOST_NAME=proart (flake hosts: $(NIX_TEST_HOSTS))."; exit 1; }
	@[ "$$(id -u)" = 0 ] || { echo "Error: run as root (sudo -i) on the NixOS ISO."; exit 1; }
	@[ -d /sys/firmware/efi ] || { echo "Error: not booted in UEFI mode (systemd-boot needs it); boot the ISO via UEFI."; exit 1; }
	@! mountpoint -q /mnt || { echo "Error: /mnt is already mounted."; exit 1; }
	@# Flakes only see git-tracked files; a new host directory would otherwise be invisible.
	@# (safe.directory: the checkout on the ISO may belong to another uid than root; libgit2 reads
	@# the global config, so nix needs it as well as git.)
	git config --global --add safe.directory '*'
	git -C "$(ROOTDIR)" add nix
	@_disks=$$(NIX_CONFIG="experimental-features = nix-command flakes" nix eval --raw \
		"$(ROOTDIR)/nix#nixosConfigurations.$(NIX_HOST_NAME).config.disko.devices.disk" \
		--apply 'd: builtins.concatStringsSep " " (map (x: x.device) (builtins.attrValues d))') \
	&& [ -n "$$_disks" ] || { echo "Error: $(NIX_HOST_NAME) declares no disko disks."; exit 1; }; \
	if [ "$(NIX_INSTALL_CONFIRM)" != "$$_disks" ]; then \
		echo "This ERASES $$_disks:"; lsblk $$_disks; \
		echo "Re-run with NIX_INSTALL_CONFIRM=\"$$_disks\" to proceed."; exit 1; \
	fi
	@# Swap follows the RAM of the machine being installed (nix/disko/swap-size.nix): whole GiB, at least
	@# 4, at most 64; NIX_INSTALL_SWAP_SIZE (e.g. 32G) overrides. disko reads it through getEnv, which
	@# needs impure evaluation. The disko CLI is the one flake.lock pins (packages.x86_64-linux.disko);
	@# destroy,format,mount leaves the new system mounted on /mnt.
	_swap="$(NIX_INSTALL_SWAP_SIZE)"; \
	[ -n "$$_swap" ] || _swap="$$(awk '/^MemTotal:/ { g = int(($$2 + 1048575) / 1048576); if (g < 4) g = 4; if (g > 64) g = 64; print g "G" }' /proc/meminfo)"; \
	echo "=> swap: $$_swap"; \
	NIX_INSTALL_SWAP_SIZE="$$_swap" NIX_CONFIG="$$(printf 'experimental-features = nix-command flakes\npure-eval = false')" \
		nix run "$(ROOTDIR)/nix#disko" -- --mode destroy,format,mount --yes-wipe-all-disks \
		--flake "$(ROOTDIR)/nix#$(NIX_HOST_NAME)"
	@# users.mutableUsers = false: without this hash the installed system has no login.
	@# Referenced by hosts/proart (users.users.<name>.hashedPasswordFile).
	mkdir -p /mnt/etc/secrets
	@# NIX_INSTALL_PASSWD_FILE: pre-made hash (non-interactive); otherwise prompt.
	if [ -n "$(NIX_INSTALL_PASSWD_FILE)" ]; then $(CP) "$(NIX_INSTALL_PASSWD_FILE)" "/mnt/etc/secrets/$(NIX_INSTALL_USER).passwd"; \
	else mkpasswd -m yescrypt > "/mnt/etc/secrets/$(NIX_INSTALL_USER).passwd"; fi
	chmod 600 "/mnt/etc/secrets/$(NIX_INSTALL_USER).passwd"
	@# Flakes only see git-tracked files; a new host directory would otherwise be invisible.
	@# (safe.directory: the checkout on the ISO may belong to another uid than root)
	git -c safe.directory='*' -C "$(ROOTDIR)" add nix
	mkdir -p "$(dir $(NIX_INSTALL_REPO))"
	$(CP) "$(ROOTDIR)" "$(NIX_INSTALL_REPO)"
	@# nixos-install evaluates the flake as root; nix's libgit2 refuses a repo owned by another uid
	@# ("not owned by current user"). The user's ownership is restored by the chown below.
	chown -R 0:0 "$(NIX_INSTALL_REPO)"
	NIX_CONFIG="experimental-features = nix-command flakes" \
		nixos-install --no-root-passwd --flake "$(NIX_INSTALL_REPO)/nix#$(NIX_HOST_NAME)"
	chown -R 1000:100 "/mnt/home/$(NIX_INSTALL_USER)"
	@# The installed system keeps the RTC in UTC (nix/core/settings.nix), but a machine that came from Arch or
	@# Windows holds local time in it, so the first boot would start 9 h off until chrony steps the clock.
	@# Write the RTC once the ISO's clock is NTP-synchronized; without a synchronized clock leave it alone.
	@timedatectl set-ntp true >/dev/null 2>&1 || true; \
	for _i in $$(seq 30); do \
		[ "$$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ] && break; sleep 1; \
	done; \
	if [ "$$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ]; then \
		hwclock --systohc --utc && echo "=> RTC set to UTC ($$(date -u +%FT%TZ))"; \
	else \
		echo "warning: the clock is not NTP-synchronized, RTC left as is (chrony corrects it after the first boot)"; \
	fi
	@echo "=> Done. Run 'umount -R /mnt && reboot'."

## update flake.lock to the latest input revisions
nix/update:
	@echo "=> Updating flake.lock..."
	@NIX_WRITABLE=1 $(NIX_RUN) flake update $(NIX_UPDATE_FLAGS)

# ─────────────────────────────────────────────────────────────────────────────
# nix/switch — rebuild and activate the running host's nix-darwin configuration
# ─────────────────────────────────────────────────────────────────────────────

# Delegates to the `nix-update` command installed by
# nix/modules/home/programs/nix-update.nix rather than running
# `sudo darwin-rebuild switch --flake` directly — that form fails here because
# darwin-rebuild re-execs as root, and nix's git fetcher then refuses to read
# this repo (owned by the login user). See that file's header comment for the
# full story. Prompts for a sudo password interactively.
# NixOS side: NIX_BUILD_NIXOS builds as the repo owner (nixos-rebuild as root fails with "repository
# path is not owned by current user"), then registers the generation and activates it as root.
# Flakes only see git-tracked files, so refuse to build with untracked files under what the flake reads.
nix/nixos/rebuild:
	@if ! { grep -q NixOS /etc/os-release 2>/dev/null || [ -f /etc/NIXOS ]; }; then \
		echo "Error: this is not NixOS (use make nix/setup)."; exit 1; \
	fi
	@_u=$$(git -C "$(ROOTDIR)" ls-files --others --exclude-standard -- $(NIX_FLAKE_PATHS)); \
	if [ -n "$$_u" ]; then \
		echo "Error: untracked files are invisible to the flake; 'git add' them first:"; \
		echo "$$_u" | sed 's/^/  /'; exit 1; \
	fi
	@echo "=> NixOS host: $(NIX_HOST_NAME) (lock: $(if $(NIX_PIN_LOCK),committed flake.lock,updated to latest))"
	@$(NIX_BUILD_NIXOS)

## rebuild + activate this host's config with the committed flake.lock (NixOS: no input update; darwin: nix-update; prompts for sudo)
nix/switch:
	@if [ "$$(uname -s)" != "Darwin" ]; then \
		$(MAKE) --no-print-directory nix/nixos/rebuild NIX_PIN_LOCK=1 || exit 1; \
		exit 0; \
	fi; \
	_u=$$(git -C "$(ROOTDIR)" ls-files --others --exclude-standard -- $(NIX_FLAKE_PATHS)); \
	if [ -n "$$_u" ]; then \
		echo "Error: untracked files are invisible to the flake; 'git add' them first:"; \
		echo "$$_u" | sed 's/^/  /'; exit 1; \
	fi; \
	if ! command -v nix-update >/dev/null 2>&1; then \
		echo "Error: 'nix-update' not found in PATH."; \
		echo "       It's installed by home-manager (nix/modules/home/programs/nix-update.nix)."; \
		echo "       Run 'make nix/setup' first to bootstrap the initial generation."; \
		exit 1; \
	fi; \
	nix-update

## update flake.lock to the latest inputs, then rebuild + activate (falls back to the previous lock if the latest does not build; commit flake.lock afterwards)
nix/upgrade:
	@if [ "$$(uname -s)" = "Darwin" ]; then \
		$(MAKE) --no-print-directory nix/switch; \
	else \
		$(MAKE) --no-print-directory nix/nixos/rebuild NIX_PIN_LOCK=; \
	fi

# ─────────────────────────────────────────────────────────────────────────────
# nix/pull — pre-fetch the NixOS container image
# ─────────────────────────────────────────────────────────────────────────────

## pull the NixOS container image (NIX_DOCKER_IMAGE) used on non-NixOS hosts
nix/pull:
	@echo "=> Pulling NixOS container image: $(NIX_DOCKER_IMAGE)"
	@docker pull "$(NIX_DOCKER_IMAGE)"

# ─────────────────────────────────────────────────────────────────────────────
# nix/test targets
#
# Hierarchy:
#   nix/test                 — eval + eval/darwin + flake-check + dry-run + dry-run/darwin (default CI gate)
#   nix/test/eval            — evaluate every NixOS host's system derivation (drvPath; nothing is built)
#   nix/test/eval/darwin     — evaluate the darwin host's system derivation (drvPath; nothing is built)
#   nix/test/check           — nix flake check --no-build (type-checks all outputs)
#   nix/test/mirror          — build the pinned Home Manager legacy-mirror recovery regression
#   nix/test/dry-run         — resolve NixOS derivation graph (NIX_HOST_NAME) without building binaries
#   nix/test/dry-run/darwin  — resolve the darwin host's derivation graph, same way
#   nix/test/build           — full NixOS system closure build (slow; useful before switch)
#   nix/test/vm              — build & boot a QEMU VM for interactive smoke-testing
#
# nix/test/eval/darwin and nix/test/dry-run/darwin run entirely on Linux: attribute
# evaluation and --dry-run derivation-graph resolution need no aarch64-darwin
# builder (they only read the flake and query substituters), so they catch the
# same class of regression that used to be visible only via the darwin-build CI
# job on a real macOS runner (see nix/test/build/darwin) — several minutes
# there vs. seconds here, and they run on every push/PR instead of needing a
# scarcer macOS runner slot.
#
# All targets work on any Linux / macOS host (via Docker) and on NixOS (native nix).
# ─────────────────────────────────────────────────────────────────────────────

# $(call _nix_eval_hosts, label, hosts-var-name, config-attr-prefix, done-msg, attr-suffix)
#
# Evaluates the host's derivation (drvPath), not a leaf option such as system.stateVersion: errors
# inside home-manager modules or package expressions (e.g. an overlay that reads an attribute which
# vanished upstream) are only raised when the whole system derivation is evaluated, and a
# stateVersion check passes straight through them. Evaluation warnings (renamed or deprecated
# options) are listed; set NIX_EVAL_STRICT=1 to make them fail the target.
define _nix_eval_hosts
@echo "==================================================="; \
echo " $(1)  — evaluating $(words $($(2))) host(s)"; \
echo "==================================================="; \
failed=0; \
for host in $($(2)); do \
	printf "  %-30s " "$$host"; \
	_log=$$(mktemp); \
	if $(NIX_RUN) eval --raw ".#$(3).$$host.$(5)" $(NIX_FLAGS) >/dev/null 2>"$$_log"; then \
		_w=$$(grep -c '^evaluation warning' "$$_log" || true); \
		if [ "$$_w" -gt 0 ]; then \
			echo "OK ($$_w evaluation warning(s))"; \
			sed -n 's/^evaluation warning: /    warning: /p' "$$_log"; \
			if [ -n "$(NIX_EVAL_STRICT)" ]; then failed=$$((failed + 1)); fi; \
		else \
			echo "OK"; \
		fi; \
	else \
		echo "FAILED"; \
		sed 's/^/    /' "$$_log"; \
		failed=$$((failed + 1)); \
	fi; \
	$(RM) "$$_log"; \
done; \
if [ $$failed -gt 0 ]; then \
	echo ""; \
	echo "  $$failed host(s) failed evaluation."; \
	exit 1; \
fi; \
echo ""; \
echo "  $(4)"
endef

## Evaluate every NixOS host's system derivation (drvPath: catches attribute/type errors anywhere in the
## module tree, home-manager and packages; nothing is built). Lists evaluation warnings (NIX_EVAL_STRICT=1 fails on them).
nix/test/eval:
	$(call _nix_eval_hosts,nix/test/eval,NIX_TEST_HOSTS,nixosConfigurations,All hosts evaluated successfully.,config.system.build.toplevel.drvPath)

## Evaluate the darwin host's system derivation (drvPath; nothing is built). Runs on
## Linux: darwinSystem's `system = aarch64-darwin` is only metadata at this attribute,
## so no aarch64-darwin builder is required.
nix/test/eval/darwin:
	$(call _nix_eval_hosts,nix/test/eval/darwin,NIX_DARWIN_HOST,darwinConfigurations,Darwin host evaluated successfully.,system.drvPath)

## nix flake check --no-build: type-checks all flake outputs without building.
nix/test/check:
	@echo "==================================================="
	@echo " nix/test/check — nix flake check"
	@echo "==================================================="
	@$(NIX_RUN) flake check --no-build $(NIX_FLAGS)
	@echo "  flake check passed."

## Build only the opt-in legacy Make directory mirror recovery regression (pinned
## Home Manager checkLinkTargets, never activation). Needs a non-root builder:
## native Nix or CI, not the root single-user Docker fallback.
nix/test/mirror:
	@echo "==================================================="
	@echo " nix/test/mirror — legacy mirror recovery"
	@echo "==================================================="
	@$(NIX_RUN) build --no-link $(NIX_FLAGS) -L .#checks.x86_64-linux.plain-mirror-migration
	@echo "  legacy mirror recovery check passed."

## Dry-run build: fully resolve the derivation graph for NIX_HOST_NAME without
## downloading/compiling anything. Catches missing packages and hash mismatches.
nix/test/dry-run:
	@echo "==================================================="
	@echo " nix/test/dry-run — $(NIX_HOST_NAME)"
	@echo "==================================================="
	@$(NIX_RUN) build \
		".#nixosConfigurations.$(NIX_HOST_NAME).config.system.build.toplevel" \
		--dry-run $(NIX_FLAGS)
	@echo "  dry-run passed."

## Dry-run build for the darwin host: fully resolve its derivation graph without
## downloading/compiling anything. Catches missing packages and hash mismatches
## (e.g. the `lumen` regression this target exists to catch locally, before it
## reaches darwin-build CI) from Linux, no aarch64-darwin builder required.
nix/test/dry-run/darwin:
	@echo "==================================================="
	@echo " nix/test/dry-run/darwin — $(NIX_DARWIN_HOST)"
	@echo "==================================================="
	@$(NIX_RUN) build \
		".#darwinConfigurations.$(NIX_DARWIN_HOST).system" \
		--dry-run $(NIX_FLAGS)
	@echo "  Darwin dry-run passed."

## Full system build: compile the entire NixOS system closure for NIX_HOST_NAME.
## This is slow but produces an artifact that nixos-rebuild switch can activate.
## Override host with: make nix/test/build NIX_HOST_NAME=p1
nix/test/build:
	@echo "==================================================="
	@echo " nix/test/build — $(NIX_HOST_NAME)"
	@echo "==================================================="
	@_out=$$($(NIX_RUN) build --no-link --print-out-paths \
		".#nixosConfigurations.$(NIX_HOST_NAME).config.system.build.toplevel" \
		-j auto $(NIX_FLAGS)) || exit 1; \
	echo "  build complete: $$_out"

## Build nix-darwin system closure (macOS only).
nix/test/build/darwin:
	@echo "==================================================="
	@echo " nix/test/build/darwin — $(NIX_DARWIN_HOST)"
	@echo "==================================================="
	@. /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh 2>/dev/null || true; \
	cd "$(ROOTDIR)/nix" && \
	out=$$(nix build --impure --no-link --print-out-paths \
		".#darwinConfigurations.$(NIX_DARWIN_HOST).system" \
		$(NIX_FLAGS)) && \
	echo "  Darwin build complete: $$out"

## Evaluate a NixOS config inside the NixOS Docker container (no native nix required).
## Mirrors the nix-run.sh Docker fallback path used on non-NixOS hosts.
nix/test/docker:
	@echo "==================================================="
	@echo " nix/test/docker — $(NIX_HOST_NAME) via $(NIX_DOCKER_IMAGE)"
	@echo "==================================================="
	@FORCE_NIX_DOCKER=1 $(NIX_RUN) eval --raw \
		".#nixosConfigurations.$(NIX_HOST_NAME).config.system.build.toplevel.drvPath" \
		$(NIX_FLAGS) >/dev/null
	@echo "  Docker eval passed."

## Build a QEMU VM image for NIX_HOST_NAME without launching it.
## Suitable for CI: the image is at ./result/bin/run-$(NIX_HOST_NAME)-vm.
## Override host: make nix/test/vm/build NIX_HOST_NAME=x1
nix/test/vm/build:
	@echo "==================================================="
	@echo " nix/test/vm/build — $(NIX_HOST_NAME)"
	@echo "==================================================="
	@. /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh 2>/dev/null || true; \
	if ! command -v nix >/dev/null 2>&1; then \
		echo "Error: 'nix' must be installed natively to build VM images."; \
		exit 1; \
	fi; \
	cd "$(ROOTDIR)/nix" && \
	nix build \
		".#nixosConfigurations.$(NIX_HOST_NAME).config.system.build.vm" \
		$(NIX_FLAGS) && \
	REAL_VM=$$(ls ./result/bin/run-*-vm 2>/dev/null | head -1) && \
	if [ -z "$$REAL_VM" ]; then \
		echo "Error: no run-*-vm binary found in ./result/bin/ after nix build"; \
		ls -la ./result/bin/ 2>/dev/null || echo "  (result/bin/ does not exist)"; \
		exit 1; \
	fi && \
	ln -sfvn "$$(realpath "$$REAL_VM")" "./run-$(NIX_HOST_NAME)-vm" && \
	echo "  Symlinked: ./nix/run-$(NIX_HOST_NAME)-vm -> $$(realpath "$$REAL_VM")" && \
	echo "  VM image ready: ./run-$(NIX_HOST_NAME)-vm"

## Build a QEMU VM image for NIX_HOST_NAME and launch it interactively.
##
## Requirements:
##   - nix must be installed natively (KVM devices cannot be passed into Docker)
##   - KVM kernel module loaded: modprobe kvm_amd (or kvm_intel)
##   - Port 2222 free on host (forwarded to VM SSH :22)
##
## Controls:
##   Ctrl-A X   quit QEMU
##   ssh -p 2222 kpango@localhost   SSH into the running VM
##
## Override host with: make nix/test/vm NIX_HOST_NAME=x1
nix/test/vm:
	@echo "==================================================="
	@echo " nix/test/vm — $(NIX_HOST_NAME)"
	@echo "==================================================="
	@. /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh 2>/dev/null || true; \
	if ! command -v nix >/dev/null 2>&1; then \
		echo "Error: 'nix' must be installed natively to start VMs."; \
		echo "       KVM device nodes (/dev/kvm) cannot be exposed inside Docker."; \
		echo "       Run 'make nix/setup' first, then retry."; \
		exit 1; \
	fi; \
	if [ ! -c /dev/kvm ]; then \
		echo "Error: /dev/kvm not found. Load the KVM module first:"; \
		echo "       sudo modprobe kvm_amd   # for AMD CPUs"; \
		echo "       sudo modprobe kvm_intel  # for Intel CPUs"; \
		exit 1; \
	fi; \
	cd "$(ROOTDIR)/nix" && \
	echo "=> Building VM image..." && \
	nix build \
		".#nixosConfigurations.$(NIX_HOST_NAME).config.system.build.vm" \
		$(NIX_FLAGS) && \
	REAL_VM=$$(ls ./result/bin/run-*-vm 2>/dev/null | head -1) && \
	if [ -z "$$REAL_VM" ]; then \
		echo "Error: no run-*-vm binary found in ./result/bin/ after nix build"; \
		exit 1; \
	fi && \
	ln -sfvn "$$(realpath "$$REAL_VM")" "./run-$(NIX_HOST_NAME)-vm" && \
	echo "=> VM ready. SSH: ssh -p 2222 kpango@localhost  |  Quit: Ctrl-A X" && \
	QEMU_NET_OPTS="hostfwd=tcp::2222-:22" \
	QEMU_OPTS="-m 4096 -smp 4 -enable-kvm" \
	./run-$(NIX_HOST_NAME)-vm

## Default CI test gate: eval + eval/darwin + flake check + dry-run + dry-run/darwin.
## Override host with: make nix/test NIX_HOST_NAME=p1
nix/test: nix/test/eval nix/test/eval/darwin nix/test/check nix/test/dry-run nix/test/dry-run/darwin
	@echo ""
	@echo "==================================================="
	@echo " All nix tests passed for $(NIX_HOST_NAME)."
	@echo "==================================================="

# ─────────────────────────────────────────────────────────────────────────────
# nix/fmt — formatting
# ─────────────────────────────────────────────────────────────────────────────

NIX_PASS_ENTRY  ?= nixos/$(NIX_HOST_NAME)/login
NIX_PASSWD_FILE ?= /etc/secrets/$(NIX_INSTALL_USER).passwd

## Replace the login password hash (users.mutableUsers = false) with one derived from the pass entry
## NIX_PASS_ENTRY (default nixos/<host>/login, one entry per device). Create it first: `pass insert nixos/<host>/login`.
## The plaintext never touches the disk; takes effect at the next `make nix/switch`.
## create this host's age key for sops-nix (once; never commit it) and print the public key for .sops.yaml
nix/secrets/sops/key:
	@command -v age-keygen >/dev/null || { echo "ERROR: age-keygen is not installed (nix shell nixpkgs#age)"; exit 1; }
	@[ ! -e /var/lib/sops-nix/key.txt ] || { echo "Key exists: /var/lib/sops-nix/key.txt"; age-keygen -y /var/lib/sops-nix/key.txt; exit 0; }
	sudo install -d -m 700 /var/lib/sops-nix
	sudo sh -c 'umask 077; age-keygen -o /var/lib/sops-nix/key.txt'
	sudo age-keygen -y /var/lib/sops-nix/key.txt

nix/secrets/passwd:
	@command -v pass >/dev/null || { echo "ERROR: pass is not installed"; exit 1; }
	@command -v mkpasswd >/dev/null || { echo "ERROR: mkpasswd is not installed"; exit 1; }
	@pass show "$(NIX_PASS_ENTRY)" >/dev/null 2>&1 || { \
		echo "ERROR: pass entry '$(NIX_PASS_ENTRY)' is missing or cannot be decrypted."; \
		echo "  gpg-agent unlocked? Create it with: pass insert $(NIX_PASS_ENTRY)"; exit 1; }
	@set -e; hash="$$(pass show "$(NIX_PASS_ENTRY)" | head -n 1 | tr -d '\n' | mkpasswd -m yescrypt -s)"; \
		case "$$hash" in '$$y$$'*) ;; *) echo "ERROR: unexpected hash output"; exit 1;; esac; \
		printf '%s\n' "$$hash" | sudo install -D -m 600 -o root -g root /dev/stdin "$(NIX_PASSWD_FILE)"; \
		echo "updated $(NIX_PASSWD_FILE) from pass:$(NIX_PASS_ENTRY); run 'make nix/switch' to apply"

NIX_WIFI_SSIDS ?= kpango-home
NIX_NM_DIR     ?= /etc/NetworkManager/system-connections

## Write a NetworkManager profile (WPA-PSK) per SSID in NIX_WIFI_SSIDS from the pass entry wifi/<ssid>
## (first line = the PSK) and reload NetworkManager. Create it first: `pass insert wifi/<ssid>`.
## Profiles live under /etc (root 600), not in the Nix store; `nix/switch` is not needed.
nix/secrets/wifi:
	@command -v pass >/dev/null || { echo "ERROR: pass is not installed"; exit 1; }
	@command -v uuidgen >/dev/null || { echo "ERROR: uuidgen is not installed"; exit 1; }
	@set -e; for ssid in $(NIX_WIFI_SSIDS); do \
		psk="$$(pass show "wifi/$$ssid" 2>/dev/null | head -n 1)" || true; \
		if [ -z "$$psk" ]; then echo "ERROR: pass entry 'wifi/$$ssid' is missing or cannot be decrypted (pass insert wifi/$$ssid)"; exit 1; fi; \
		uuid="$$(uuidgen --sha1 --namespace @dns --name "$$ssid")"; \
		printf '[connection]\nid=%s\nuuid=%s\ntype=wifi\n\n[wifi]\nmode=infrastructure\nssid=%s\n\n[wifi-security]\nauth-alg=open\nkey-mgmt=wpa-psk\npsk=%s\n\n[ipv4]\nmethod=auto\n\n[ipv6]\naddr-gen-mode=default\nmethod=auto\n' \
			"$$ssid" "$$uuid" "$$ssid" "$$psk" | sudo install -D -m 600 -o root -g root /dev/stdin "$(NIX_NM_DIR)/$$ssid.nmconnection"; \
		echo "updated $(NIX_NM_DIR)/$$ssid.nmconnection from pass:wifi/$$ssid"; \
	done
	@sudo nmcli connection reload

## Lint the Nix code: statix (rules in nix/statix.toml) and deadnix (unused arguments/bindings). Fails on any finding.
nix/lint:
	@echo "=> statix + deadnix (versions pinned by flake.lock via the devShell)"
	@$(NIX_RUN) develop $(NIX_FLAGS) -c sh -c 'statix check --config statix.toml . && deadnix --fail .'
	@echo "  lint passed."

## Check that all .nix files are formatted with nixfmt.
nix/fmt/check:
	@echo "=> Checking Nix file formatting..."
	@$(NIX_RUN) fmt $(NIX_FLAGS) -- --check $$(cd "$(ROOTDIR)/nix" && find . -name '*.nix' -not -path './result/*')

## Auto-format all .nix files with nixfmt.
nix/fmt:
	@echo "=> Formatting Nix files..."
	@NIX_WRITABLE=1 $(NIX_RUN) fmt $(NIX_FLAGS) -- $$(cd "$(ROOTDIR)/nix" && find . -name '*.nix' -not -path './result/*')
