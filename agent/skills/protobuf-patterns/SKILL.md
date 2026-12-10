---
name: protobuf-patterns
description: Protobuf Editions, buf v2, gRPC, vtproto. 実装は proto-expert に委譲。
trigger: /protobuf-patterns
---

# Protobuf Patterns

## Pre-Implementation Grill (Type-1 Axes)

Resolve Type-1 axes per `agent/rules/grill-interview.md` §2.5 (never `accept_defaults`):

| ID       | Door (§2.5 Axis)                             | MECE Options                                                                                                     | Negative GWT                                                                                      | Verifier                                              |
| -------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **P-D1** | Compat (`Untrusted-Data/Spec-Boundary`)      | `A: buf breaking FILE + reserved + vN suffix` **[Recommended]** vs `B: WIRE_JSON`                                | Given `.proto` diff, when number reused/retyped or deleted sans `reserved`, fail.                 | `buf lint && buf breaking --against .git#branch=main` |
| **P-D2** | Edition/API (`Untrusted-Data/Spec-Boundary`) | `A: Edition 2024 + Go Opaque/Hybrid` **[Recommended]** vs `B: proto3 + vtprotobuf`                               | Given upgrade, when Open->Opaque breaks callers sans Hybrid/`vtproto`, block.                     | `make proto/all && go test -race ./...`               |
| **P-D3** | Deadlines/Retries (`Auth/AuthZ`)             | `A: Client deadline + AIP-155 request_id retries` **[Recommended]** vs `B: Read-only retries`                    | Given gRPC client, when mutating retry lacks `request_id` or deadline, reject.                    | Contract + `go test -race ./...`                      |
| **P-D4** | Bounds/Drain (`Least-Privilege/Sandbox`)     | `A: MaxRecvMsgSize + grpc.health.v1 + NOT_SERVING drain` **[Recommended]** vs `B: Streaming (>4MiB)`             | Given server, when size unbounded or `SIGTERM` skips `NOT_SERVING` before `GracefulStop()`, fail. | K8s `grpc:` probe + shutdown test                     |
| **P-D5** | Codegen/Pool (`Least-Privilege/Sandbox`)     | `A: Generated *.pb.go/*_vtproto.pb.go only; zero UAF after ReturnToVTPool` **[Recommended]** vs `B: Mempool off` | Given PR, when `*.pb.go` differs from `make proto/all` or pooled msg escapes async, fail.         | `make proto/all && git diff --exit-code`              |

## 2025–2026 Schema, gRPC & Security Invariants

- **Editions 2024 & Go Opaque API:** Features (`default_symbol_visibility`, `export`/`local`); Go Opaque API (default in 2024) enables lazy decoding (migrate via Hybrid API).
- **`buf` v2 Contracts:** Keep `PACKAGE_VERSION_SUFFIX` enabled (`myapp.v1`). Pick `FILE` (source+wire), `PACKAGE`, `WIRE_JSON` (wire+JSON), or `WIRE`.
- **Protovalidate v1.0+:** CEL (`buf.validate.field`); use `IGNORE_IF_ZERO_VALUE` (was `IGNORE_IF_UNPOPULATED`) & `IGNORE_ALWAYS` (was `disabled`); `ignore_empty`/`skipped` removed.
- **gRPC & CVEs:** Patch `grpc-go` (`CVE-2026-84304` 1B frame OOM, `CVE-2026-84445` xDS `:authority` crash), Python `protobuf` (`CVE-2026-0994`/`CVE-2025-4565` `Any` DoS), `protobufjs` (`CVE-2026-41242` RCE).
  - Propagate `context.WithTimeout` (`grpc-timeout`; no default); retry `UNAVAILABLE` only with AIP-155 `request_id`.
  - Serve `grpc.health.v1` (K8s `grpc:` probe); set `NOT_SERVING` on `SIGTERM` before `GracefulStop()`; bound `MaxRecvMsgSize` + keepalive (`PermitWithoutStream: false`, `MinTime`).
- **`vtprotobuf` & Vald Law:** Register codec; order codegen (protobuf -> `vtproto` -> `protovalidate`). With `vtproto.mempool = true`, never retain/mutate after `ReturnToVTPool()` (UAF). Never edit `*.pb.go`/`*_vtproto.pb.go` — run `make proto/all`.

## Schema, `buf.yaml` v2 & Verify

```proto
edition = "2024"; // or syntax = "proto3" (Vald/vtproto)
package myapp.v1;
import "buf/validate/validate.proto";
message InsertRequest {
  string id = 1 [(buf.validate.field).string = { min_len: 1, max_len: 256 }];
  repeated float vector = 2 [(buf.validate.field).repeated = { min_items: 1, max_items: 65536 }];
  string request_id = 3; // AIP-155 idempotency key
  reserved 4, 5; reserved "legacy_field";
}
```

```yaml
# buf.yaml (v2 — PACKAGE_VERSION_SUFFIX kept enabled)
version: v2
modules: [{ path: apis/proto, name: buf.build/yourorg/myapp }]
lint: { use: [STANDARD] }
breaking: { use: [FILE] }
```

```bash
buf lint && buf breaking --against '.git#branch=main' && buf format -w && buf build
make proto/all && git diff --exit-code # Vald Law
```

**Anti-Patterns:** Reusing field numbers, omitting `reserved`, disabling `PACKAGE_VERSION_SUFFIX`, unbounded `MaxRecvMsgSize`, missing deadlines, non-idempotent retries, post-`ReturnToVTPool()` UAF, hand-editing `*.pb.go`/`*_vtproto.pb.go`.
