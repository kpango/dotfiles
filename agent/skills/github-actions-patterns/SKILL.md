---
name: github-actions-patterns
description: GitHub Actions・SHA pin・zizmor・OIDC・CI規約。設計は github-actions-expert に委譲。
trigger: /github-actions-patterns
---

# GitHub Actions Patterns

## Pre-Implementation Grill (Type-1 Axes)

Resolve Type-1 axes per `agent/rules/grill-interview.md` §2.5 (never `accept_defaults`):

| ID       | Door (§2.5 Axis)                               | MECE Options                                                                                                                             | Negative GWT                                                                                                | Verifier                                                                     |
| -------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **G-D1** | Triggers (`Untrusted-Data/Spec-Boundary`)      | `A: pull_request only (RO, no secrets)` **[Recommended]** vs `B: Unprivileged build + sanitized artifact`                                | Given YAML, when `pull_request_target`/`workflow_run` checks out fork or runs untrusted code, fail.         | `zizmor --persona=pedantic .github/workflows`                                |
| **G-D2** | SHA Pin (`Least-Privilege/Sandbox`)            | `A: 100% 40-char SHA via pinact + pinned tools` **[Recommended]** vs `B: Verified-org SHA + Dependabot`                                  | Given workflow, when external action uses `@vX`/`@main`/`@stable` or latest tool, fail.                     | `zizmor` (`unpinned-uses`) + `pinact run --check`                            |
| **G-D3** | Perms/Creds (`Auth/AuthZ`, `Secrets`)          | `A: permissions: {} + minimal job perms + persist-credentials: false` **[Recommended]** vs `B: Isolated push job`                        | Given workflow, when `permissions:` omitted/write-all or checkout omits `persist-credentials: false`, fail. | `zizmor` (`excessive-permissions`, `artipacked`) + `actionlint`              |
| **G-D4** | OIDC/Env (`Auth/AuthZ`, `Secrets`)             | `A: OIDC immutable owner@id/repo@id + environment + protected branch` **[Recommended]** vs `B: Scoped short-lived broker`                | Given deploy, when static cloud keys exist or OIDC lacks immutable IDs/`environment`, block.                | OIDC trust lint + Environment ruleset                                        |
| **G-D5** | Inject/Attest (`Untrusted-Data/Spec-Boundary`) | `A: Untrusted inputs via env: + isolated release cache + actions/attest + Immutable Releases` **[Recommended]** vs `B: Reusable SLSA L3` | Given release, when `${{ github.event.* }}` in `run:`, PR cache restored, or no attestation, fail.          | `zizmor` (`template-injection`, `cache-poisoning`) + `gh attestation verify` |

## 2025–2026 Supply-Chain Hardening

- **SHA Pinning:** `tj-actions/changed-files` (`CVE-2025-30066`) & `reviewdog` proved `@vX` tags exfiltrate secrets. Pin all external actions to `@<40-char-sha> # vX.Y.Z` via `pinact` + Org SHA policy; pin tool versions.
- **Static Gates:** Run `zizmor` + `actionlint` + `pinact run --check` (`unpinned-uses`, `template-injection`, `dangerous-triggers`, `artipacked`, `excessive-permissions`, `cache-poisoning`/Cacheract).
- **OIDC (July 2026) & Attest:** `permissions: {}`; bind OIDC to **Immutable Subject Claims** (`repo:owner@<id>/repo@<id>:environment:production`) + `job_workflow_ref` + protected branches/reviewers (GhostAction/Shai-Hulud & Deployment Protection bypass). Use `actions/attest` / `actions/attest-build-provenance` + **Immutable Releases**.
- **Make Targets:** Use `make format`/`make lint`/`make test` — never raw `go build`/`cargo build`/`kubectl apply`.

## Hardened CI & Immutable Release

```yaml
name: CI
on: { push: { branches: [main] }, pull_request: { branches: [main] } }
concurrency: { group: "${{ github.workflow }}-${{ github.ref }}", cancel-in-progress: true }
permissions: {} # deny-all default

jobs:
  verify:
    runs-on: ${{ matrix.os }}
    permissions: { contents: read }
    strategy: { fail-fast: false, matrix: { os: [ubuntu-latest, macos-latest], go: ["1.24", "1.25"] } }
    steps:
      - uses: actions/checkout@<40-char-sha> # v4.2.2
        with: { persist-credentials: false }
      - uses: bufbuild/buf-setup-action@<40-char-sha> # v1.47.2
        with: { version: 1.50.0 }
      - uses: actions/setup-go@<40-char-sha> # v5.4.0
        with: { go-version: ${{ matrix.go }}, cache: true, cache-dependency-path: go.sum }
      - uses: dtolnay/rust-toolchain@<40-char-sha> # stable
      - uses: actions/cache@<40-char-sha> # v4.2.3
        with: { path: "~/.cargo/registry\ntarget/", key: "${{ runner.os }}-cargo-${{ hashFiles('Cargo.lock') }}" }
      - run: buf lint && buf breaking --against '.git#branch=main' && make format && git diff --exit-code && make lint && make test

  release:
    needs: verify
    if: github.ref == 'refs/heads/main' && github.event_name == 'push'
    runs-on: ubuntu-latest
    environment: production
    permissions: { contents: read, packages: write, id-token: write, attestations: write }
    steps:
      - uses: actions/checkout@<40-char-sha> # v4.2.2
        with: { persist-credentials: false }
      - uses: docker/setup-buildx-action@<40-char-sha> # v3.10.0
      - uses: docker/login-action@<40-char-sha> # v3.4.0
        with: { registry: ghcr.io, username: "${{ github.actor }}", password: "${{ secrets.GITHUB_TOKEN }}" }
      - id: meta
        uses: docker/metadata-action@<40-char-sha> # v5.7.0
        with: { images: "ghcr.io/${{ github.repository }}", tags: "type=sha,prefix=git-\ntype=semver,pattern={{version}}" }
      - id: push
        uses: docker/build-push-action@<40-char-sha> # v6.15.0
        with: { push: true, tags: "${{ steps.meta.outputs.tags }}", sbom: true, provenance: mode=max }
      - uses: actions/attest-build-provenance@<40-char-sha> # v2.2.3
        with: { subject-name: "ghcr.io/${{ github.repository }}", subject-digest: "${{ steps.push.outputs.digest }}", push-to-registry: true }
```

```bash
zizmor --persona=pedantic .github/workflows && actionlint && pinact run --check
gh attestation verify oci://ghcr.io/<owner>/<repo>@sha256:<digest> --owner <owner>
```

**Anti-Patterns:** Mutable tags (`@v4`/`@main`/`@stable`), unpinned latest tools, `:latest` push, fork checkouts in `pull_request_target`/`workflow_run`, `${{ github.event.* }}` in `run:` (use `env:`), missing `permissions: {}`/`persist-credentials: false`/`concurrency`, PR cache in release jobs, `continue-on-error: true` on security checks, static cloud secrets.
