.PHONY: dotfiles/install dotfiles/compile dotfiles/clean dotfiles/perm precompile/zsh \
        mac/install mac/link mac/copy mac/clean \
        claude/install claude/docker/install \
        pi/install pi/docker/install pi/models/update pi/models/sync pi/models/timer/install \
        rmlint/timer/install \
        agy/install agy/docker/install \
        hermes/install hermes/docker/install hermes/systemd/install hermes/cron/install hermes/cron/check \
        agent-decide/systemd/install \
        graph/init \
        pinentry/install pinentry/update \
        network/unifi/install \
        echo run \
        link copy clean perm \
        mac_link mac_copy \
        tmux/go/install \
        tmux/go/update

MODE ?= link

# On an activated NixOS/nix-darwin host, skip DOTFILES_MAP destinations owned by
# home-manager by default (direct `make claude/install` etc. must not replace the
# store symlinks). Override with NIX_MANAGED= (empty) for a plain bootstrap.
NIX_MANAGED ?= $(shell { [ -f /etc/NIXOS ] || [ -L /run/current-system ] || [ -e /nix/var/nix/profiles/system ]; } && printf 1)
# Destinations placed by home-manager (shared.nix plainMirrors + linux.nix xdg.conf).
NIX_PLAIN_MIRRORS := .zfunc .gitattributes .gitignore .tmux.conf.d .editorconfig \
	.local/bin/xdg-open .local/bin/google-chrome .local/bin/google-chrome-stable \
	.local/bin/open .local/bin/x-www-browser \
	.config/atuin/config.toml .config/atuin/themes/zed_kpango.toml .config/chrome-flags.conf \
	.config/ghostty/config .config/ghostty/shaders .config/ghostty/themes \
	.config/gitui/key_bindings.ron .config/gitui/theme.ron \
	.config/helix/config.toml .config/helix/languages.toml .config/helix/themes \
	.config/herdr/config.toml .config/lumen/lumen.config.json \
	.config/sheldon/plugins.toml .config/environment.d/xdg.conf .gnupg/gpg-agent.conf \
	.config/systemd/user/agent-decide.service .config/systemd/user/hermes-gateway.service \
	.config/systemd/user/pi-model-catalog-update.service \
	.config/systemd/user/pi-model-catalog-update.timer \
	.config/systemd/user/rmlint-scan.service .config/systemd/user/rmlint-scan.timer

