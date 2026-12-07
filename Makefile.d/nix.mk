.PHONY: nix/setup \
	nix/test nix/test/eval nix/test/eval/darwin nix/test/check \
	nix/test/dry-run nix/test/dry-run/darwin \
	nix/test/build nix/test/build/darwin \
	nix/test/vm nix/test/vm/build \
	nix/test/docker \
	nix/fmt nix/fmt/check \
	nix/update nix/switch nix/pull

# ─────────────────────────────────────────────────────────────────────────────
# Variables
# ─────────────────────────────────────────────────────────────────────────────

# Default host for single-host build/vm targets (override: make nix/test/build NIX_HOST_NAME=tr)
NIX_HOST_NAME ?= tr

# Hosts evaluated in nix/test/eval (space-separated)
NIX_TEST_HOSTS ?= tr p1 x1 g2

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
NIX_FLAGS ?= --no-update-lock-file --show-trace \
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
	echo "=> NixOS detected. Updating channels and flakes..."; \
	sudo nix-channel --update; \
	nix flake update ./nix; \
	if [ -f /mnt/etc/nixos/configuration.nix ]; then \
		echo "=> Installing NixOS to /mnt..."; \
		sudo nixos-install --root /mnt --flake ./nix#$(NIX_HOST_NAME); \
	else \
		echo "=> Rebuilding NixOS..."; \
		sudo nixos-rebuild switch --flake ./nix#$(NIX_HOST_NAME); \
	fi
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
		_nixf() { $$_asuser "$$_nix" --extra-experimental-features 'nix-command flakes' "$$@"; }; \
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
## rebuild + activate this host's nix-darwin config (darwin only; prompts for sudo)
nix/switch:
	@if [ "$$(uname -s)" != "Darwin" ]; then \
		echo "Error: nix/switch only supports Darwin (macOS)."; \
		echo "       On NixOS, use: sudo nixos-rebuild switch --flake ./nix#$(NIX_HOST_NAME)"; \
		exit 1; \
	fi
	@if ! command -v nix-update >/dev/null 2>&1; then \
		echo "Error: 'nix-update' not found in PATH."; \
		echo "       It's installed by home-manager (nix/modules/home/programs/nix-update.nix)."; \
		echo "       Run 'make nix/setup' first to bootstrap the initial generation."; \
		exit 1; \
	fi
	@nix-update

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
#   nix/test/eval            — fast: evaluate every NixOS host config (no derivation builds)
#   nix/test/eval/darwin     — fast: evaluate the darwin host config (no derivation builds)
#   nix/test/check           — nix flake check --no-build (type-checks all outputs)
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
# All targets work on Arch Linux / macOS (via Docker) and on NixOS (native nix).
# ─────────────────────────────────────────────────────────────────────────────

# $(call _nix_eval_hosts, label, hosts-var-name, config-attr-prefix, done-msg)
define _nix_eval_hosts
@echo "==================================================="; \
echo " $(1)  — evaluating $(words $($(2))) host(s)"; \
echo "==================================================="; \
failed=0; \
for host in $($(2)); do \
	printf "  %-30s " "$$host"; \
	if $(NIX_RUN) eval \
		".#$(3).$$host.config.system.stateVersion" \
		$(NIX_FLAGS) >/dev/null 2>&1; then \
		echo "OK"; \
	else \
		echo "FAILED"; \
		$(NIX_RUN) eval \
			".#$(3).$$host.config.system.stateVersion" \
			$(NIX_FLAGS) 2>&1 | sed 's/^/    /'; \
		failed=$$((failed + 1)); \
	fi; \
done; \
if [ $$failed -gt 0 ]; then \
	echo ""; \
	echo "  $$failed host(s) failed evaluation."; \
	exit 1; \
fi; \
echo ""; \
echo "  $(4)"
endef

## Evaluate every NixOS host configuration (no build, catches attribute/type errors).
## Fast (~seconds per host using binary cache for eval).
nix/test/eval:
	$(call _nix_eval_hosts,nix/test/eval,NIX_TEST_HOSTS,nixosConfigurations,All hosts evaluated successfully.)

## Evaluate every darwin host configuration (no build, catches attribute/type
## errors). Runs on Linux: darwinSystem's `system = aarch64-darwin` is only
## metadata at this attribute, so no aarch64-darwin builder is required.
nix/test/eval/darwin:
	$(call _nix_eval_hosts,nix/test/eval/darwin,NIX_DARWIN_HOST,darwinConfigurations,Darwin host evaluated successfully.)

## nix flake check --no-build: type-checks all flake outputs without building.
nix/test/check:
	@echo "==================================================="
	@echo " nix/test/check — nix flake check"
	@echo "==================================================="
	@$(NIX_RUN) flake check --no-build $(NIX_FLAGS)
	@echo "  flake check passed."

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
	@$(NIX_RUN) build \
		".#nixosConfigurations.$(NIX_HOST_NAME).config.system.build.toplevel" \
		-j auto $(NIX_FLAGS)
	@echo "  build complete: ./result"

## Build nix-darwin system closure (macOS only).
nix/test/build/darwin:
	@echo "==================================================="
	@echo " nix/test/build/darwin — $(NIX_DARWIN_HOST)"
	@echo "==================================================="
	@. /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh 2>/dev/null || true; \
	cd "$(ROOTDIR)/nix" && \
	nix build --impure \
		".#darwinConfigurations.$(NIX_DARWIN_HOST).system" \
		$(NIX_FLAGS) && \
	echo "  Darwin build complete: ./result"

## Evaluate a NixOS config inside the NixOS Docker container (no native nix required).
## Mirrors the nix-run.sh Docker fallback path used on non-NixOS hosts.
nix/test/docker:
	@echo "==================================================="
	@echo " nix/test/docker — $(NIX_HOST_NAME) via $(NIX_DOCKER_IMAGE)"
	@echo "==================================================="
	@docker volume inspect nix-store-dotfiles >/dev/null 2>&1 \
		|| docker volume create nix-store-dotfiles >/dev/null
	@docker run --rm \
		--workdir /dotfiles/nix \
		--volume "$(ROOTDIR):/dotfiles:ro" \
		--volume "nix-store-dotfiles:/nix" \
		--env "NIX_CONFIG=$(printf '%s\n' \
			'extra-experimental-features = nix-command flakes' \
			'trusted-users = root' \
			'substituters = https://cache.nixos.org/' \
			'trusted-public-keys = cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY=')" \
		"$(NIX_DOCKER_IMAGE)" \
		sh -c 'git config --global --add safe.directory /dotfiles && nix eval \
			".#nixosConfigurations.$(NIX_HOST_NAME).config.system.stateVersion" \
			--no-update-lock-file \
			--extra-experimental-features "nix-command flakes"'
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

## Check that all .nix files are formatted with nixfmt.
nix/fmt/check:
	@echo "=> Checking Nix file formatting..."
	@$(NIX_RUN) run $(NIX_FLAGS) nixpkgs#nixfmt-rfc-style -- --check "$(ROOTDIR)/nix"

## Auto-format all .nix files with nixfmt.
nix/fmt:
	@echo "=> Formatting Nix files..."
	@NIX_WRITABLE=1 $(NIX_RUN) run $(NIX_FLAGS) nixpkgs#nixfmt-rfc-style -- "$(ROOTDIR)/nix"
