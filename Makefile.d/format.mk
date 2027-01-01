.PHONY: format format/zsh format/dockerfile format/nix format/yaml format/go format/rust format/json format/md format/makefile format/conf format/convert-to-zsh

FORMAT_ZSH_FILES ?= $(shell find $(ROOTDIR) -type f \( -name "*.zsh" -o -name "zshrc" -o -name ".zshrc" \) -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*")
FORMAT_DOCKER_FILES ?= $(shell find $(ROOTDIR) -type f \( -name "*.Dockerfile" -o -name "Dockerfile" \) -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*")
FORMAT_NIX_FILES ?= $(shell find $(ROOTDIR) -type f -name "*.nix" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*")
FORMAT_YAML_FILES ?= $(shell find $(ROOTDIR) -type f \( -name "*.yaml" -o -name "*.yml" \) -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*")
FORMAT_GO_FILES ?= $(shell find $(ROOTDIR) -type f -name "*.go" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*")
FORMAT_RUST_FILES ?= $(shell find $(ROOTDIR) -type f -name "*.rs" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*")
FORMAT_MD_FILES ?= $(shell find $(ROOTDIR) -type f -name "*.md" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*")
FORMAT_MAKEFILE_FILES ?= $(shell find $(ROOTDIR) -type f \( -name "Makefile" -o -name "*.mk" \) -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*")
FORMAT_CONF_FILES ?= $(shell find $(ROOTDIR) -type f -name "*.conf" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*")
# Scripts excluded from bash→zsh conversion.
# Matched as *<suffix> against the full path; must stay bash: run inside Docker/container
# environments or the NixOS installer where zsh is absent.
BASH_KEEP_SCRIPTS ?= \
    nix/scripts/nix-run.sh \
    macos/install.sh

## run all formatters: zsh, nix, yaml, go, rust, json, md, makefile, conf
format: \
	format/zsh \
	format/dockerfile \
	format/nix \
	format/yaml \
	format/go \
	format/rust \
	format/json \
	format/md \
	format/makefile \
	format/conf

## format zsh/bash scripts with shfmt (falls back to beautysh)
# The two seds after shfmt undo its ` - ` / ` + ` operator spacing, which is the
# form every committed zsh file here is already in -- without them `shfmt -w`
# rewrites 9 of the 21 files on a clean tree. They are plain global
# substitutions, so they also rewrite prose inside comments and strings: a
# comment reading "dev + vald + the baz sidecar" comes back as
# "dev+vald+the baz sidecar". Keep ` + ` and ` - ` out of comment prose (use
# a comma or a word) so `make format/zsh && git diff --exit-code`, which is what
# .github/workflows/zsh.yaml runs, stays a no-op.
format/zsh:
	@if [ -n "$(FORMAT_ZSH_FILES)" ]; then \
		echo "Formatting zsh files..."; \
		if command -v shfmt >/dev/null 2>&1; then \
			shfmt -ln bash -w $(FORMAT_ZSH_FILES); \
			for _f in $(FORMAT_ZSH_FILES); do $(SED_INPLACE) 's/ - /-/g' "$$_f"; done; \
			for _f in $(FORMAT_ZSH_FILES); do $(SED_INPLACE) 's/ + /+/g' "$$_f"; done; \
		elif command -v beautysh >/dev/null 2>&1; then \
			beautysh $(FORMAT_ZSH_FILES); \
		else \
			echo "No zsh formatter found (shfmt or beautysh)" >&2; exit 1; \
		fi \
	fi

## dockerfile format (currently skipped — dockfmt breaks BuildKit --mount syntax)
format/dockerfile:
	@if [ -n "$(FORMAT_DOCKER_FILES)" ]; then \
		echo "Skipping Dockerfiles formatting since dockfmt breaks BuildKit --mount syntax"; \
	fi

## format .nix files with nixfmt
format/nix:
	@if [ -n "$(FORMAT_NIX_FILES)" ]; then \
		echo "Formatting Nix files..."; \
		if command -v nixfmt >/dev/null 2>&1; then \
			nixfmt $(FORMAT_NIX_FILES); \
		else \
			echo "No Nix formatter found (nixfmt)" >&2; exit 1; \
		fi \
	fi

## format YAML files with prettier (falls back to yamlfmt)
format/yaml:
	@if [ -n "$(FORMAT_YAML_FILES)" ]; then \
		echo "Formatting YAML files..."; \
		if command -v prettier >/dev/null 2>&1; then \
			prettier --write $(FORMAT_YAML_FILES); \
		elif command -v yamlfmt >/dev/null 2>&1; then \
			yamlfmt $(FORMAT_YAML_FILES); \
		else \
			echo "No YAML formatter found (prettier or yamlfmt)" >&2; exit 1; \
		fi \
	fi

## format Go source files with gofmt
format/go:
	@if [ -n "$(FORMAT_GO_FILES)" ]; then \
		echo "Formatting Go files..."; \
		if command -v gofmt >/dev/null 2>&1; then \
			gofmt -w $(FORMAT_GO_FILES); \
		else \
			echo "No Go formatter found (gofmt)" >&2; exit 1; \
		fi \
	fi

## format Rust source files with rustfmt
format/rust:
	@if [ -n "$(FORMAT_RUST_FILES)" ]; then \
		echo "Formatting Rust files..."; \
		if command -v rustfmt >/dev/null 2>&1; then \
			rustfmt $(FORMAT_RUST_FILES); \
		else \
			echo "No Rust formatter found (rustfmt)" >&2; exit 1; \
		fi \
	fi

## format JSON files with prettier (falls back to jq)
format/json:
	@if find $(ROOTDIR) -type f -name "*.json" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*" -print -quit | grep -q .; then \
		echo "Formatting JSON files..."; \
		if command -v prettier >/dev/null 2>&1; then \
			find $(ROOTDIR) -type f -name "*.json" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*" | xargs -r prettier --write; \
		elif command -v jq >/dev/null 2>&1; then \
			find $(ROOTDIR) -type f -name "*.json" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*" | while IFS= read -r f; do jq . "$$f" > "$$f.tmp" && mv "$$f.tmp" "$$f"; done; \
		else \
			echo "No JSON formatter found (prettier or jq)" >&2; exit 1; \
		fi \
	fi

## format Markdown files with prettier
format/md:
	@if find $(ROOTDIR) -type f -name "*.md" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*" -print -quit | grep -q .; then \
		echo "Formatting Markdown files..."; \
		if command -v prettier >/dev/null 2>&1; then \
			find $(ROOTDIR) -type f -name "*.md" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*" | xargs -r prettier --write; \
		else \
			echo "No Markdown formatter found (prettier)" >&2; exit 1; \
		fi \
	fi

# Makefiles have no standard auto-formatter; recipe lines require literal tabs.
# Strip trailing whitespace only — safe and idempotent.
## strip trailing whitespace from Makefiles (no standard auto-formatter)
format/makefile:
	@if [ -n "$(FORMAT_MAKEFILE_FILES)" ]; then \
		echo "Stripping trailing whitespace from Makefiles..."; \
		for f in $(FORMAT_MAKEFILE_FILES); do \
			$(SED_INPLACE) 's/[[:space:]]*$$//' "$$f"; \
		done; \
	fi

# One-shot migration: rewrite bash shebangs to zsh and reformat.
# Skips BASH_KEEP_SCRIPTS (Docker/container scripts where zsh is unavailable).
# Does NOT rename .sh files — callers reference them by name.
## rewrite bash shebangs to zsh and reformat (one-shot migration; skips BASH_KEEP_SCRIPTS)
format/convert-to-zsh:
	@echo "Converting bash scripts to zsh..."
	@find "$(ROOTDIR)" -not -path "*/.git/*" -not -path "$(ROOTDIR)/.claude/*" -name "*.sh" -type f | \
	while IFS= read -r f; do \
		skip=0; \
		for excl in $(BASH_KEEP_SCRIPTS); do \
			case "$$f" in *$$excl) skip=1; break ;; esac; \
		done; \
		[ "$$skip" = "1" ] && continue; \
		first=$$(head -1 "$$f" 2>/dev/null); \
		case "$$first" in \
			'#!/bin/bash'*|'#!/usr/bin/bash'*|'#!/usr/bin/env bash'*) \
				echo "  $$f"; \
				$(SED_INPLACE) \
					-e '1s|#!/bin/bash|#!/usr/bin/env zsh|' \
					-e '1s|#!/usr/bin/bash|#!/usr/bin/env zsh|' \
					-e '1s|#!/usr/bin/env bash|#!/usr/bin/env zsh|' \
					"$$f"; \
				if command -v shfmt >/dev/null 2>&1; then \
					shfmt -ln bash -w "$$f"; \
				fi ;; \
		esac; \
	done; \
	echo "  Done. Review changes before committing."

# conf files: apply shfmt -ln bash to shell-sourced confs (any #!/*sh or #!/hint/* shebang),
# strip trailing whitespace from all others (INI, custom formats, etc.).
## format shell-sourced conf files with shfmt; strip trailing whitespace from others
format/conf:
	@if [ -n "$(FORMAT_CONF_FILES)" ]; then \
		echo "Formatting conf files..."; \
		for f in $(FORMAT_CONF_FILES); do \
			first=$$(head -1 "$$f" 2>/dev/null); \
			case "$$first" in \
				'#!/bin/zsh'*|'#!/usr/bin/zsh'*|'#!/usr/bin/env zsh'*|\
				'#!/bin/bash'*|'#!/usr/bin/bash'*|'#!/usr/bin/env bash'*|'#!/hint/bash'*|\
				'#!/bin/sh'*|'#!/usr/bin/env sh'*|'#!/hint/sh'*) \
					if command -v shfmt >/dev/null 2>&1; then \
						shfmt -ln bash -w "$$f"; \
					else \
						$(SED_INPLACE) 's/[[:space:]]*$$//' "$$f"; \
					fi ;; \
				*) \
					$(SED_INPLACE) 's/[[:space:]]*$$//' "$$f" ;; \
			esac; \
		done; \
	fi
