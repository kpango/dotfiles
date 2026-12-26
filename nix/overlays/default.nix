# overlays/default.nix — returns a list of overlays for use in mkPkgs
#
# This file only holds overrides nixpkgs cannot express itself. Each one below
# says why it exists and when to delete it.
#
#   golangci-lint — `override { buildGo127Module = prev.buildGoModule.override { go = final.go; }; }`
#     swaps the builder nixpkgs' package.nix pins for one that resolves to
#     `final.go` (the same derivation `modules/home/packages/shared.nix`
#     installs). Without the explicit `.override { go = final.go; }`, a `go`
#     bump would not force a golangci-lint rebuild (nix/CONTEXT.md Invariant-3;
#     verify with `nix eval …pkgs.golangci-lint.go.version == pkgs.go.version`).
#     The `buildGoNNNModule` parameter name tracks nixpkgs' package.nix and has
#     changed before (`buildGo126Module` -> `buildGo127Module`): a `nix build`
#     failure "called with unexpected argument 'buildGoNNNModule' … Did you
#     mean buildGoMMMModule?" after a nixpkgs bump means this literal needs
#     updating again.
#
#     The version/src/vendorHash override that used to sit on top of this was
#     removed on 2026-12-11: nixpkgs' package.nix moved to 2.15.0 (cached on
#     cache.nixos.org) while the override pinned 2.13.2, which is not cached and
#     was rebuilt from source on every host. To track a golangci-lint tag that
#     nixpkgs does not have yet, add `.overrideAttrs` back (version, src,
#     vendorHash, and re-specify `ldflags`/`meta.changelog`, which embed
#     `finalAttrs.version`).
#
#     Trade-off accepted: this is a go x golangci-lint combination nixpkgs has
#     not itself validated. If a future `go` bump breaks it, fix it here.
#
#   prmt — checkPhase runs 2 tests (modules::path::tests::relative_path_inside_home_renders_tilde
#     and ..._with_shared_prefix_is_not_tilde) that create real directories under
#     $HOME, which is always "Read-only file system" inside the Nix build sandbox.
#     On aarch64-darwin this output is not in the binary cache, so it builds locally
#     and those tests fail; the check is disabled there. On Linux nixpkgs' own
#     build is cached (tests pass on Hydra), so the override is scoped out to keep
#     the cache hit.
#
#   hadolint — upstream prebuilt binary while spdx 1.1.0.1 / language-docker 16.0.0 are the
#     Haskell set's versions (their build fails to configure). Self-disabling via the version
#     guard; see the comment on the block below.
#
# History: the lumen, graphify-related python, go_1_27 / libcap and
# opencode overrides that used to live here were removed once the pinned nixpkgs
# fixed or caught up with each of them (nix/CONTEXT.md §3 lists the guard-and-delete
# convention for new temporary workarounds).
[
  (
    final: prev:
    {
      neovim = prev.neovim.override {
        withPython3 = true;
        withRuby = true;
        vimAlias = true;
      };
      golangci-lint = prev.golangci-lint.override {
        buildGo127Module = prev.buildGoModule.override { inherit (final) go; };
      };
      # sqlx-postgres 0.7.4 relied on never-type fallback to () for discarded
      # recv_expect results. Make that type explicit; remove once nixpkgs fixes it.
      lsp-ai =
        if
          prev.lsp-ai.version == "0.7.1"
          && (prev.lsp-ai.cargoHash or null) == "sha256-KR6BmYj3q9w0yGHFq9+l1x989XjiG3mkaZiyDGCYWPA="
        then
          prev.lsp-ai.overrideAttrs (old: {
            # cargoSetupPostUnpackHook makes this copy writable; the pinned
            # vendor format has no per-file checksums and keeps the lock checksum.
            postPatch =
              (old.postPatch or "")
              + "\n"
              + ''
                sqlxPostgres="$cargoDepsCopy/source-registry-0/sqlx-postgres-0.7.4"
                substituteInPlace "$sqlxPostgres/src/connection/executor.rs" \
                  --replace-fail '.recv_expect(MessageFormat::ParseComplete)' '.recv_expect::<()>(MessageFormat::ParseComplete)'
                substituteInPlace "$sqlxPostgres/src/copy.rs" \
                  --replace-fail '.recv_expect(MessageFormat::ReadyForQuery)' '.recv_expect::<()>(MessageFormat::ReadyForQuery)' \
                  --replace-fail '.recv_expect(MessageFormat::CommandComplete).await?' '.recv_expect::<()>(MessageFormat::CommandComplete).await?'
              '';
          })
        else
          prev.lsp-ai;
      # @trailhq/trail-code is npm-only (no nixpkgs package). The container images cannot
      # run home.activation.installTrail, so dev's ~/.local/bin/trail guard would find no
      # real binary; npm install at build time fixes that, with the recursive hash pinning
      # the resolved dependency tree (bump the version together with
      # modules/home/packages/shared.nix and refresh outputHash from the fakeHash mismatch).
      # --ignore-scripts skips only the postinstall nudge/telemetry; the CLI needs no
      # generated files. SSL_CERT_FILE/NODE_EXTRA_CA_CERTS cover hosts behind a TLS proxy.
      trail-code = prev.stdenvNoCC.mkDerivation {
        pname = "trail-code";
        version = "0.30.5";
        nativeBuildInputs = [
          final.nodejs
          final.cacert
        ];
        dontUnpack = true;
        buildPhase = ''
          export HOME="$TMPDIR/home"
          export npm_config_cache="$TMPDIR/npm-cache"
          export SSL_CERT_FILE="${final.cacert}/etc/ssl/certs/ca-bundle.crt"
          export NODE_EXTRA_CA_CERTS="$SSL_CERT_FILE"
          mkdir -p "$HOME" "$out"
          npm install --global --prefix "$out" --ignore-scripts --no-audit --no-fund \
            @trailhq/trail-code@0.30.5
          chmod -R u+w "$out"
        '';
        installPhase = "true";
        outputHashMode = "recursive";
        outputHashAlgo = "sha256";
        outputHash = "sha256-DswVnu128Y/jUI1RxiQ5G994BlbHxmJepVHnnVvm9SY=";
        meta = {
          description = "Trail-Code context graph CLI (npm package)";
          mainProgram = "trail";
        };
      };
    }
    # Kept on purpose (2026-12-11 review): the locked nixpkgs does have hadolint in cache.nixos.org,
    # but this guard only sees dependency versions, not whether Hydra has built the output. The
    # 2026-12-09 proart install showed that `nix eval` passes while the real build fails on spdx,
    # so the prebuilt binary stays until spdx/language-docker move (the guard then switches itself off).
    # hadolint is a Haskell package whose deps (spdx, language-docker) fail to
    # configure against the GHC/Cabal set at the pinned nixos-unstable ("missing or
    # private dependencies": Cabal-syntax / time bounds), and Hydra has no darwin
    # output to substitute, so every darwin host build died on it (found 2026-12-03;
    # jailbreaking spdx only moves the failure to language-docker). Use upstream's
    # prebuilt static release binary on darwin instead — same version as nixpkgs'
    # (2.15.1). Self-disabling: guarded on the exact
    # broken dependency versions, so once a flake.lock bump moves spdx or
    # language-docker (the usual fix) it falls back to nixpkgs' hadolint on its own.
    # Hand-delete the block when convenient; if the build breaks again with new
    # versions, update the two versions in `broken` (see nix/CONTEXT.md).
    # Linux hit the same failure (spdx "missing or private dependencies" while building the
    # proart NixOS install, 2026-12-09), so x86_64-linux uses the upstream static binary too.
    // prev.lib.optionalAttrs (prev.stdenv.hostPlatform.isDarwin || prev.stdenv.hostPlatform.isLinux) {
      hadolint =
        let
          broken =
            prev.haskellPackages.spdx.version == "1.1.0.1"
            && prev.haskellPackages.language-docker.version == "16.0.0";
          asset =
            if prev.stdenv.hostPlatform.isLinux then
              if prev.stdenv.hostPlatform.isAarch64 then
                {
                  # added with the aarch64-linux container images (nix/images); hash of the upstream
                  # v2.15.1 asset, fetched with nix store prefetch-file
                  os = "linux";
                  name = "arm64";
                  hash = "sha256-9hmO+AkPQE27dxq/7ghuuMSKwXfzDaf9NRCso1s0S10=";
                }
              else
                {
                  os = "linux";
                  name = "x86_64";
                  hash = "sha256-xxh9uU7u7KlWUZpq8XGtwxRTlBoed3lh9uaA9pfIxQc=";
                }
            else if prev.stdenv.hostPlatform.isAarch64 then
              {
                os = "macos";
                name = "arm64";
                hash = "sha256-XAnzIT+OQEBqvgSCM9mF7r7zNtSmogAhvkf622z0gKI=";
              }
            else
              {
                os = "macos";
                name = "x86_64";
                hash = "sha256-/+m7GLI9XtHq5QI3rs27Uj0BbpbaC9TnqkMgQKz8P94=";
              };
        in
        if !broken then
          prev.hadolint
        else
          prev.stdenvNoCC.mkDerivation {
            pname = "hadolint";
            version = "2.15.1";
            src = prev.fetchurl {
              url = "https://github.com/hadolint/hadolint/releases/download/v2.15.1/hadolint-${asset.os}-${asset.name}";
              inherit (asset) hash;
            };
            dontUnpack = true;
            installPhase = "install -Dm755 $src $out/bin/hadolint";
            meta = {
              description = "Dockerfile linter (upstream prebuilt binary)";
              mainProgram = "hadolint";
              platforms = [
                "aarch64-darwin"
                "aarch64-linux"
                "x86_64-darwin"
                "x86_64-linux"
              ];
            };
          };
    }
    // prev.lib.optionalAttrs prev.stdenv.hostPlatform.isDarwin {
      prmt = prev.prmt.overrideAttrs (_old: {
        doCheck = false;
      });
    }
  )
]
