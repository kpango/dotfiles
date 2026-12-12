---
name: k8s-patterns
description: K8s, Gateway API, CEL, Helm v4, Operators. 実装は k8s-expert に委譲。
trigger: /k8s-patterns
---

# Kubernetes Patterns

## Pre-Implementation Grill (Type-1 Axes)

Resolve Type-1 axes per `agent/rules/grill-interview.md` §2.5 (never `accept_defaults`):

| ID       | Door (§2.5 Axis)                                        | MECE Options                                                                                                      | Negative GWT                                                                             | Verifier                                                 |
| -------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **K-D1** | Traffic (`SSRF/Egress`, `Untrusted-Data/Spec-Boundary`) | `A: Gateway API (HTTPRoute/GRPCRoute + BackendTLSPolicy)` **[Recommended]** vs `B: Commercial Ingress`            | Given route, when `ingress.class: nginx`/snippets appear, reject.                        | `kubectl apply --dry-run=server` + `ingress2gateway`     |
| **K-D2** | Pod Floor (`Least-Privilege/Sandbox`)                   | `A: PSA restricted + seccomp RuntimeDefault + hostUsers: false` **[Recommended]** vs `B: PSA baseline + ADR`      | Given Pod, when `runAsNonRoot`/seccomp/`drop:[ALL]` absent or `hostNetwork: true`, fail. | `kubectl label ns --dry-run=server` (PSA `restricted`)   |
| **K-D3** | Admission (`Auth/AuthZ`)                                | `A: Native CEL Validating/MutatingAdmissionPolicy` **[Recommended]** vs `B: Kyverno CEL (verifyImages)`           | Given policy, when HTTP webhook replaces CEL, block.                                     | `kubeconform -strict` + CEL VAP                          |
| **K-D4** | Secrets/Supply (`Secrets`)                              | `A: External Secrets + @sha256: + Cosign` **[Recommended]** vs `B: SealedSecrets + @sha256:`                      | Given YAML, when mutable tag or Git `Secret` appears, fail.                              | `helm template \| kubeconform -strict` + `cosign verify` |
| **K-D5** | HA/Op (`Least-Privilege/Sandbox`)                       | `A: PDB (maxUnavailable>=1) + zone maxSkew:1 + preStop sleep + SSA` **[Recommended]** vs `B: Quorum minAvailable` | Given PDB/Op, when `maxUnavailable: 0`/`minAvailable: 100%` or blind `Update()`, reject. | `helm lint --strict` + `go test -race ./...`             |

## 2025–2026 Security & Hardening

- **Gateway API:** `ingress-nginx` EOL Mar 2026 / IngressNightmare (`CVE-2025-1974`, `CVE-2025-1097/1098/24514`, `CVE-2026-4342`); migrate via `ingress2gateway`.
- **Defense:** PSA `restricted`, CEL admission, default-deny `NetworkPolicy` (`SSRF/Egress`), patched `runc` (`CVE-2025-31133/52565/52881`) + `hostUsers: false` (User Namespaces GA 1.36).
- **Helm v4 & Ops:** Helm v4 (SSA, WASM, `kstatus`), OCI `@sha256:` + Cosign, `CVE-2025-53547`. `controller-runtime`: SSA `client.Apply` + `FieldOwner` + idempotent finalizers.
- **Safe HA:** `topologySpreadConstraints` (`maxSkew: 1`, zone) + PDB `maxUnavailable: 1` (HPA) or quorum `minAvailable`; ban `maxUnavailable: 0` / `minAvailable: 100%`.

## Hardened Pod Spec & Verify

```yaml
automountServiceAccountToken: false
hostUsers: false
terminationGracePeriodSeconds: 30
securityContext:
  {
    runAsNonRoot: true,
    runAsUser: 65534,
    seccompProfile: { type: RuntimeDefault },
  }
topologySpreadConstraints:
  - {
      maxSkew: 1,
      topologyKey: topology.kubernetes.io/zone,
      whenUnsatisfiable: DoNotSchedule,
      labelSelector: { matchLabels: { app: myapp } },
    }
containers:
  - name: myapp
    image: ghcr.io/org/myapp@sha256:<digest>
    resources:
      {
        requests: { cpu: 100m, memory: 64Mi },
        limits: { cpu: 500m, memory: 256Mi },
      }
    startupProbe:
      {
        httpGet: { path: /healthz/live, port: 8080 },
        failureThreshold: 30,
        periodSeconds: 5,
      }
    readinessProbe:
      { httpGet: { path: /healthz/ready, port: 8080 }, periodSeconds: 10 }
    livenessProbe:
      { httpGet: { path: /healthz/live, port: 8080 }, periodSeconds: 20 }
    lifecycle: { preStop: { sleep: { seconds: 15 } } }
    securityContext:
      {
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
        capabilities: { drop: [ALL] },
      }
```

```bash
helm lint ./chart --strict && helm template app ./chart -f values.prod.yaml | kubeconform -strict
kubectl apply --dry-run=server -f manifests/
```

**Anti-Patterns:** Mutable tags (`:latest`, `:v1.0.0`), EOL `ingress-nginx`, Git `Secret`, `hostNetwork: true`, missing `resources:`/`NetworkPolicy`, `kubectl edit` in prod.
