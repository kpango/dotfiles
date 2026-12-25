---
name: deployment-patterns
description: Immutable SHA containers, distroless, canary, OTel, rollbacks.
origin: ECC
---

# Deployment Patterns

## Pre-Implementation Grill (Type-1 Axes)

Resolve Type-1 axes per `agent/rules/grill-interview.md` §2.5 before edits (never `accept_defaults`):

| ID       | Door (§2.5 Axis)                                          | MECE Options                                                                                                                                      | Negative GWT                                                                                                                       | Verifier                                               |
| -------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| **D-D1** | DB Schema (`Untrusted-Data/Spec-Boundary`)                | `A: Expand-Contract 4-phase additive migration` **[Recommended]** vs `B: Maintenance window + tested restore`                                     | Given rolling/canary deploy, when `DROP`/`RENAME`/`ALTER TYPE` ships with read switch, then block.                                 | `squawk` / `atlas lint` + staging rollback             |
| **D-D2** | Artifact Trust (`Least-Privilege/Sandbox`)                | `A: Distroless/Wolfi @sha256: + BuildKit SBOM/SLSA + Cosign` **[Recommended]** vs `B: Slim @sha256: + Cosign`                                     | Given Dockerfile/YAML, when `FROM`/`image:` lacks `@sha256:` or provenance, then fail CI/admission.                                | `hadolint` + `cosign verify` / `gh attestation verify` |
| **D-D3** | Probes & Drain (`Least-Privilege/Sandbox`, `SSRF/Egress`) | `A: Split /healthz/live vs /healthz/ready + startupProbe + preStop sleep` **[Recommended]** vs `B: Native gRPC health.v1 + preStop sleep`         | Given deploy spec, when liveness calls DB/Redis, `preStop` uses `/bin/sh` in distroless, or grace `<= preStop+drain`, then reject. | `kubeconform -strict` + 0-5xx shutdown test            |
| **D-D4** | Rollout Gate (`Least-Privilege/Sandbox`)                  | `A: Argo Rollouts / Flagger + Gateway API + OTel/Prom auto-abort` **[Recommended]** vs `B: Blue-Green atomic switch`                              | Given Tier-1 prod release, when canary lacks auto 5xx/p99 abort or uses manual `kubectl set image`, then fail.                     | `kubectl argo rollouts lint` + fault-injection test    |
| **D-D5** | Config & OTel (`Secrets`)                                 | `A: Fail-closed startup schema + OTel SemConv (oci.manifest.digest) + :13133` **[Recommended]** vs `B: Fail-closed startup sans fallback secrets` | Given missing env/secret or unattributed telemetry, when app boots w/ default secret or omits digest tag, then fail.               | Startup negative test + OTel smoke query               |

## 2025–2026 Immutable Container & Provenance

Pin every base and deployed image by `@sha256:` using **Distroless** or **Chainguard Wolfi** (zero shell/`wget`/`apk`). For CI/CD workflow YAML, SHA pinning, and OIDC attestations, see `github-actions-patterns`.

```dockerfile
# syntax=docker/dockerfile:1.7
FROM golang:1.24-alpine@sha256:<builder-digest> AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

FROM gcr.io/distroless/static-debian12:nonroot@sha256:<runtime-digest>
# Alt: cgr.dev/chainguard/static:latest@sha256:<wolfi-digest>
COPY --from=builder /out/server /server
EXPOSE 8080
USER 65532:65532
ENTRYPOINT ["/server"]
```

```bash
docker buildx build --push --sbom=true --provenance=mode=max \
  -t ghcr.io/org/app:git-<sha> --iidfile /tmp/iid .
DIGEST="ghcr.io/org/app@$(cat /tmp/iid)"
cosign sign --yes "$DIGEST"
cosign verify --certificate-oidc-issuer=https://token.actions.githubusercontent.com \
  --certificate-identity-regexp='^https://github.com/org/repo/' "$DIGEST"
```

## Health Probes, Drain & OpenTelemetry

- **Split Probes (Never Conflate `/health`):** `/healthz/live` checks process liveness ONLY (zero DB/Redis calls — prevents cascading restart storms); `/healthz/ready` checks required dependencies; `startupProbe` protects slow cold starts.
- **Shell-Less Drain:** Never use `HEALTHCHECK CMD wget` or `preStop: ["/bin/sh", ...]` in distroless. Use K8s native HTTP/`grpc:` probes + `preStop: { sleep: { seconds: 15 } }` with `terminationGracePeriodSeconds > preStop + maxInFlightDrain`.
- **OTel & Config Fail-Fast:** Emit OTel SemConv (`service.version`, `oci.manifest.digest`, `k8s.pod.name`, `container.image.name`) to slice canary vs baseline by digest; probe OTel Collector via `healthcheckextension` (`:13133`). Validate env/secrets fail-closed at boot (no default secrets).

```yaml
terminationGracePeriodSeconds: 45
containers:
  - name: app
    image: ghcr.io/org/app@sha256:<digest>
    startupProbe:
      {
        httpGet: { path: /healthz/live, port: 8080 },
        periodSeconds: 5,
        failureThreshold: 30,
      }
    livenessProbe:
      {
        httpGet: { path: /healthz/live, port: 8080 },
        periodSeconds: 20,
        failureThreshold: 3,
      }
    readinessProbe:
      {
        httpGet: { path: /healthz/ready, port: 8080 },
        periodSeconds: 10,
        failureThreshold: 2,
      }
    lifecycle: { preStop: { sleep: { seconds: 15 } } }
```

## Progressive Delivery & Expand-Contract DB Migrations

- **Canary (Tier-1):** **Argo Rollouts** / **Flagger** + **Gateway API** `HTTPRoute` weights (`5% -> 25% -> 50% -> 100%`) gated by Prometheus/OTel `AnalysisTemplate` (5xx, p99) that auto-aborts to the prior `@sha256:` digest.
- **Blue-Green / Rolling:** Blue-Green for instant atomic cutover (2x infra); Rolling for backward-compatible stateless deploys.
- **Expand-Contract (4 Deploys):** **1. Expand** (additive nullable column) -> **2. Migrate/Backfill** (dual-write) -> **3. Cutover** (read new) -> **4. Contract** (drop old _after rollback window closes_) so rollback stays Type-2 safe.

## Anti-Patterns

- Pointing both `livenessProbe` and `readinessProbe` at `/health`, or calling DBs in liveness
- Mutable image tags (`:latest`, `:alpine`), root containers, or `wget`/`sh` probes in distroless
- Manual `kubectl set image` in prod, canary without auto-abort, or destructive DB drops in app deploys
- Duplicating CI/CD workflow YAML here instead of referencing `github-actions-patterns`
