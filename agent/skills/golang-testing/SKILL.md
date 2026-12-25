---
name: golang-testing
description: Go testing (table, synctest, fuzz). 実装は go-expert agent に委譲。
origin: ECC
---

# Go Testing Patterns

Full code examples live in `reference.md` (same directory); this file holds Go 1.24–1.26 APIs, decision rules, and overrides for legacy `reference.md` snippets.

## When to Activate

- Writing Go unit, concurrency, HTTP, fuzz, or benchmark tests (TDD workflow: **RED** → **GREEN** → **REFACTOR**; walkthrough in `reference.md#tdd-step-by-step-example`)

## Go 1.24–1.26 Testing APIs

- **`testing/synctest` (GA Go 1.25)** — deterministic concurrent/time testing in an isolated bubble with a fake clock (2000-01-01 UTC):
  ```go
  synctest.Test(t, func(t *testing.T) {
      // durably blocked bubble goroutines advance fake time instantly
      synctest.Wait()
  })
  ```
  _Gotchas_: OS/network I/O (`net.Listen`) and external channels are NOT durably blocking (use `net.Pipe()`). No `t.Parallel()` inside a bubble; all bubble goroutines must exit before return.
- **`for b.Loop()` (Go 1.24; inlining fixed Go 1.26)** — replaces `b.ResetTimer()` + `for i := 0; i < b.N; i++`; excludes setup/cleanup from timing, runs setup once, prevents DCE.
- **`t.Context()` / `b.Context()` (Go 1.24)** — canceled when test ends and _before_ `t.Cleanup` runs, preventing cleanup deadlocks/leaks.
- **`t.Chdir(dir)` (Go 1.24)** — auto-restores cwd (incompatible with `t.Parallel()`).
- **`t.Attr(k, v)` & `t.Output()` (Go 1.25)** — structured `-json` metadata and test-bound `io.Writer` (`slog.NewTextHandler(t.Output(), nil)`). `testing.AllocsPerRun` panics with parallel tests.
- **`t.ArtifactDir()` + `go test -artifacts` (Go 1.26)** — deterministic directory for diffs, traces, and profiles.

## Pattern Catalog

- **Table-Driven** (`reference.md#table-driven-tests`) — `[]struct{...}` cases via `t.Run`, covering `wantErr`.
- **Subtests** (`reference.md#subtests-and-sub-benchmarks`) — group shared setup with `t.Run`; `t.Parallel()` for independent cases.
- **Helpers** (`reference.md#test-helpers`) — `t.Helper()`, `t.TempDir()`, `t.Context()`, `t.Chdir()`, `t.Cleanup()`.
- **Golden Files** (`reference.md#golden-files`) — compare against `testdata/` with `-update`.
- **Interface Mocks** (`reference.md#mocking-with-interfaces`) — small consumer interface + `Func`-field struct.
- **Benchmarks** (`reference.md#benchmarks`) — `BenchmarkX(b *testing.B)` with `for b.Loop()` and `b.Run` sweeps.
- **Fuzzing** (`reference.md#fuzzing-go-118`) — `FuzzX(f *testing.F)` with `f.Add` seeds and `f.Fuzz` invariants.
- **HTTP Handlers** (`reference.md#http-handler-testing`) — table-driven `httptest.NewRequest` / `NewRecorder`.

## Legacy `reference.md` Overrides

- Drop pre-1.22 `tt := tt` loop capture (`reference.md#subtests-and-sub-benchmarks`).
- Check `io.ReadAll` errors (`body, err := io.ReadAll(resp.Body)` + `t.Fatal(err)`), never `body, _ :=` (`reference.md#http-handler-testing`).
- Prefer `for b.Loop()` over `b.ResetTimer()` + `b.N` (`reference.md#benchmarks`).
- Pin CI to supported Go `1.25`/`1.26`, never EOL `1.22` (`reference.md#integration-with-cicd`).

## Commands & Coverage Targets

```bash
go test -race -coverprofile=coverage.out ./...
go tool cover -func=coverage.out
go test -run "TestUser/Create" -count=10 ./...   # flaky check
go test -bench=. -benchmem ./...
go test -fuzz=FuzzParse -fuzztime=30s ./...
go test -artifacts ./...
```

| Code Type      | Target                                                          |
| -------------- | --------------------------------------------------------------- |
| Critical logic | 100%                                                            |
| Public APIs    | 90%+                                                            |
| General code   | 80%+                                                            |
| Generated code | Exclude (`reference.md#excluding-generated-code-from-coverage`) |

## Best Practices

**DO:** TDD first; table-driven cases; test public API; `t.Helper()`/`t.Context()`/`t.Cleanup()`; `synctest.Test` for time/concurrency; test error paths.
**DON'T:** test private internals directly; `time.Sleep()` in tests; ignore flaky tests or `io.ReadAll` errors; over-mock over cheap integration tests.

## CI/CD

GitHub Actions template (`setup-go` 1.25/1.26 → `go test -race -coverprofile` → threshold check): `reference.md#integration-with-cicd`.
