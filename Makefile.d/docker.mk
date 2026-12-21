.PHONY: docker/build docker/build/prod docker/load/% \
        docker/merge docker/merge/% docker/login docker/push docker/pull docker/profile \
        build prod login push pull prod_build profile

# The dev-container images are Nix-built OCI images: nix/flake.nix exposes
# packages.<system>.image-<name> (dockerTools.streamLayeredImage generator scripts) that share
# one definition with the NixOS/macOS configurations. There is no buildx builder, no binfmt/QEMU
# and no Dockerfile: each architecture is built natively, then streamed to the registries with skopeo.
#
#   make docker/build/dev                     build kpango/dev (no push when DOCKER_PUSH=false)
#   make DOCKER_PUSH=true DOCKER_ARCH_SUFFIX=arm64 docker/build/go
#                                              build + push docker.io/$(USER)/go:$(VERSION)-arm64
#   make docker/load/dev                      build and load kpango/dev into the local Docker engine

DOCKER_IMAGES ?= base go rust k8s gcloud dart nim zig docker nix ollama vald tools dev
## images with no inter-image dependency; built in parallel once base exists
DOCKER_TOOLCHAIN_IMAGES ?= go docker rust dart k8s nim gcloud zig nix ollama

DOCKER_NIX_FLAKE ?= $(ROOTDIR)/nix
DOCKER_NIX ?= nix
## extra flags for nix build (e.g. --max-jobs 2 to cap memory on heavy images); DOCKER_EXTRA_OPTS is appended too
DOCKER_NIX_OPTS ?=
## skopeo pinned through the flake's own nixpkgs lock, so CI and local runs use the same version
DOCKER_SKOPEO ?= $(DOCKER_NIX) shell --inputs-from $(DOCKER_NIX_FLAKE) nixpkgs\#skopeo --command skopeo
## directory used as XDG_DATA_HOME while skopeo runs, so its blob-info cache (containers/cache) can be persisted
DOCKER_SKOPEO_DATA_HOME ?=
## zstd level for pushed layers: 3 is the fast default; raise it (e.g. 12) to trade CPU for smaller pulls
DOCKER_COMPRESSION_LEVEL ?= 3

# Flake system of the image. DOCKER_ARCH_SUFFIX (amd64|arm64) selects it in CI; local runs follow the host.
_DOCKER_ARCH = $(or $(DOCKER_ARCH_SUFFIX),$(shell uname -m))
DOCKER_NIX_SYSTEM ?= $(if $(filter amd64 x86_64,$(_DOCKER_ARCH)),x86_64-linux,$(if $(filter arm64 aarch64,$(_DOCKER_ARCH)),aarch64-linux,$(error unsupported architecture '$(_DOCKER_ARCH)')))

define DOCKER_BUILD_PARALLEL
	@if command -v xpanes >/dev/null 2>&1; then \
		xpanes -s -c "$(MAKE) DOCKER_EXTRA_OPTS=\"$(1)\" -f $(ROOTDIR)/Makefile docker/build/{}" $(DOCKER_TOOLCHAIN_IMAGES) vald; \
	else \
		pids=""; \
		for img in $(DOCKER_TOOLCHAIN_IMAGES) vald; do \
			$(MAKE) DOCKER_EXTRA_OPTS='$(1)' -f $(ROOTDIR)/Makefile docker/build/$$img & pids="$$pids $$!"; \
		done; \
		rc=0; for p in $$pids; do wait $$p || rc=1; done; exit $$rc; \
	fi
endef

## build all images (login → base → toolchains + vald in parallel → tools)
docker/build: docker/login docker/build/base
	$(call DOCKER_BUILD_PARALLEL,$(DOCKER_EXTRA_OPTS))
	@$(MAKE) DOCKER_EXTRA_OPTS="$(DOCKER_EXTRA_OPTS)" docker/build/tools

## build every image including dev
docker/build/prod: docker/build
	@$(MAKE) DOCKER_EXTRA_OPTS="$(DOCKER_EXTRA_OPTS)" docker/build/dev