# $(call ATOMIC_SYMLINK_FUNC,src,dest,prefix)
# Atomically create or replace symlink dest -> src (prefix is empty or `sudo`).
# No-op when dest already points to exact target src. Uses Python os.symlink +
# os.replace(2) when python3 is available; falls back to same-dir temp symlink
# + mv -Tf/-hf or ln -sfvn otherwise.
define ATOMIC_SYMLINK_FUNC
	{ \
		_as_src="$(1)"; _as_dst="$(2)"; \
		case "$$_as_dst" in ""|"/"|"$(HOME)"|"$(HOME)/"|"$(HOME)/."|*/..|*/../*) \
			echo "ATOMIC_SYMLINK_FUNC: refusing unsafe target: $$_as_dst" >&2; exit 1 ;; \
		esac; \
		if [ -z "$$_as_src" ]; then \
			echo "ATOMIC_SYMLINK_FUNC: refusing empty source for $$_as_dst" >&2; exit 1; \
		fi; \
		if $(3) test -L "$$_as_dst" && [ "$$($(3) readlink "$$_as_dst" 2>/dev/null)" = "$$_as_src" ]; then \
			:; \
		elif _as_py="$$(command -v python3 2>/dev/null)" && [ -x "$$_as_py" ]; then \
			$(3) "$$_as_py" -I -B -c 'import errno, os, secrets, sys; src, dst = sys.argv[1], sys.argv[2]; parent = os.path.dirname(dst) or "."; base = os.path.basename(dst); exec("tmp = None\ntry:\n for _ in range(32):\n  c = os.path.join(parent, f\".{base}.tmp.{os.getpid()}.{secrets.token_hex(6)}\")\n  try:\n   os.symlink(src, c); tmp = c; break\n  except FileExistsError:\n   continue\n if tmp is None:\n  raise OSError(errno.EEXIST, \"temp symlink allocation failed\", dst)\n os.replace(tmp, dst); tmp = None\nfinally:\n if tmp is not None:\n  try: os.unlink(tmp)\n  except OSError: pass")' "$$_as_src" "$$_as_dst"; \
		else \
			_as_dir="$$(dirname "$$_as_dst")"; \
			_as_base="$$(basename "$$_as_dst")"; \
			_as_tmp="$$_as_dir/.$$_as_base.tmp.$$$$"; \
			$(3) $(RM) "$$_as_tmp" 2>/dev/null || true; \
			if $(3) ln -s "$$_as_src" "$$_as_tmp" 2>/dev/null && ( $(3) mv -Tf "$$_as_tmp" "$$_as_dst" 2>/dev/null || $(3) mv -hf "$$_as_tmp" "$$_as_dst" 2>/dev/null ); then \
				:; \
			else \
				$(3) $(RM) "$$_as_tmp" 2>/dev/null || true; \
				$(3) ln -sfvn "$$_as_src" "$$_as_dst"; \
			fi; \
		fi; \
	}
endef

# $(call ENSURE_DIR_0700_FUNC,dir1 dir2 ...)
# Ensure each real directory exists with mode 0700 (skip if symlink).
define ENSURE_DIR_0700_FUNC
	for _d in $(1); do \
		if [ -L "$$_d" ]; then \
			continue; \
		elif [ -d "$$_d" ]; then \
			chmod 700 "$$_d"; \
		else \
			install -d -m 700 "$$_d"; \
		fi; \
	done
endef

# $(call SHARE_ROOT_LINK_FUNC,src,root_dest)
# Share a user directory with root via symlink root_dest -> src.
# Skips mountpoints; when mountpoint(1) is absent (e.g. macOS), refuses to
# delete a real non-symlink directory.
define SHARE_ROOT_LINK_FUNC
	if command -v mountpoint >/dev/null 2>&1; then \
		if ! sudo mountpoint -q "$(2)" 2>/dev/null; then \
			if sudo test -d "$(2)" && ! sudo test -L "$(2)"; then \
				sudo $(RM) "$(2)"; \
			fi; \
			$(call ATOMIC_SYMLINK_FUNC,$(1),$(2),sudo); \
		fi; \
	else \
		if sudo test -d "$(2)" && ! sudo test -L "$(2)"; then \
			echo "warning: skipping root share $(2) (real directory and mountpoint(1) unavailable)" >&2; \
		else \
			$(call ATOMIC_SYMLINK_FUNC,$(1),$(2),sudo); \
		fi; \
	fi
endef

define DEPLOY_FUNC
	{ \
		_df_src="$(1)"; _df_dst="$(2)"; \
		case "$$_df_dst" in ""|"/"|"$(HOME)"|"$(HOME)/"|"$(HOME)/."|*/..|*/../*) \
			echo "DEPLOY_FUNC: refusing unsafe target: $$_df_dst" >&2; exit 1 ;; \
		esac; \
		case "$$_df_src" in ""|"/"|"$(ROOTDIR)"|"$(ROOTDIR)/") \
			echo "DEPLOY_FUNC: refusing unsafe source: $$_df_src" >&2; exit 1 ;; \
		esac; \
		$(3) mkdir -p "$$(dirname "$$_df_dst")"; \
		$(if $(filter copy,$(MODE)), \
			$(3) $(RM) "$$_df_dst" && $(3) $(CP) "$$_df_src" "$$_df_dst", \
			if $(3) test -d "$$_df_dst" && ! $(3) test -L "$$_df_dst"; then \
				echo "Skipping existing directory: $$_df_dst"; \
			else \
				$(call ATOMIC_SYMLINK_FUNC,$$_df_src,$$_df_dst,$(3)); \
			fi \
		); \
	}
endef

# $(call LINK_DIR_FUNC,src,dest): atomic symlink dest -> src for a directory link,
# but when dest is already a real directory (e.g. Claude Code ran once before this
# install and created ~/.claude/skills or ~/.claude/projects) — where plain ln would
# nest the link inside it as dest/<basename src> — its contents are merged into src
# (never overwriting) and the directory is kept aside as dest.pre-dotfiles.<ts>.<pid>.
# cp's status is ignored on purpose: macOS `cp -n` exits 1 whenever it skips an
# existing file, and nothing is lost either way since dest is moved, not deleted.
# Plain cp (not $(CP)) on purpose: cpz has no -n/-p, and `cpz dir/. dst/` copies
# dir itself into dst/ instead of merging its contents.
define LINK_DIR_FUNC
	if [ -d "$(2)" ] && [ ! -L "$(2)" ]; then \
		if [ -L "$(2)/$$(basename "$(1)")" ]; then $(RM) "$(2)/$$(basename "$(1)")"; fi; \
		mkdir -p "$(1)" || exit 1; \
		cp -Rpn "$(2)/." "$(1)/" || true; \
		_ld_ts="$$(date +%Y%m%d%H%M%S)"; \
		_ld_bak="$(2).pre-dotfiles.$${_ld_ts}.$$$$"; \
		_ld_i=0; \
		while [ -e "$$_ld_bak" ] || [ -L "$$_ld_bak" ]; do \
			_ld_i=$$((_ld_i + 1)); \
			_ld_bak="$(2).pre-dotfiles.$${_ld_ts}.$$$$.$${_ld_i}"; \
		done; \
		mv "$(2)" "$$_ld_bak" || exit 1; \
		echo "merged pre-existing $(2) into $(1) (original kept as $$_ld_bak)"; \
	fi; \
	$(call ATOMIC_SYMLINK_FUNC,$(1),$(2),)
endef

define CLEAN_FUNC
	{ \
		_cf_target="$(1)"; \
		case "$$_cf_target" in ""|"/"|"$(HOME)"|"$(HOME)/"|"$(HOME)/."|*/..|*/../*) \
			echo "CLEAN_FUNC: refusing unsafe target: $$_cf_target" >&2; exit 1 ;; \
		esac; \
		$(2) $(RM) "$$_cf_target"; \
	}
endef

define FIND_GO
	_go=''; _root=''; \
	for _c in \
	    /usr/lib/go/bin/go \
	    /usr/local/go/bin/go \
	    /opt/homebrew/bin/go \
	    /opt/homebrew/opt/go/libexec/bin/go; \
	do \
	    [ -x "$$_c" ] || continue; \
	    _r="$$(dirname "$$(dirname "$$_c")")"; \
	    GOROOT="$$_r" "$$_c" version >/dev/null 2>&1 && { _go="$$_c"; _root="$$_r"; break; }; \
	done; \
	if [ -z "$$_go" ] && _c="$$(command -v go 2>/dev/null)" && [ -x "$$_c" ]; then \
	    _r="$$(env -u GOROOT "$$_c" env GOROOT 2>/dev/null)"; \
	    [ -n "$$_r" ] && GOROOT="$$_r" "$$_c" version >/dev/null 2>&1 \
	        && { _go="$$_c"; _root="$$_r"; }; \
	fi
endef

# Run `systemctl --user` with explicit runtime dir and D-Bus user bus address so
# non-PAM / SSH / cron shells without XDG_RUNTIME_DIR or DBUS_SESSION_BUS_ADDRESS
# still reach the target user's systemd instance.
SYSTEMCTL_USER = XDG_RUNTIME_DIR="/run/user/$(USER_ID)" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$(USER_ID)/bus" systemctl --user

# Ensure the target user's systemd manager (user@<uid>.service) is active and
# accepting connections on the user scope bus before running `systemctl --user`.
# Recovers cleanly when user@<uid>.service died (e.g. OOM-killed -> Active: failed,
# leaving stale /run/user/<uid>/systemd/private sockets -> "Connection refused")
# or has not finished starting after `loginctl enable-linger`.
# Note: probes `show --property=Version` rather than `is-system-running` because
# `is-system-running` exits 1 whenever any single unit is degraded.
define ENSURE_USER_SYSTEMD
	@if [ ! -d /run/systemd/system ]; then \
		echo "systemd: PID 1 is not systemd — cannot connect to user scope bus" >&2; \
		exit 1; \
	fi; \
	if ! sudo systemctl is-active --quiet "user@$(USER_ID).service"; then \
		echo "systemd: user@$(USER_ID).service is not active — starting it..."; \
		sudo systemctl reset-failed "user@$(USER_ID).service" 2>/dev/null || true; \
		sudo systemctl start "user@$(USER_ID).service"; \
	fi; \
	_i=0; \
	until $(SYSTEMCTL_USER) show --property=Version >/dev/null 2>&1; do \
		_i=$$((_i + 1)); \
		if [ "$$_i" -ge 50 ]; then \
			echo "systemd: timed out waiting for user@$(USER_ID).service bus (/run/user/$(USER_ID)/bus)" >&2; \
			exit 1; \
		fi; \
		sleep 0.1; \
	done
endef

# ── Dotfiles map ──────────────────────────────────────────────────────────────

define DOTFILES_MAP
atuin/config.toml .config/atuin/config.toml
atuin/themes/zed_kpango.toml .config/atuin/themes/zed_kpango.toml
bin/xdg-open .local/bin/xdg-open
bin/xdg-open .local/bin/google-chrome
bin/xdg-open .local/bin/google-chrome-stable
bin/xdg-open .local/bin/open
bin/xdg-open .local/bin/x-www-browser
agent/scripts/sandbox/pa-sandbox .local/bin/pa-sandbox
agent/scripts/trail-guard.sh .local/bin/trail
chrome-flags.conf .config/chrome-flags.conf
agent/harnesses/claude/CLAUDE.md .claude/CLAUDE.md
agent/AGENTS.md .claude/AGENTS.md
agent/AGENTS-claude-supplement.md .claude/AGENTS-supplement.md
agent/SWARM.md .claude/SWARM.md
agent/SWARM_REFERENCES.md .claude/SWARM_REFERENCES.md
agent/RTK.md .claude/RTK.md
agent/harnesses/claude/keybindings.json .claude/keybindings.json
agent/harnesses/claude/settings.json .claude/settings.json
agent/harnesses/claude/settings.local.json .claude/settings.local.json
agent/harnesses/claude/statusline-command.sh .claude/statusline-command.sh
agent/harnesses/claude/model-routing.json .claude/model-routing.json
agent/harnesses/pi/AGENTS.md .pi/agent/AGENTS.md
agent/harnesses/pi/SYSTEM.md .pi/agent/SYSTEM.md
agent/SWARM.md .pi/agent/SWARM.md
agent/SWARM_REFERENCES.md .pi/agent/SWARM_REFERENCES.md
agent/RTK.md .pi/agent/RTK.md
agent/harnesses/pi/models.json .pi/agent/models.json
agent/harnesses/pi/mcp.json .pi/agent/mcp.json
agent/harnesses/pi/lsp.json .pi/agent/lsp.json
agent/harnesses/pi/dap.json .pi/agent/dap.json
agent/harnesses/pi/sol-pi.json .pi/agent/sol-pi.json
agent/harnesses/pi/keybindings.json .pi/agent/keybindings.json
agent/harnesses/pi/model-routing.json .pi/agent/model-routing.json
dockers/config.json .docker/config.json
dockers/daemon.json .docker/daemon.json
editorconfig .editorconfig
agent/harnesses/agy/AGENTS.md .agy/AGENTS.md
agent/harnesses/agy/SYSTEM.md .agy/SYSTEM.md
agent/SWARM.md .agy/SWARM.md
agent/SWARM_REFERENCES.md .agy/SWARM_REFERENCES.md
agent/RTK.md .agy/RTK.md
agent/harnesses/agy/settings.json .agy/settings.json
agent/harnesses/agy/policies/policy.toml .agy/policies/rules.toml
agent/harnesses/agy/policies/policy.toml .agy/policies/policy.toml
agent/harnesses/agy/mcp_config.json .agy/mcp_config.json
agent/harnesses/agy/model-routing.json .agy/model-routing.json
agent/harnesses/agy/AGENTS.md .gemini/AGENTS.md
agent/harnesses/agy/AGENTS.md .gemini/GEMINI.md
agent/harnesses/agy/SYSTEM.md .gemini/SYSTEM.md
agent/SWARM.md .gemini/SWARM.md
agent/SWARM_REFERENCES.md .gemini/SWARM_REFERENCES.md
agent/RTK.md .gemini/RTK.md
agent/harnesses/agy/settings.json .gemini/settings.json
agent/harnesses/agy/policies/policy.toml .gemini/policies/rules.toml
agent/harnesses/agy/policies/policy.toml .gemini/policies/policy.toml
agent/harnesses/agy/mcp_config.json .gemini/config/mcp_config.json
agent/harnesses/agy/hooks/hooks.json .gemini/config/hooks.json
agent/harnesses/agy/hooks/hooks.json .gemini/antigravity-cli/hooks.json
agent/harnesses/agy/model-routing.json .gemini/model-routing.json
agent/harnesses/agy/model-routing.json .gemini/config/model-routing.json
agent/harnesses/hermes/config.yaml .hermes/config.yaml
agent/harnesses/hermes/SOUL.md .hermes/SOUL.md
agent/harnesses/hermes/model-routing.json .hermes/model-routing.json
agent/harnesses/hermes/omh/category-maestro.json .omh/routing/category-maestro.json
ghostty.conf .config/ghostty/config
ghostty/shaders .config/ghostty/shaders
ghostty/themes .config/ghostty/themes
gitattributes .gitattributes
gitconfig .gitconfig
.gitignore .gitignore
gitui/key_bindings.ron .config/gitui/key_bindings.ron
gitui/theme.ron .config/gitui/theme.ron
gpg-agent.conf .gnupg/gpg-agent.conf
helix/config.toml .config/helix/config.toml
helix/languages.toml .config/helix/languages.toml
helix/themes .config/helix/themes
herdr/config.toml .config/herdr/config.toml
lumen.json .config/lumen/lumen.config.json
sheldon.toml .config/sheldon/plugins.toml
systemd/environment.d/xdg.conf .config/environment.d/xdg.conf
systemd/user/agent-decide.service .config/systemd/user/agent-decide.service
systemd/user/hermes-gateway.service .config/systemd/user/hermes-gateway.service
systemd/user/pi-model-catalog-update.service .config/systemd/user/pi-model-catalog-update.service
systemd/user/pi-model-catalog-update.timer .config/systemd/user/pi-model-catalog-update.timer
systemd/user/rmlint-scan.service .config/systemd/user/rmlint-scan.service
systemd/user/rmlint-scan.timer .config/systemd/user/rmlint-scan.timer
systemd/user/hyprland-session.target .config/systemd/user/hyprland-session.target
tmux.conf.d .tmux.conf.d
tmux.conf .tmux.conf
zfunc .zfunc
zshenv .zshenv
zshrc .zshrc
endef
export DOTFILES_MAP




# ── macOS ──────────────────────────────────────────────────────────────────────

MACOS_LAUNCH_AGENTS = localhost.homebrew-autoupdate.plist ulimit.plist

# The single darwinConfigurations entry (nix/flake.nix) applied by mac/install's
# nix/setup step. Same for every Mac; the account comes from the invoking user.
MAC_NIX_HOST_NAME := mac

define MAC_PREP
	sudo $(RM) \
		/etc/docker/config.json \
		/etc/docker/daemon.json \
		$(HOME)/.docker/config.json \
		$(HOME)/.docker/daemon.json \
		$(HOME)/.gnupg/gpg-agent.conf \
		$(HOME)/.tmux.conf \
		$(HOME)/Library/LaunchAgents/localhost.homebrew-autoupdate.plist \
		$(HOME)/Library/LaunchAgents/ulimit.plist
	# dotfiles/install (a prerequisite above) just symlinked (or copied) .zshrc/.zshenv/.zprofile
	# straight from the dotfiles repo. On macOS nix-darwin's home-manager
	# activation (nix/setup below) is the final owner and generates its own
	# .zshrc/.zshenv/.zprofile (nix/modules/home/programs/zsh.nix) that differs
	# byte-for-byte from the raw repo file — and unlike other home-manager
	# entries, `force = true` can't rescue this one (see that module's
	# comment: home-manager's own dotDirRel="." key shape makes force a
	# no-op here). Removing dotfiles/install's copy lets home-manager place
	# its own without a "would be clobbered" collision. Plain rm, no sudo:
	# by this point all three are dotfiles/install's own output (its DEPLOY_FUNC
	# already replaced any hand-written ~/.zprofile, e.g. one with brew shellenv).
	$(RM) $(HOME)/.zshrc $(HOME)/.zshenv $(HOME)/.zprofile
	# Also remove Nix-managed destinations so a re-run's dotfiles/install
	# prerequisite (which replaced the HM symlinks) never leaves HM facing an existing
	# target + existing .hm-bak ("would be clobbered"); nix/setup recreates them.
	$(RM) $(addprefix $(HOME)/,$(NIX_PLAIN_MIRRORS))
	$(RM) $(HOME)/.zcache/tmux-pane-info
	$(CP) $(ROOTDIR)/tmux.conf $(HOME)/.tmux.conf
	sed -i.bak '/^#.*set-environment -g PATH/s/^#//' $(HOME)/.tmux.conf
	# gpg-agent.conf is NOT copied here: nix-darwin's home-manager activation
	# (nix/setup below) owns it (darwin.nix, Nix-built pinentry wrapper path).
	# A plain-file copy here made home-manager back it up to
	# gpg-agent.conf.hm-bak on every run, and the second run aborted with
	# "Existing file '...gpg-agent.conf.hm-bak' would be clobbered".
	# Previously this rewrote the path to /opt/homebrew/bin/pinentry-mac, a
	# Homebrew path that stopped existing once Homebrew was disabled in favor
	# of nixpkgs (see nix/modules/home/dotfiles/darwin.nix) — that stale sed
	# is what broke `gpg --clearsign`/commit signing after a `mac/install`
	# re-run on an already-Nix-managed machine (found 2026-08-22).
endef

# ── Targets ───────────────────────────────────────────────────────────────────

echo:
	@echo $(ROOTDIR)

run:
	zsh -c 'source "$(ROOTDIR)/zsh/20-docker.zsh" && devrun'

## build and install tmux-pane-info to ~/.zcache/ (host OS)
## Invoked as: tmux-pane-info path|branch|kube [args]  (called from tmux status.conf)
## Detects Go across system installs (/usr/lib/go), macOS Homebrew (/opt/homebrew), and PATH.
## Falls back to zsh + zcompile when Go is unavailable.
tmux/go/install:
	@if [ -n "$(NIX_MANAGED)" ] || { [ -L "$(HOME)/.zcache/tmux-pane-info" ] && readlink "$(HOME)/.zcache/tmux-pane-info" | grep -q '^/nix/store/'; }; then \
		echo "tmux-pane-info: skipped (Nix manages ~/.zcache/tmux-pane-info)"; \
	else \
		mkdir -p $(HOME)/.zcache; \
		$(FIND_GO); \
		if [ -n "$$_go" ]; then \
		    cd $(ROOTDIR)/tmux.conf.d/tmux-pane-info \
		    && GOROOT="$$_root" GOBIN=$(HOME)/.zcache "$$_go" install -trimpath -ldflags="-s -w" -buildvcs=false . \
		    && echo "tmux-pane-info: installed $(HOME)/.zcache/tmux-pane-info"; \
		else \
		    echo "tmux-pane-info: Go not found — installing zsh fallback scripts"; \
		    $(CP) $(ROOTDIR)/tmux.conf.d/kube          $(HOME)/.zcache/tmux-kube; \
		    $(CP) $(ROOTDIR)/tmux.conf.d/status-left   $(HOME)/.zcache/tmux-status-left; \
		    $(CP) $(ROOTDIR)/tmux.conf.d/status-branch $(HOME)/.zcache/tmux-status-branch; \
		    $(CP) $(ROOTDIR)/tmux.conf.d/short-path    $(HOME)/.zcache/tmux-short-path; \
		    zsh -c 'zcompile $(HOME)/.zcache/tmux-kube; zcompile $(HOME)/.zcache/tmux-status-left; zcompile $(HOME)/.zcache/tmux-status-branch; zcompile $(HOME)/.zcache/tmux-short-path' || true; \
		fi; \
	fi

## install or update tmux-pane-info from the published module (no local clone required)
## Equivalent to: GOBIN=~/.zcache go install github.com/kpango/dotfiles/tmux.conf.d/tmux-pane-info@latest
## Use this target on a fresh host or to upgrade to the latest published version.
tmux/go/update:
	@if [ -n "$(NIX_MANAGED)" ] || { [ -L "$(HOME)/.zcache/tmux-pane-info" ] && readlink "$(HOME)/.zcache/tmux-pane-info" | grep -q '^/nix/store/'; }; then \
		echo "tmux-pane-info: skipped (Nix manages ~/.zcache/tmux-pane-info)"; \
	else \
		mkdir -p $(HOME)/.zcache; \
		$(FIND_GO); \
		if [ -n "$$_go" ]; then \
		    GOROOT="$$_root" GOBIN=$(HOME)/.zcache "$$_go" install \
		        -trimpath -ldflags="-s -w" \
		        github.com/kpango/dotfiles/tmux.conf.d/tmux-pane-info@latest \
		    && echo "tmux-pane-info: updated to latest at $(HOME)/.zcache/tmux-pane-info"; \
		else \
		    echo "tmux-pane-info: Go not found — cannot update"; \
		    exit 1; \
		fi; \
	fi

## install tmux powerline glyph scripts and Go-compiled status helpers to ~/.zcache
dotfiles/compile: tmux/go/install pinentry/install
	mkdir -p $(HOME)/.zcache
	$(CP) $(ROOTDIR)/tmux.conf.d/pl-right $(HOME)/.zcache/tmux-pl-right
	$(CP) $(ROOTDIR)/tmux.conf.d/pl-left  $(HOME)/.zcache/tmux-pl-left
	chmod +x $(HOME)/.zcache/tmux-pl-right $(HOME)/.zcache/tmux-pl-left

## symlink or copy all dotfiles to $HOME (see DEPLOY_FUNC for MODE=link|copy).
## NIX_MANAGED=1 skips destinations a home-manager module generates more
## richly than a plain symlink (programs.zsh's .zshrc/.zshenv/.zprofile, programs.git's
## .gitconfig, programs.tmux's .tmux.conf) or places as plain mirrors
## (modules/home/dotfiles/shared.nix plainMirrors) -- everywhere; darwin.nix's
## Nix-built .gnupg/gpg-agent.conf, Darwin only -- set automatically by
## nix/modules/home/dotfiles/agent-tools.nix's home.activation call, so a
## fresh non-nix bootstrap (mac/install's first run, before
## nix/setup) still gets every DOTFILES_MAP entry untouched.
dotfiles/install:
	@$(call ENSURE_DIR_0700_FUNC,"$(HOME)/.gnupg" "$(HOME)/.claude" "$(HOME)/.pi" "$(HOME)/.pi/agent" "$(HOME)/.agy" "$(HOME)/.gemini" "$(HOME)/.hermes" "$(HOME)/.omh" "$(HOME)/.docker")
	@set -e; printf '%s\n' "$$DOTFILES_MAP" | while IFS=' 	' read -r src dest _extra; do \
		case "$$src" in ""|\#*) continue ;; esac; \
		if [ -z "$$dest" ] || [ -n "$$_extra" ]; then \
			echo "dotfiles/install: invalid DOTFILES_MAP entry: $$src $$dest $$_extra" >&2; exit 1; \
		fi; \
		case "/$$dest/" in "/"|"//"|*/../*) \
			echo "dotfiles/install: refusing unsafe destination: $$dest" >&2; exit 1 ;; \
		esac; \
		case "$$dest" in /*) \
			echo "dotfiles/install: refusing absolute destination: $$dest" >&2; exit 1 ;; \
		esac; \
		case "$$dest" in \
			.config/systemd/*|.config/environment.d/*) [ "$(UNAME_S)" = Darwin ] && continue ;; \
		esac; \
		if [ -n "$(NIX_MANAGED)" ]; then \
			case "$$dest" in \
				.zshrc|.zshenv|.zprofile|.gitconfig|.tmux.conf|.config/systemd/user/hyprland-session.target) continue ;; \
				.gnupg/gpg-agent.conf) [ "$(UNAME_S)" = Darwin ] && continue ;; \
			esac; \
			case " $(NIX_PLAIN_MIRRORS) " in *" $$dest "*) continue ;; esac; \
		fi; \
		$(call DEPLOY_FUNC,$(ROOTDIR)/$$src,$(HOME)/$$dest,); \
	done
	@if [ -L "$(HOME)/.tmux.new-session" ]; then $(RM) "$(HOME)/.tmux.new-session"; fi
	@for legacy in "$(HOME)/.codex" "$(HOME)/.dsh" "$(HOME)/.prime"; do \
		[ -L "$$legacy" ] && $(RM) "$$legacy"; \
	done; true
	@if [ -d "$(HOME)/.local/bin" ]; then \
		find "$(HOME)/.local/bin" -maxdepth 1 -type l ! -exec test -e {} \; -print | while IFS= read -r _link; do \
			case "$$(readlink "$$_link")" in */dotfiles/*) $(RM) "$$_link" ;; esac; \
		done; \
	fi
	@if [ -d "$(HOME)/.config/systemd/user" ]; then \
		find "$(HOME)/.config/systemd/user" -maxdepth 2 -type l ! -exec test -e {} \; -print | while IFS= read -r _link; do \
			case "$$(readlink "$$_link")" in */dotfiles/*) $(RM) "$$_link" ;; esac; \
		done; \
	fi
ifneq ($(UNAME_S),Darwin)
	# Linux, non-NixOS only: NixOS manages /etc/docker declaratively
	# (nix/modules/nixos/virtualization/docker.nix, used by every NixOS host
	# including tr), reading this same dockers/daemon.json as its base — writing it
	# here too would fight Nix's own /etc management and get reverted on the next
	# nixos-rebuild switch anyway. macOS uses apple/container (see
	# nix/modules/darwin/containerization.nix), which doesn't read these files at
	# all — see mac/install below.
	@[ -f /etc/NIXOS ] || $(call DEPLOY_FUNC,$(ROOTDIR)/dockers/config.json,/etc/docker/config.json,sudo)
	@[ -f /etc/NIXOS ] || ( \
		_tmp="$$(umask 077 && mktemp)" || exit 1; \
		trap '$(RM) "$$_tmp"' EXIT INT TERM; \
		jq '. + {"runtimes": {"runsc": {"path": "/usr/local/bin/runsc"}, "runu": {"path": "/usr/local/bin/runu"}}}' \
			"$(ROOTDIR)/dockers/daemon.json" > "$$_tmp" \
			&& jq -e 'type == "object"' "$$_tmp" >/dev/null \
			&& sudo install -d -m 755 /etc/docker \
			&& sudo install -m 644 "$$_tmp" /etc/docker/daemon.json \
	)
endif
	@$(MAKE) dotfiles/compile ROOTDIR='$(ROOTDIR)'
	@$(MAKE) precompile/zsh ROOTDIR='$(ROOTDIR)'

## pre-generate and zcompile all zsh caches (safe to run after dotfiles/install)
precompile/zsh:
	@zsh -i -c 'source "$(ROOTDIR)/zsh/05-functions.zsh" && zprecompile' 2>/dev/null || \
		printf "Note: some zsh caches skipped (tools not installed)\n" >&2

## Deploy Claude Code config inside a Docker build layer (no sudo, copies not symlinks)
claude/docker/install:
	install -d -m 700 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(HOME)/.claude" \
		"$(HOME)/.claude/hooks" \
		"$(HOME)/.claude/agents" \
		"$(HOME)/.claude/rules" \
		"$(HOME)/.claude/plugins" \
		"$(HOME)/.claude/projects" \
		"$(HOME)/.claude/session-data" \
		"$(HOME)/.agent" \
		"$(HOME)/.agent/memory"
	HOME="$(HOME)" bash "$(ROOTDIR)/agent/scripts/agent-memory-link.sh" "$(HOME)/.claude/memory"
	install -m 600 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/claude/settings.json" "$(HOME)/.claude/settings.json"
	install -m 600 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/claude/settings.local.json" "$(HOME)/.claude/settings.local.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/claude/CLAUDE.md" "$(HOME)/.claude/CLAUDE.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/AGENTS.md" "$(HOME)/.claude/AGENTS.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/AGENTS-claude-supplement.md" "$(HOME)/.claude/AGENTS-supplement.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/RTK.md" "$(HOME)/.claude/RTK.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/SWARM.md" "$(HOME)/.claude/SWARM.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/SWARM_REFERENCES.md" "$(HOME)/.claude/SWARM_REFERENCES.md"
	install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/claude/statusline-command.sh" "$(HOME)/.claude/statusline-command.sh"
	find "$(ROOTDIR)/agent/rules" -maxdepth 1 -name "*.md" \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.claude/rules/" \;
	@( \
		dst="$(HOME)/.claude/plugins/installed_plugins.json"; \
		tmp="$$(umask 077 && mktemp "$$dst.XXXXXX")" || exit 1; \
		trap '$(RM) "$$tmp"' EXIT INT TERM; \
		if command -v envsubst >/dev/null 2>&1; then \
			HOME="$(HOME)" envsubst '$$HOME' < "$(ROOTDIR)/agent/harnesses/claude/installed_plugins.json" > "$$tmp"; \
		else \
			HOME="$(HOME)" perl -pe 's{\$$(?:\{HOME\}|HOME\b)}{$$ENV{HOME} // ""}ge' "$(ROOTDIR)/agent/harnesses/claude/installed_plugins.json" > "$$tmp"; \
		fi \
		&& chmod 644 "$$tmp" \
		&& chown "$(USER_ID):$(GROUP_ID)" "$$tmp" \
		&& mv -f "$$tmp" "$$dst" \
	)
	find "$(ROOTDIR)/agent/harnesses/claude/hooks" -maxdepth 1 -name "*.sh" \
		-exec install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.claude/hooks/" \;
	find "$(ROOTDIR)/agent/hooks/claude" -maxdepth 1 -name "*.sh" \
		-exec install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.claude/hooks/" \;
	@if [ -f "$(ROOTDIR)/.trail/hook.cjs" ]; then \
		install -d -m 700 -o "$(USER_ID)" -g "$(GROUP_ID)" "$(HOME)/.claude/helpers"; \
		install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" \
			"$(ROOTDIR)/.trail/hook.cjs" "$(HOME)/.claude/helpers/graft-hooks.cjs"; \
	fi
	install -d -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" "$(HOME)/.local/bin"
	install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/scripts/trail-guard.sh" "$(HOME)/.local/bin/trail"
	find "$(ROOTDIR)/agent/agents" -maxdepth 1 -name "*.md" \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.claude/agents/" \;
	@install -d -m 700 -o "$(USER_ID)" -g "$(GROUP_ID)" "$(HOME)/.claude/skills"
	@set -e; for skill_dir in "$(ROOTDIR)/agent/skills"/*/; do \
		[ -d "$$skill_dir" ] || continue; \
		skill_name=$$(basename "$$skill_dir"); \
		[ "$$skill_name" = "synced" ] && continue; \
		dest="$(HOME)/.claude/skills/$${skill_name}"; \
		$(RM) "$$dest"; \
		$(CP) "$${skill_dir}" "$$dest"; \
		find "$$dest" -type d -exec chmod 755 {} +; \
		find "$$dest" -type f -exec chmod 644 {} +; \
		find "$$dest" -type f -name "*.sh" -exec chmod 755 {} +; \
		chown -R "$(USER_ID):$(GROUP_ID)" "$$dest"; \
	done

## symlink ~/.claude/settings.json + settings.local.json + CLAUDE.md and share session with root
## Credentials (~/.claude/.credentials.json) are NOT managed here — SSO login handles them
## User-level symlinks (agents/hooks/skills/RTK.md, plugins, pass-repo projects/history) are set
## up first so they take effect even if the root-sharing block below is unavailable; the root home
## path itself (/root vs macOS's /var/root) is resolved once via $(ROOT_HOME) in variables.mk.
claude/install: dotfiles/install
	@$(call ENSURE_DIR_0700_FUNC,"$(HOME)/.claude")
	mkdir -p "$(HOME)/.claude/plugins" "$(HOME)/.claude/session-data"
	@# Memory is shared by pi/claude/agy in the host-only store ~/.agent/memory (0700, never in git);
	@# an existing real ~/.claude/memory is moved into it (aborts on name conflicts) and replaced by a symlink.
	@bash '$(ROOTDIR)/agent/scripts/agent-memory-link.sh' "$(HOME)/.claude/memory"
	@# envsubst (gettext) is absent on a fresh Mac before nix/setup; perl ships with macOS.
	@# Render into a same-directory temp file and mv -f only on success: a failed envsubst/perl
	@# never leaves a truncated installed_plugins.json. mktemp is 0600, so chmod 644 before the mv.
	( \
		dst="$(HOME)/.claude/plugins/installed_plugins.json"; \
		tmp="$$(umask 077 && mktemp "$$dst.XXXXXX")" || exit 1; \
		trap '$(RM) "$$tmp"' EXIT INT TERM; \
		if command -v envsubst >/dev/null 2>&1; then \
			envsubst '$$HOME' < "$(ROOTDIR)/agent/harnesses/claude/installed_plugins.json" > "$$tmp"; \
		else \
			perl -pe 's{\$$(?:\{HOME\}|HOME\b)}{$$ENV{HOME} // ""}ge' "$(ROOTDIR)/agent/harnesses/claude/installed_plugins.json" > "$$tmp"; \
		fi \
		&& chmod 644 "$$tmp" \
		&& mv -f "$$tmp" "$$dst" \
	)
	@$(call LINK_DIR_FUNC,$(ROOTDIR)/agent/agents,$(HOME)/.claude/agents)
	@if [ -L "$(HOME)/.claude/hooks" ]; then $(RM) "$(HOME)/.claude/hooks"; fi
	@mkdir -p "$(HOME)/.claude/hooks"
	@set -e; for _h in "$(ROOTDIR)/agent/harnesses/claude/hooks"/*.sh "$(ROOTDIR)/agent/hooks/claude"/*.sh; do \
		[ -f "$$_h" ] || continue; \
		$(call ATOMIC_SYMLINK_FUNC,$$_h,$(HOME)/.claude/hooks/$$(basename "$$_h"),); \
	done
	@find "$(HOME)/.claude/hooks" -maxdepth 1 -type l ! -exec test -e {} \; -delete
	@$(call LINK_DIR_FUNC,$(ROOTDIR)/agent/skills,$(HOME)/.claude/skills)
	@$(call LINK_DIR_FUNC,$(ROOTDIR)/agent/rules,$(HOME)/.claude/rules)
	@$(call ATOMIC_SYMLINK_FUNC,$(ROOTDIR)/agent/RTK.md,$(HOME)/.claude/RTK.md,)
	@if [ -f "$(ROOTDIR)/.trail/hook.cjs" ]; then \
		mkdir -p "$(HOME)/.claude/helpers"; \
		$(call ATOMIC_SYMLINK_FUNC,$(ROOTDIR)/.trail/hook.cjs,$(HOME)/.claude/helpers/graft-hooks.cjs,); \
	fi
	@pass_claude="$(HOME)/go/src/github.com/kpango/pass/claude"; \
	mkdir -p "$${pass_claude}/projects"; \
	test -f "$${pass_claude}/history.jsonl" || touch "$${pass_claude}/history.jsonl"; \
	$(call LINK_DIR_FUNC,$${pass_claude}/projects,$(HOME)/.claude/projects); \
	if [ -f "$(HOME)/.claude/history.jsonl" ] && [ ! -L "$(HOME)/.claude/history.jsonl" ]; then \
		cat "$(HOME)/.claude/history.jsonl" >> "$${pass_claude}/history.jsonl" && $(RM) "$(HOME)/.claude/history.jsonl"; \
	fi; \
	$(call ATOMIC_SYMLINK_FUNC,$${pass_claude}/history.jsonl,$(HOME)/.claude/history.jsonl,); \
	echo "linked: ~/.claude/projects -> $${pass_claude}/projects"; \
	echo "linked: ~/.claude/history.jsonl -> $${pass_claude}/history.jsonl"
	@echo "Sharing Claude session: $(ROOT_HOME)/.claude -> $(HOME)/.claude"
	@$(call SHARE_ROOT_LINK_FUNC,$(HOME)/.claude,$(ROOT_HOME)/.claude)
	@$(call ATOMIC_SYMLINK_FUNC,$(ROOTDIR)/gitconfig,$(ROOT_HOME)/.gitconfig,sudo)

## Deploy Pi Coding Agent config inside a Docker build layer (no sudo, copies not symlinks)
pi/docker/install:
	install -d -m 700 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(HOME)/.pi" \
		"$(HOME)/.pi/agent" \
		"$(HOME)/.pi/agent/agents" \
		"$(HOME)/.pi/agent/skills" \
		"$(HOME)/.pi/agent/prompts" \
		"$(HOME)/.pi/agent/extensions" \
		"$(HOME)/.pi/agent/extensions/lib" \
		"$(HOME)/.pi/agent/rules" \
		"$(HOME)/.pi/agent/themes" \
		"$(HOME)/.pi/agent/sessions" \
		"$(HOME)/.local/bin" \
		"$(HOME)/.agent" \
		"$(HOME)/.agent/memory"
	HOME="$(HOME)" bash "$(ROOTDIR)/agent/scripts/agent-memory-link.sh" "$(HOME)/.pi/agent/memory"
	install -m 600 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/pi/settings.json" "$(HOME)/.pi/agent/settings.json"
	install -m 600 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/pi/models.json" "$(HOME)/.pi/agent/models.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/pi/mcp.json" "$(HOME)/.pi/agent/mcp.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/pi/lsp.json" "$(HOME)/.pi/agent/lsp.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/pi/dap.json" "$(HOME)/.pi/agent/dap.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/pi/sol-pi.json" "$(HOME)/.pi/agent/sol-pi.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/pi/keybindings.json" "$(HOME)/.pi/agent/keybindings.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/pi/model-routing.json" "$(HOME)/.pi/agent/model-routing.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/pi/AGENTS.md" "$(HOME)/.pi/agent/AGENTS.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/pi/SYSTEM.md" "$(HOME)/.pi/agent/SYSTEM.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/SWARM.md" "$(HOME)/.pi/agent/SWARM.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/SWARM_REFERENCES.md" "$(HOME)/.pi/agent/SWARM_REFERENCES.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/RTK.md" "$(HOME)/.pi/agent/RTK.md"
	install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/scripts/sandbox/pa-sandbox" "$(HOME)/.local/bin/pa-sandbox"
	find "$(ROOTDIR)/agent/rules" -maxdepth 1 -name "*.md" \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.pi/agent/rules/" \;
	find "$(ROOTDIR)/agent/harnesses/pi/extensions" -maxdepth 1 -type f \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.pi/agent/extensions/" \;
	find "$(ROOTDIR)/agent/hooks/pi" -maxdepth 1 -type f \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.pi/agent/extensions/" \;
	find "$(ROOTDIR)/agent/harnesses/pi/extensions/lib" -maxdepth 1 -type f \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.pi/agent/extensions/lib/" \;
	find "$(ROOTDIR)/agent/hooks/pi/lib" -maxdepth 1 -type f \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.pi/agent/extensions/lib/" \;
	find "$(ROOTDIR)/agent/harnesses/pi/prompts" -maxdepth 1 -name "*.md" \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.pi/agent/prompts/" \;
	find "$(ROOTDIR)/agent/harnesses/pi/themes" -maxdepth 1 -name "*.json" \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.pi/agent/themes/" \;
	find "$(ROOTDIR)/agent/agents" -maxdepth 1 -name "*.md" \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.pi/agent/agents/" \;
	@install -d -m 700 -o "$(USER_ID)" -g "$(GROUP_ID)" "$(HOME)/.pi/agent/skills"
	@set -e; for skill_dir in "$(ROOTDIR)/agent/skills"/*/; do \
		[ -d "$$skill_dir" ] || continue; \
		skill_name=$$(basename "$$skill_dir"); \
		[ "$$skill_name" = "synced" ] && continue; \
		dest="$(HOME)/.pi/agent/skills/$${skill_name}"; \
		$(RM) "$$dest"; \
		$(CP) "$${skill_dir}" "$$dest"; \
		find "$$dest" -type d -exec chmod 755 {} +; \
		find "$$dest" -type f -exec chmod 644 {} +; \
		find "$$dest" -type f -name "*.sh" -exec chmod 755 {} +; \
		chown -R "$(USER_ID):$(GROUP_ID)" "$$dest"; \
	done

## symlink ~/.pi/agent/ config files, agents, skills, extensions, rules, prompts, and themes (settings.json as 0600 file)
pi/install: dotfiles/install
	@$(call ENSURE_DIR_0700_FUNC,"$(HOME)/.pi" "$(HOME)/.pi/agent")
	mkdir -p "$(HOME)/.pi/agent/sessions"
	@# shared host-only memory store, see claude/install
	@bash '$(ROOTDIR)/agent/scripts/agent-memory-link.sh' "$(HOME)/.pi/agent/memory"
	# settings.json is runtime state (Pi updates active model/thinking selections), so
	# deploy it as a 0600 regular file while preserving defaultProvider/defaultModel/defaultThinkingLevel.
	@cfg_dst="$(HOME)/.pi/agent/settings.json"; \
	cfg_src="$(ROOTDIR)/agent/harnesses/pi/settings.json"; \
	printf '%s\n' \
		'import errno, fcntl, json, os, secrets, stat, sys' \
		'src_path, dst_path, home_path = sys.argv[1], sys.argv[2], sys.argv[3]' \
		'parent = os.path.normpath(os.path.dirname(dst_path))' \
		'home_norm = os.path.normpath(home_path)' \
		'base_name = os.path.basename(dst_path)' \
		'rel_parent = os.path.relpath(parent, home_norm)' \
		'if rel_parent in ("", ".") or rel_parent == ".." or rel_parent.startswith(".." + os.sep):' \
		'    raise ValueError(f"refusing settings path outside HOME: {dst_path}")' \
		'dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_CLOEXEC", 0)' \
		'no_follow_dir = dir_flags | getattr(os, "O_NOFOLLOW", 0)' \
		'cur_fd = os.open(home_norm, dir_flags)' \
		'try:' \
		'    for part in rel_parent.split(os.sep):' \
		'        if not part or part in (".", ".."):' \
		'            raise ValueError(f"invalid parent component in {dst_path}")' \
		'        nxt_fd = os.open(part, no_follow_dir, dir_fd=cur_fd)' \
		'        os.close(cur_fd)' \
		'        cur_fd = nxt_fd' \
		'    parent_fd = cur_fd' \
		'    cur_fd = -1' \
		'finally:' \
		'    if cur_fd >= 0:' \
		'        os.close(cur_fd)' \
		'def reject_const(val):' \
		'    raise ValueError(f"non-standard JSON constant: {val}")' \
		'def reject_dups(pairs):' \
		'    out = {}' \
		'    for k, v in pairs:' \
		'        if k in out:' \
		'            raise ValueError(f"duplicate JSON key: {k}")' \
		'        out[k] = v' \
		'    return out' \
		'def parse_strict_obj(raw, label):' \
		'    text = raw.decode("utf-8")' \
		'    if text.startswith("\ufeff"):' \
		'        raise ValueError(f"UTF-8 BOM not allowed in {label}")' \
		'    obj = json.loads(text, parse_constant=reject_const, object_pairs_hook=reject_dups)' \
		'    if not isinstance(obj, dict):' \
		'        raise ValueError(f"JSON root must be an object in {label}")' \
		'    return obj' \
		'lock_fd = -1' \
		'tmp_name = None' \
		'tmp_fd = -1' \
		'try:' \
		'    lock_flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)' \
		'    lock_fd = os.open(".settings.install.lock", lock_flags, 0o600, dir_fd=parent_fd)' \
		'    if not stat.S_ISREG(os.fstat(lock_fd).st_mode):' \
		'        raise OSError(errno.EINVAL, "refusing non-regular lockfile", ".settings.install.lock")' \
		'    os.fchmod(lock_fd, 0o600)' \
		'    fcntl.flock(lock_fd, fcntl.LOCK_EX)' \
		'    r_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)' \
		'    sfd = os.open(src_path, r_flags)' \
		'    try:' \
		'        if not stat.S_ISREG(os.fstat(sfd).st_mode):' \
		'            raise OSError(errno.EINVAL, "refusing non-regular source settings.json", src_path)' \
		'        with os.fdopen(sfd, "rb") as sf:' \
		'            sfd = -1' \
		'            base = parse_strict_obj(sf.read(), src_path)' \
		'    finally:' \
		'        if sfd >= 0:' \
		'            os.close(sfd)' \
		'    try:' \
		'        dfd = os.open(base_name, r_flags, dir_fd=parent_fd)' \
		'    except FileNotFoundError:' \
		'        dfd = -1' \
		'    if dfd >= 0:' \
		'        try:' \
		'            dst_st = os.fstat(dfd)' \
		'            if not stat.S_ISREG(dst_st.st_mode):' \
		'                raise OSError(errno.EINVAL, "refusing non-regular settings.json", dst_path)' \
		'            if dst_st.st_nlink != 1:' \
		'                raise OSError(errno.EINVAL, "refusing hardlinked settings.json", dst_path)' \
		'            with os.fdopen(dfd, "rb") as df:' \
		'                dfd = -1' \
		'                cur = parse_strict_obj(df.read(), dst_path)' \
		'            for k in ("defaultProvider", "defaultModel", "defaultThinkingLevel"):' \
		'                v = cur.get(k)' \
		'                if isinstance(v, str) and v:' \
		'                    base[k] = v' \
		'        finally:' \
		'            if dfd >= 0:' \
		'                os.close(dfd)' \
		'    payload = (json.dumps(base, indent=2) + "\n").encode("utf-8")' \
		'    w_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)' \
		'    for _ in range(32):' \
		'        cand = f".{base_name}.tmp.{os.getpid()}.{secrets.token_hex(6)}"' \
		'        try:' \
		'            tmp_fd = os.open(cand, w_flags, 0o600, dir_fd=parent_fd)' \
		'            tmp_name = cand' \
		'            break' \
		'        except FileExistsError:' \
		'            continue' \
		'    if tmp_fd < 0 or tmp_name is None:' \
		'        raise OSError(errno.EEXIST, "could not allocate temp settings file", dst_path)' \
		'    os.fchmod(tmp_fd, 0o600)' \
		'    view = memoryview(payload)' \
		'    written = 0' \
		'    while written < len(view):' \
		'        written += os.write(tmp_fd, view[written:])' \
		'    os.fsync(tmp_fd)' \
		'    os.close(tmp_fd)' \
		'    tmp_fd = -1' \
		'    if os.replace in os.supports_dir_fd:' \
		'        os.replace(tmp_name, base_name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)' \
		'    else:' \
		'        os.replace(os.path.join(parent, tmp_name), dst_path)' \
		'    tmp_name = None' \
		'    try:' \
		'        os.fsync(parent_fd)' \
		'    except OSError as exc:' \
		'        ignored = {errno.EINVAL, errno.EBADF, errno.EPERM, errno.EOPNOTSUPP}' \
		'        if hasattr(errno, "ENOTSUP"):' \
		'            ignored.add(errno.ENOTSUP)' \
		'        if exc.errno not in ignored:' \
		'            raise' \
		'finally:' \
		'    if tmp_fd >= 0:' \
		'        os.close(tmp_fd)' \
		'    if tmp_name is not None:' \
		'        try:' \
		'            os.unlink(tmp_name, dir_fd=parent_fd)' \
		'        except OSError:' \
		'            pass' \
		'    if lock_fd >= 0:' \
		'        os.close(lock_fd)' \
		'    os.close(parent_fd)' \
	| python3 -I -B - "$$cfg_src" "$$cfg_dst" "$(HOME)"
	@$(call LINK_DIR_FUNC,$(ROOTDIR)/agent/agents,$(HOME)/.pi/agent/agents)
	@$(call LINK_DIR_FUNC,$(ROOTDIR)/agent/skills,$(HOME)/.pi/agent/skills)
	@$(call LINK_DIR_FUNC,$(ROOTDIR)/agent/rules,$(HOME)/.pi/agent/rules)
	@$(call LINK_DIR_FUNC,$(ROOTDIR)/agent/harnesses/pi/prompts,$(HOME)/.pi/agent/prompts)
	@if [ -L "$(HOME)/.pi/agent/extensions" ]; then $(RM) "$(HOME)/.pi/agent/extensions"; fi
	@mkdir -p "$(HOME)/.pi/agent/extensions/lib"
	@set -e; for _e in "$(ROOTDIR)/agent/harnesses/pi/extensions"/* "$(ROOTDIR)/agent/hooks/pi"/*; do \
		[ -f "$$_e" ] || continue; \
		$(call ATOMIC_SYMLINK_FUNC,$$_e,$(HOME)/.pi/agent/extensions/$$(basename "$$_e"),); \
	done
	@set -e; for _e in "$(ROOTDIR)/agent/harnesses/pi/extensions/lib"/* "$(ROOTDIR)/agent/hooks/pi/lib"/*; do \
		[ -f "$$_e" ] || continue; \
		$(call ATOMIC_SYMLINK_FUNC,$$_e,$(HOME)/.pi/agent/extensions/lib/$$(basename "$$_e"),); \
	done
	@find "$(HOME)/.pi/agent/extensions" -maxdepth 1 -type l ! -exec test -e {} \; -delete
	@find "$(HOME)/.pi/agent/extensions/lib" -maxdepth 1 -type l ! -exec test -e {} \; -delete
	@$(call LINK_DIR_FUNC,$(ROOTDIR)/agent/harnesses/pi/themes,$(HOME)/.pi/agent/themes)
	@echo "Sharing Pi session: $(ROOT_HOME)/.pi -> $(HOME)/.pi"
	@$(call SHARE_ROOT_LINK_FUNC,$(HOME)/.pi,$(ROOT_HOME)/.pi)

## fetch public/local model feeds and run daily Pareto optimization across tiers
pi/models/update:
	python3 "$(ROOTDIR)/agent/scripts/update-model-catalog.py" --fetch --optimize --report

## deterministically sync derived harness configs from agent/models/catalog.json
pi/models/sync:
	python3 "$(ROOTDIR)/agent/scripts/update-model-catalog.py" --sync-only --report

## enable and start daily model catalog update systemd user timer (host only; skips/refuses inside Docker)
pi/models/timer/install: dotfiles/install
	@if [ -f /.dockerenv ]; then \
		echo "pi/models/timer/install: skipped inside Docker — run 'make pi/models/timer/install' on the host" >&2; \
		exit 1; \
	fi
	$(ENSURE_USER_SYSTEMD)
	$(SYSTEMCTL_USER) daemon-reload
	$(SYSTEMCTL_USER) enable --now pi-model-catalog-update.timer

## enable the weekly rmlint scan systemd user timer (detect only; host only; skips/refuses inside Docker)
rmlint/timer/install: dotfiles/install
	@if [ -f /.dockerenv ]; then \
		echo "rmlint/timer/install: skipped inside Docker — run 'make rmlint/timer/install' on the host" >&2; \
		exit 1; \
	fi
	$(ENSURE_USER_SYSTEMD)
	$(SYSTEMCTL_USER) daemon-reload
	$(SYSTEMCTL_USER) enable --now rmlint-scan.timer

## Deploy Antigravity (AGY) config inside a Docker build layer (no sudo, copies not symlinks)
agy/docker/install:
	install -d -m 700 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(HOME)/.agy" \
		"$(HOME)/.agy/policies" \
		"$(HOME)/.agy/agents" \
		"$(HOME)/.agy/skills" \
		"$(HOME)/.agy/rules" \
		"$(HOME)/.agy/hooks" \
		"$(HOME)/.gemini" \
		"$(HOME)/.gemini/antigravity-cli" \
		"$(HOME)/.gemini/antigravity-cli/conversations" \
		"$(HOME)/.gemini/antigravity-cli/brain" \
		"$(HOME)/.gemini/antigravity-cli/annotations" \
		"$(HOME)/.gemini/antigravity-cli/cache" \
		"$(HOME)/.gemini/antigravity" \
		"$(HOME)/.gemini/antigravity/conversations" \
		"$(HOME)/.gemini/policies" \
		"$(HOME)/.gemini/config" \
		"$(HOME)/.gemini/config/projects" \
		"$(HOME)/.gemini/config/skills" \
		"$(HOME)/.gemini/config/rules" \
		"$(HOME)/.gemini/config/agents" \
		"$(HOME)/.gemini/skills" \
		"$(HOME)/.gemini/rules" \
		"$(HOME)/.gemini/agents" \
		"$(HOME)/.gemini/hooks" \
		"$(HOME)/.gemini/extensions" \
		"$(HOME)/.antigravity" \
		"$(HOME)/.config/Antigravity" \
		"$(HOME)/.config/antigravity" \
		"$(HOME)/.cache/antigravity" \
		"$(HOME)/.agent" \
		"$(HOME)/.agent/memory"
	HOME="$(HOME)" bash "$(ROOTDIR)/agent/scripts/agent-memory-link.sh" "$(HOME)/.agy/memory" "$(HOME)/.gemini/memory"
	install -m 600 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/settings.json" "$(HOME)/.agy/settings.json"
	install -m 600 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/settings.json" "$(HOME)/.gemini/settings.json"
	install -m 600 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/settings.json" "$(HOME)/.gemini/antigravity-cli/settings.json"
	install -m 600 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/mcp_config.json" "$(HOME)/.agy/mcp_config.json"
	install -m 600 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/mcp_config.json" "$(HOME)/.gemini/config/mcp_config.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/model-routing.json" "$(HOME)/.agy/model-routing.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/model-routing.json" "$(HOME)/.gemini/model-routing.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/model-routing.json" "$(HOME)/.gemini/config/model-routing.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/AGENTS.md" "$(HOME)/.agy/AGENTS.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/AGENTS.md" "$(HOME)/.gemini/AGENTS.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/AGENTS.md" "$(HOME)/.gemini/GEMINI.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/SYSTEM.md" "$(HOME)/.agy/SYSTEM.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/SYSTEM.md" "$(HOME)/.gemini/SYSTEM.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/SWARM.md" "$(HOME)/.agy/SWARM.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/SWARM.md" "$(HOME)/.gemini/SWARM.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/SWARM_REFERENCES.md" "$(HOME)/.agy/SWARM_REFERENCES.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/SWARM_REFERENCES.md" "$(HOME)/.gemini/SWARM_REFERENCES.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/RTK.md" "$(HOME)/.agy/RTK.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/RTK.md" "$(HOME)/.gemini/RTK.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/policies/policy.toml" "$(HOME)/.agy/policies/rules.toml"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/policies/policy.toml" "$(HOME)/.agy/policies/policy.toml"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/policies/policy.toml" "$(HOME)/.gemini/policies/rules.toml"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/policies/policy.toml" "$(HOME)/.gemini/policies/policy.toml"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/hooks/hooks.json" "$(HOME)/.gemini/config/hooks.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/agy/hooks/hooks.json" "$(HOME)/.gemini/antigravity-cli/hooks.json"
	find "$(ROOTDIR)/agent/rules" -maxdepth 1 -name "*.md" \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.agy/rules/" \; \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.gemini/config/rules/" \; \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.gemini/rules/" \;
	find "$(ROOTDIR)/agent/harnesses/agy/hooks" -maxdepth 1 -name "*.sh" \
		-exec install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.agy/hooks/" \; \
		-exec install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.gemini/hooks/" \;
	find "$(ROOTDIR)/agent/hooks/agy" -maxdepth 1 -name "*.sh" \
		-exec install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.agy/hooks/" \; \
		-exec install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.gemini/hooks/" \;
	find "$(ROOTDIR)/agent/agents" -maxdepth 1 -name "*.md" \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.agy/agents/" \; \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.gemini/config/agents/" \; \
		-exec install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" {} "$(HOME)/.gemini/agents/" \;
	@install -d -m 700 -o "$(USER_ID)" -g "$(GROUP_ID)" "$(HOME)/.agy/skills" "$(HOME)/.gemini/config/skills" "$(HOME)/.gemini/skills"
	@set -e; for skill_dir in "$(ROOTDIR)/agent/skills"/*/; do \
		[ -d "$$skill_dir" ] || continue; \
		skill_name=$$(basename "$$skill_dir"); \
		[ "$$skill_name" = "synced" ] && continue; \
		for target_dir in "$(HOME)/.agy/skills" "$(HOME)/.gemini/config/skills" "$(HOME)/.gemini/skills"; do \
			dest="$${target_dir}/$${skill_name}"; \
			$(RM) "$$dest"; \
			$(CP) "$${skill_dir}" "$$dest"; \
			find "$$dest" -type d -exec chmod 755 {} +; \
			find "$$dest" -type f -exec chmod 644 {} +; \
			find "$$dest" -type f -name "*.sh" -exec chmod 755 {} +; \
			chown -R "$(USER_ID):$(GROUP_ID)" "$$dest"; \
		done; \
	done

## deploy ~/.agy and ~/.gemini for Antigravity CLI: merged 0600 ~/.gemini/antigravity-cli/settings.json
## (preserving user runtime keys such as model and trustedWorkspaces across atomic CLI rewrites),
## persistent conversation/history/secret dirs, and per-entry hook symlinks via agent/harnesses/agy/install.sh.
agy/install: dotfiles/install
	@ROOTDIR='$(ROOTDIR)' HOME='$(HOME)' bash '$(ROOTDIR)/agent/harnesses/agy/install.sh'
	@# shared host-only memory store, see claude/install
	@bash '$(ROOTDIR)/agent/scripts/agent-memory-link.sh' "$(HOME)/.agy/memory" "$(HOME)/.gemini/memory"
	@echo "Sharing Antigravity sessions: $(ROOT_HOME)/{.agy,.gemini,.antigravity,.config/antigravity,.cache/antigravity} -> $(HOME)/..."
	@$(call SHARE_ROOT_LINK_FUNC,$(HOME)/.agy,$(ROOT_HOME)/.agy)
	@$(call SHARE_ROOT_LINK_FUNC,$(HOME)/.gemini,$(ROOT_HOME)/.gemini)
	@$(call SHARE_ROOT_LINK_FUNC,$(HOME)/.antigravity,$(ROOT_HOME)/.antigravity)
	@sudo mkdir -p "$(ROOT_HOME)/.config" "$(ROOT_HOME)/.cache"
	@$(call SHARE_ROOT_LINK_FUNC,$(HOME)/.config/antigravity,$(ROOT_HOME)/.config/antigravity)
	@$(call SHARE_ROOT_LINK_FUNC,$(HOME)/.cache/antigravity,$(ROOT_HOME)/.cache/antigravity)

## Deploy Hermes Agent + Oh My Hermes (OMH) config inside a Docker build layer (no sudo, copies not symlinks)
hermes/docker/install:
	install -d -m 700 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(HOME)/.hermes" \
		"$(HOME)/.hermes/profiles" \
		"$(HOME)/.hermes/skills" \
		"$(HOME)/.omh" \
		"$(HOME)/.omh/routing" \
		"$(HOME)/.local/bin"
	install -m 600 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/hermes/config.yaml" "$(HOME)/.hermes/config.yaml"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/hermes/SOUL.md" "$(HOME)/.hermes/SOUL.md"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/hermes/model-routing.json" "$(HOME)/.hermes/model-routing.json"
	install -m 644 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/harnesses/hermes/omh/category-maestro.json" "$(HOME)/.omh/routing/category-maestro.json"
	install -m 755 -o "$(USER_ID)" -g "$(GROUP_ID)" \
		"$(ROOTDIR)/agent/scripts/sandbox/pa-sandbox" "$(HOME)/.local/bin/pa-sandbox"
	@set -e; for prof in "$(ROOTDIR)/agent/harnesses/hermes/profiles"/*; do \
		[ -d "$$prof" ] || continue; \
		prof_name=$$(basename "$$prof"); \
		dest="$(HOME)/.hermes/profiles/$${prof_name}"; \
		$(RM) "$$dest"; \
		$(CP) "$$prof" "$$dest"; \
		chmod 700 "$$dest"; \
		find "$$dest" -type f -exec chmod 600 {} +; \
		chown -R "$(USER_ID):$(GROUP_ID)" "$$dest"; \
	done
	@set -e; for skill_dir in "$(ROOTDIR)/agent/skills"/*/; do \
		[ -d "$$skill_dir" ] || continue; \
		skill_name=$$(basename "$$skill_dir"); \
		[ "$$skill_name" = "synced" ] && continue; \
		dest="$(HOME)/.hermes/skills/$${skill_name}"; \
		$(RM) "$$dest"; \
		$(CP) "$${skill_dir}" "$$dest"; \
		find "$$dest" -type d -exec chmod 755 {} +; \
		find "$$dest" -type f -exec chmod 644 {} +; \
		find "$$dest" -type f -name "*.sh" -exec chmod 755 {} +; \
		chown -R "$(USER_ID):$(GROUP_ID)" "$$dest"; \
	done

## symlink ~/.hermes/ skills, per-profile dirs, and ~/.omh/routing/, and share session with root
hermes/install: dotfiles/install
	@$(call ENSURE_DIR_0700_FUNC,"$(HOME)/.hermes" "$(HOME)/.hermes/profiles" "$(HOME)/.omh" "$(HOME)/.omh/routing")
	@$(call LINK_DIR_FUNC,$(ROOTDIR)/agent/skills,$(HOME)/.hermes/skills)
	@set -e; \
	for prof in "$(ROOTDIR)/agent/harnesses/hermes/profiles"/*; do \
		[ -d "$$prof" ] || continue; \
		$(call ATOMIC_SYMLINK_FUNC,$$prof,$(HOME)/.hermes/profiles/$$(basename "$$prof"),); \
	done; \
	for entry in "$(HOME)/.hermes/profiles"/*; do \
		[ -L "$$entry" ] || continue; \
		_target="$$(readlink "$$entry" 2>/dev/null || true)"; \
		case "$$_target" in \
			"$(ROOTDIR)/agent/harnesses/hermes/profiles/"*|*/dotfiles/agent/harnesses/hermes/profiles/*) \
				_pname="$$(basename "$$entry")"; \
				if [ ! -d "$(ROOTDIR)/agent/harnesses/hermes/profiles/$$_pname" ]; then \
					$(RM) "$$entry"; \
				fi ;; \
		esac; \
	done
	@echo "Sharing Hermes session: $(ROOT_HOME)/.hermes -> $(HOME)/.hermes"
	@$(call SHARE_ROOT_LINK_FUNC,$(HOME)/.hermes,$(ROOT_HOME)/.hermes)
	@$(call SHARE_ROOT_LINK_FUNC,$(HOME)/.omh,$(ROOT_HOME)/.omh)

## enable and start hermes-gateway user systemd service (host only; skips/refuses inside Docker)
hermes/systemd/install: dotfiles/install
	@if [ -f /.dockerenv ]; then \
		echo "hermes/systemd/install: skipped inside Docker — run 'make hermes/systemd/install' on the host" >&2; \
		exit 1; \
	fi
	$(ENSURE_USER_SYSTEMD)
	$(SYSTEMCTL_USER) daemon-reload
	$(SYSTEMCTL_USER) enable --now hermes-gateway.service

## register the pre-check-gated Hermes cron jobs from agent/harnesses/hermes/cron/jobs.json (idempotent; needs the hermes CLI;
## cron fires only while hermes-gateway.service runs). Preview with: bash agent/scripts/bot/hermes-cron-install.sh --dry-run
hermes/cron/install: hermes/install
	@bash '$(ROOTDIR)/agent/scripts/bot/hermes-cron-install.sh'

## read-only: exit 1 unless every cron gate is current and every job is listed
hermes/cron/check:
	@bash '$(ROOTDIR)/agent/scripts/bot/hermes-cron-install.sh' --check

## enable and start agent-decide user systemd service (hook decision daemon; host only; refuses inside Docker)
agent-decide/systemd/install: dotfiles/install
	@if [ -f /.dockerenv ]; then \
		echo "agent-decide/systemd/install: skipped inside Docker — run 'make agent-decide/systemd/install' on the host" >&2; \
		exit 1; \
	fi
	$(ENSURE_USER_SYSTEMD)
	$(SYSTEMCTL_USER) daemon-reload
	$(SYSTEMCTL_USER) enable --now agent-decide.service

## remove all dotfile symlinks/copies from $HOME and clean generated config files
dotfiles/clean: dotfiles/perm
	@_tmp="$$(mktemp "$(ROOTDIR)/desktop/waybar/.config-hyprland.json.XXXXXX")" || exit 1; \
	trap '$(RM) "$$_tmp"' EXIT INT TERM; \
	jq . "$(ROOTDIR)/desktop/waybar/config-hyprland.json" > "$$_tmp" \
		&& chmod 644 "$$_tmp" \
		&& mv -f "$$_tmp" "$(ROOTDIR)/desktop/waybar/config-hyprland.json" \
		|| { echo "Error: failed to reformat desktop/waybar/config-hyprland.json (jq parse or mv failed) — leaving it untouched" >&2; exit 1; }
	@set -e; printf '%s\n' "$$DOTFILES_MAP" | while IFS=' 	' read -r src dest _extra; do \
		case "$$src" in ""|\#*) continue ;; esac; \
		if [ -z "$$dest" ] || [ -n "$$_extra" ]; then \
			echo "dotfiles/clean: invalid DOTFILES_MAP entry: $$src $$dest $$_extra" >&2; exit 1; \
		fi; \
		case "/$$dest/" in "/"|"//"|*/../*) \
			echo "dotfiles/clean: refusing unsafe destination: $$dest" >&2; exit 1 ;; \
		esac; \
		case "$$dest" in /*) \
			echo "dotfiles/clean: refusing absolute destination: $$dest" >&2; exit 1 ;; \
		esac; \
		$(call CLEAN_FUNC,$(HOME)/$$dest,sudo); \
	done
	@$(call CLEAN_FUNC,/etc/docker/config.json,sudo)
	@$(call CLEAN_FUNC,/etc/docker/daemon.json,sudo)
	@$(call CLEAN_FUNC,/etc/containerd/config.toml,sudo)

## fix file/dir permissions and normalise line endings across the repo
dotfiles/perm:
	find "$(ROOTDIR)" -type d \( -name '.git' -o -name '.worktrees' -o -name '.claude' \) -prune -o -type d -exec sudo chmod 755 {} +
	find "$(ROOTDIR)" -type d \( -name '.git' -o -name '.worktrees' -o -name '.claude' \) -prune -o -type f -exec sudo chmod 644 {} +
	find "$(ROOTDIR)" -type d \( -name '.git' -o -name '.worktrees' -o -name '.claude' \) -prune -o -type f -name '*.sh' -exec sudo chmod 755 {} +
	find "$(ROOTDIR)" -type d \( -name '.git' -o -name '.worktrees' -o -name '.claude' \) -prune -o -type f -name '*.py' -exec sudo chmod 755 {} +
	sudo chown -R "$(SYS_USER):$(GROUP_ID)" "$(ROOTDIR)"
	\find "$(ROOTDIR)" \
		-type d \( -name '.git' -o -name '.worktrees' -o -name '.claude' \) -prune \
		-o -type f \( \
		  -name '*.zsh' -o -name '*.sh'   -o -name '*.conf' -o \
		  -name '*.txt' -o -name '*.md'   -o -name '*.mk'   -o \
		  -name '*.py'  -o -name '*.nix'  -o -name '*.toml' -o \
		  -name '*.yaml' -o -name '*.yml' -o -name '*.json' -o \
		  -name '*.service' -o -name '*.rules' -o -name '*.desktop' -o \
		  -name 'zshrc' -o -name 'zshenv' -o -name 'zprofile' -o \
		  -name 'gitconfig' -o -name 'gitattributes' -o \
		  -name 'sshconfig' -o -name 'editorconfig' -o -name 'Makefile' \
		\) -not -name 'tmux.conf' -exec nkf -Lu -w --overwrite {} +
	@set -e; for _exe in \
		"$(ROOTDIR)/bin/xdg-open" \
		"$(ROOTDIR)/agent/scripts/sandbox/pa-sandbox" \
		"$(ROOTDIR)/agent/scripts/sandbox/gondolin-run.mjs" \
		"$(ROOTDIR)/herdr/shell" \
		"$(ROOTDIR)/tmux.conf.d/disk-info"; do \
		if [ -f "$$_exe" ]; then sudo chmod 755 "$$_exe"; fi; \
	done

## build and install the Go pinentry-tmux binary to /usr/local/bin
## Detects Go across system installs, macOS Homebrew, and PATH. Also invoked by mac/install
## so gpg-agent.conf's pinentry-program (see darwin.nix) resolves on first setup.
pinentry/install:
	@$(FIND_GO); \
	if [ -n "$$_go" ]; then \
	    tmp_dir="$$(umask 077 && mktemp -d)" || exit 1; \
	    trap '$(RM) "$$tmp_dir"' EXIT INT TERM; \
	    (cd "$(ROOTDIR)/tmux.conf.d/pinentry-tmux" \
	        && GOROOT="$$_root" GOEXPERIMENT=runtimesecret "$$_go" build -trimpath -ldflags="-s -w" -buildvcs=false -o "$$tmp_dir/pinentry-tmux" .) \
	    && sudo install -d -m 755 /usr/local/bin \
	    && sudo install -m 755 "$$tmp_dir/pinentry-tmux" /usr/local/bin/pinentry-tmux \
	    && echo "pinentry-tmux: installed /usr/local/bin/pinentry-tmux"; \
	elif [ "$(UNAME_S)" = Darwin ] && [ -z "$(PINENTRY_STRICT)" ]; then \
	    echo "pinentry-tmux: Go not found — skipped (mac/install builds it after nix/setup provides Go)"; \
	else \
	    echo "pinentry-tmux: Go not found — cannot build"; \
	    exit 1; \
	fi

## install or update pinentry-tmux from the published module (no local clone required)
pinentry/update:
	@$(FIND_GO); \
	if [ -n "$$_go" ]; then \
	    tmp_dir="$$(umask 077 && mktemp -d)" || exit 1; \
	    trap '$(RM) "$$tmp_dir"' EXIT INT TERM; \
	    GOROOT="$$_root" GOEXPERIMENT=runtimesecret "$$_go" build -trimpath -ldflags="-s -w" -buildvcs=false -o "$$tmp_dir/pinentry-tmux" github.com/kpango/dotfiles/tmux.conf.d/pinentry-tmux@latest \
	    && sudo install -d -m 755 /usr/local/bin \
	    && sudo install -m 755 "$$tmp_dir/pinentry-tmux" /usr/local/bin/pinentry-tmux \
	    && echo "pinentry-tmux: updated to latest at /usr/local/bin/pinentry-tmux"; \
	else \
	    echo "pinentry-tmux: Go not found — cannot update"; \
	    exit 1; \
	fi

## initialize .claude/graph/codegraph output dir and, if a real
## .codegraph/ exists from before this migration, move its data behind a
## symlink (CODEGRAPH_DIR only accepts a single path segment, so a multi-level
## output path needs this symlink indirection). Idempotent — safe to re-run.
## (Previously also initialized .claude/graph/graphify — removed with graphify's
## retirement.)
graph/init:
	@if [ -e "$(ROOTDIR)/.codegraph" ] && [ ! -d "$(ROOTDIR)/.codegraph" ] && [ ! -L "$(ROOTDIR)/.codegraph" ]; then \
		mv "$(ROOTDIR)/.codegraph" "$(ROOTDIR)/.codegraph.bak-$$(date +%s)"; \
		echo "warning: .codegraph was neither a directory nor a symlink — moved aside to .codegraph.bak-*"; \
	fi
	@if [ -d "$(ROOTDIR)/.codegraph" ] && [ ! -L "$(ROOTDIR)/.codegraph" ]; then \
		mkdir -p "$(ROOTDIR)/.claude/graph"; \
		mv "$(ROOTDIR)/.codegraph" "$(ROOTDIR)/.claude/graph/codegraph"; \
		echo "moved: .codegraph -> .claude/graph/codegraph"; \
	else \
		mkdir -p "$(ROOTDIR)/.claude/graph/codegraph"; \
	fi
	@if [ ! -L "$(ROOTDIR)/.codegraph" ]; then \
		$(call ATOMIC_SYMLINK_FUNC,$(ROOTDIR)/.claude/graph/codegraph,$(ROOTDIR)/.codegraph,); \
	fi

## [deprecated] use `make unifi/sync` — the full UDM Pro SSoT in dotfiles/unifi/ supersedes network/unifi/
network/unifi/install:
	@echo "network/unifi/install is deprecated; use 'make unifi/sync' (SSoT: dotfiles/unifi/)" >&2
	@exit 1

## install macOS Homebrew packages and apply dotfiles + Claude config + nix-darwin
## config in one shot (runs dotfiles/install, claude/install, then nix/setup for
## the single "mac" nix-darwin host). Same command on every Mac.
mac/install: dotfiles/install claude/install pi/install agy/install hermes/install
	$(MAC_PREP)
	# No docker/daemon.json deployment here any more — apple/container (see
	# nix/modules/darwin/containerization.nix) replaces colima/Docker entirely on macOS
	# and doesn't read Docker's config.json/daemon.json. MAC_PREP above still removes any
	# leftover files from a pre-migration install.
	for agent in $(MACOS_LAUNCH_AGENTS); do \
		$(RM) "$(HOME)/Library/LaunchAgents/$$agent"; \
		$(CP) "$(ROOTDIR)/macos/$$agent" "$(HOME)/Library/LaunchAgents/$$agent"; \
		chmod 600 "$(HOME)/Library/LaunchAgents/$$agent"; \
		plutil -lint "$(HOME)/Library/LaunchAgents/$$agent"; \
		launchctl load -w "$(HOME)/Library/LaunchAgents/$$agent" || echo "warning: launchctl load $$agent failed (continuing)"; \
	done
	@# Nix is best-effort: file placement must finish whether or not nix/setup succeeds.
	@# On failure MAC_PREP's removals (.zshrc/.zshenv/.zprofile, gpg-agent.conf), which
	@# only make sense when home-manager takes over, are undone by re-running
	@# dotfiles/install so the plain repo files are placed instead.
	@_nix_ok=1; \
	$(MAKE) nix/setup ROOTDIR='$(ROOTDIR)' NIX_HOST_NAME=$(MAC_NIX_HOST_NAME) || { \
		_nix_ok=0; \
		echo "warning: nix/setup failed — falling back to plain dotfiles placement"; \
		$(MAKE) dotfiles/install ROOTDIR='$(ROOTDIR)' NIX_MANAGED= || echo "warning: fallback dotfiles/install failed"; \
	}; \
	: "After nix/setup so a fresh Mac (no Go before Nix) still gets pinentry-tmux."; \
	: "This make process still has the pre-Nix PATH, so take PATH from a fresh zsh,"; \
	: "which loads whatever environment the system now configures (nix-darwin's"; \
	: "/etc/zshenv). Keeps the current PATH if zsh is missing or fails: an empty PATH"; \
	: "would hide make itself, and this line runs even under make -n."; \
	_path="$$(zsh -c 'printf %s "$$PATH"' 2>/dev/null || printf %s "$$PATH")"; \
	if [ "$$_nix_ok" = 1 ]; then _strict=1; else _strict=; fi; \
	PATH="$$_path" $(MAKE) pinentry/install ROOTDIR='$(ROOTDIR)' PINENTRY_STRICT=$$_strict \
		|| echo "warning: pinentry/install failed (continuing)"; \
	[ "$$_nix_ok" = 1 ] || echo "mac/install finished with Nix skipped/failed; re-run after fixing Nix."

## mac/install with every dotfiles/agent entry symlinked (MODE=link, explicit so a
## stray MODE in the environment can't turn it into a copy). Nix is best-effort.
mac/link:
	@$(MAKE) mac/install MODE=link

## mac/install with every dotfiles/agent entry copied instead of symlinked
mac/copy:
	@$(MAKE) mac/install MODE=copy

mac/clean:
	@$(call CLEAN_FUNC,$(HOME)/.docker/config.json,sudo)
	@$(call CLEAN_FUNC,/etc/docker/config.json,sudo)
	@$(call CLEAN_FUNC,/etc/docker/daemon.json,sudo)
	@$(call CLEAN_FUNC,$(HOME)/.docker/daemon.json,sudo)

# ── Backward-compat aliases ───────────────────────────────────────────────────

link:           ; @$(MAKE) dotfiles/install
copy:           ; @$(MAKE) dotfiles/install MODE=copy
clean:          ; @$(MAKE) dotfiles/clean
perm:           ; @$(MAKE) dotfiles/perm
mac_link:       ; @$(MAKE) mac/link
mac_copy:       ; @$(MAKE) mac/copy