## build one Nix image (docker/build/<name>); pushes docker.io + ghcr.io tags when DOCKER_PUSH=true.
## The generator is not piped straight into skopeo on purpose: skopeo spools a docker-archive read from
## stdin into a temporary file anyway (checked: container_images_docker-tar* under /var/tmp), so a pipe
## saves nothing and a pipe per registry would spool twice. One explicit tarball is read by both pushes,
## which run concurrently. Layers are zstd; unchanged layers are skipped by digest, not re-uploaded:
## skopeo reuses the digests remembered in its blob-info cache (CI persists it, see
## DOCKER_SKOPEO_DATA_HOME) and, when that is empty, --dest-precompute-digests compresses locally and
## HEAD-checks the digest (zstd output is deterministic, so unchanged layers match).
docker/build/%:
	@$(if $(filter $*,$(DOCKER_IMAGES)),,$(error unknown image '$*'; expected one of: $(DOCKER_IMAGES)))
	@NAME="$*" \
	 ATTR="packages.$(DOCKER_NIX_SYSTEM).image-$*" \
	 FLAKE="$(DOCKER_NIX_FLAKE)" \
	 NIXCMD="$(DOCKER_NIX)" \
	 NIXFLAGS="$(DOCKER_NIX_OPTS) $(DOCKER_EXTRA_OPTS)" \
	 SKOPEO="$(DOCKER_SKOPEO)" \
	 PUSH="$(DOCKER_PUSH)" \
	 HUB_REF="docker.io/$(USER)/$*:$(DOCKER_TAG_VERSION)" \
	 GHCR_REF="ghcr.io/$(GHCR_USER)/$*:$(DOCKER_TAG_VERSION)" \
	 LEVEL="$(DOCKER_COMPRESSION_LEVEL)" \
	 DATA_HOME="$(DOCKER_SKOPEO_DATA_HOME)" \
	 bash -euo pipefail -c '\
		gen=$$($$NIXCMD build --no-link --print-out-paths --no-update-lock-file $$NIXFLAGS "$$FLAKE#$$ATTR" | head -n1); \
		echo "built $$NAME: $$gen"; \
		if [ "$$PUSH" != "true" ]; then echo "DOCKER_PUSH=$$PUSH: not pushing"; exit 0; fi; \
		if [ -n "$$DATA_HOME" ]; then mkdir -p "$$DATA_HOME"; export XDG_DATA_HOME="$$DATA_HOME"; fi; \
		tmp=$$(mktemp -d); trap '"'"'$(RM) "$$tmp"'"'"' EXIT; \
		"$$gen" > "$$tmp/image.tar"; \
		push() { $$SKOPEO --insecure-policy copy --retry-times 3 --format oci \
			--dest-compress-format zstd --dest-compress-level "$$LEVEL" --dest-precompute-digests \
			"docker-archive:$$tmp/image.tar" "docker://$$1"; }; \
		push "$$HUB_REF" & p1=$$!; \
		push "$$GHCR_REF" & p2=$$!; \
		rc=0; wait $$p1 || rc=1; wait $$p2 || rc=1; exit $$rc'

## build one Nix image and load it into the local Docker engine (no registry access)
docker/load/%:
	@$(if $(filter $*,$(DOCKER_IMAGES)),,$(error unknown image '$*'; expected one of: $(DOCKER_IMAGES)))
	@bash -euo pipefail -c 'gen=$$($(DOCKER_NIX) build --no-link --print-out-paths --no-update-lock-file $(DOCKER_NIX_OPTS) $(DOCKER_EXTRA_OPTS) "$(DOCKER_NIX_FLAKE)#packages.$(DOCKER_NIX_SYSTEM).image-$*" | head -n1); [ -n "$$gen" ]; "$$gen" | docker load'

## merge amd64 and arm64 single-arch images into a multi-arch manifest for NAME
docker/merge:
	docker buildx imagetools create -t "$(USER)/$(NAME):$(VERSION)" \
		"$(USER)/$(NAME):$(VERSION)-amd64" \
		"$(USER)/$(NAME):$(VERSION)-arm64"
	docker buildx imagetools create -t "ghcr.io/$(GHCR_USER)/$(NAME):$(VERSION)" \
		"ghcr.io/$(GHCR_USER)/$(NAME):$(VERSION)-amd64" \
		"ghcr.io/$(GHCR_USER)/$(NAME):$(VERSION)-arm64"

## merge multi-arch manifests for a single named image
docker/merge/%:
	@$(MAKE) NAME="$*" docker/merge

## install docker config.json and run docker login
docker/login:
	$(RM) $(HOME)/.docker/config.json
	$(CP) $(ROOTDIR)/dockers/config.json $(HOME)/.docker/config.json
	docker login

## build the dev image and push it to Docker Hub and GHCR (skopeo; nothing is loaded into the local engine)
docker/push:
	@$(MAKE) DOCKER_PUSH=true docker/build/dev

## pull the dev image from the registry
docker/pull:
	docker pull kpango/dev:$(VERSION)

## analyse image layers with dlayer and write analyze.txt (loads the dev image first; Nix tags it :nightly)
docker/profile: docker/load/dev
	$(RM) analyze.txt
	command -v dlayer >/dev/null 2>&1 && docker save kpango/dev:nightly | dlayer >> analyze.txt

.PHONY: hermes/container/build hermes/container/password hermes/container/start hermes/container/stop

# Hermes Desktop Webapp in a dedicated container. This is separate from the host
# gateway (hermes/install, hermes-gateway.service, hermes/cron/install) and from the
# privileged dev container: it has its own volume and shares no state with them.
# (hermes/docker/install is the build-time copy recipe; hermes/container/* is runtime.)
#
# Requires: Linux/amd64, Landlock ABI 9+, a local Docker Engine 28+ at
# /var/run/docker.sock (rootless and remote engines are unsupported) with Buildx
# installed system-wide, network access for the pinned base images, git, tar, curl,
# timeout, realpath, find, and a single-directory GOPATH (or `go`) whose src is a real
# directory readable by uid 1000. Port 19120 on 127.0.0.1 and the 2 GB / 256 pid /
# 45 s startup limits are fixed.
#
# Lifecycle: build -> password (local TTY, gateway stopped) -> start. password and
# start take the image ID that build printed in HERMES_CONTAINER_IMAGE_ID; the
# launcher accepts any loaded image ID and cannot check they match. build uses only
# the staged Git tree and a fixed list of paths (unstaged edits are ignored); the
# image tag moves on each build, only the ID is stable. The first password run seeds
# the volume from that image. start refuses to run over an existing container: to
# update, run stop, then start the new ID. The gateway restarts with Docker
# (--restart unless-stopped) until stop removes it. Rebuilding never refreshes what
# the volume already holds (profiles, skills, the Webapp block). To reset it, run
# stop, then `docker volume rm dotfiles-hermes-agent-data` and
# `docker network rm dotfiles-hermes-agent`; this destroys the password hash,
# sessions, Bots and any credentials stored in it.
#
# Then open http://127.0.0.1:19120/ (plain HTTP on loopback), sign in as hermes and
# open Bots. start checks only the login redirect and anonymous API denial; it does
# not verify a successful login, profile discovery or a provider-backed Bot Chat.
# Host CLI logins are not adopted and this launcher has no provider setup command,
# so provider credentials must be added to the volume separately.
# GOPATH/src is mounted read-only and non-recursively (nested mounts are not
# visible): Hermes tools can read but not modify it, and the container can reach the
# network, so keep credentials out of that tree.

# docker/build/% would build and push this image to the registries; refuse that.
docker/build/hermes:
	@echo 'use make hermes/container/build; docker/build/hermes would push to the registries' >&2; exit 1

## build the dedicated Hermes image from the staged Git tree; prints its image ID (see the notes above)
hermes/container/build:
	@bash "$(ROOTDIR)/agent/scripts/bot/hermes-container.sh" build

## set the Webapp password in a local terminal, gateway stopped (needs HERMES_CONTAINER_IMAGE_ID from build)
hermes/container/password:
	@bash "$(ROOTDIR)/agent/scripts/bot/hermes-container.sh" password

## start the gateway at http://127.0.0.1:19120 with GOPATH/src read-only (needs HERMES_CONTAINER_IMAGE_ID and a prior password)
hermes/container/start:
	@bash "$(ROOTDIR)/agent/scripts/bot/hermes-container.sh" start

## stop and remove the Hermes gateway, retaining its private state volume and bridge
hermes/container/stop:
	@bash "$(ROOTDIR)/agent/scripts/bot/hermes-container.sh" stop

# ── Backward-compat aliases ───────────────────────────────────────────────────

build:         ; @$(MAKE) docker/build
prod:          ; @$(MAKE) docker/build/prod
login:         ; @$(MAKE) docker/login
push:          ; @$(MAKE) docker/push
pull:          ; @$(MAKE) docker/pull
prod_build:    ; @$(MAKE) docker/build/dev
profile:       ; @$(MAKE) docker/profile
