---
name: golang-patterns
description: Go 1.24-26 idioms, os.Root, lint v2. 実装は go-expert agent に委譲。
origin: ECC
---

# Go Development Patterns

Detailed code examples live in [reference.md](reference.md) — this file holds rules, Go 1.24–1.26 deltas, and quick-reference criteria; [reference.md](reference.md) holds extended walkthroughs.

## When to Activate

- Writing, reviewing, or refactoring Go code and packages/modules

## Core Principles

1. **Simplicity and Clarity** — prefer obvious, readable code over clever abstractions.
2. **Make the Zero Value Useful** — types should work without mandatory init (`bytes.Buffer`, `sync.Mutex`-guarded structs).
3. **Accept Interfaces, Return Structs** — take small interface params, return concrete types.

See [reference.md](reference.md) → "Core Principles".

## Go 1.24–1.26 Production Idioms

| Feature (Go)                       | Pattern                                                                                                                          | Replaces / Prevents                                                                                 |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `os.Root` (1.24)                   | `root, err := os.OpenRoot(dir)` (`Open`/`Create`/`Stat`/`FS`)                                                                    | Syscall-level (`openat2`) confinement; replaces `filepath.Clean` + `HasPrefix` traversal checks     |
| `omitzero` / `json/v2` (1.24/1.25) | `json:"at,omitzero"` (+ `GOEXPERIMENT=jsonv2`)                                                                                   | Omits zero `time.Time` & `IsZero() bool` structs; combine with `omitempty` for empty non-nil slices |
| `sync.WaitGroup.Go` (1.25)         | `wg.Go(func() { ... })`                                                                                                          | Eliminates `Add(1)`-inside-goroutine races and forgotten `Done()`                                   |
| `errors.AsType[T]` (1.26)          | `if e, ok := errors.AsType[*MyErr](err); ok`                                                                                     | Compile-time type-safe, reflection-free replacement for `var target; errors.As`                     |
| `new(expr)` (1.26)                 | `Age: new(42)`                                                                                                                   | Eliminates custom `ptr(v)` allocation helpers                                                       |
| `go.mod` `tool` (1.24)             | `go get -tool ...` / `go tool <name>`                                                                                            | Replaces `tools.go` blank-import dependency hacks                                                   |
| `AddCleanup` & `weak` (1.24/1.25)  | `runtime.AddCleanup`, `weak.Pointer[T]`                                                                                          | Replaces `runtime.SetFinalizer` (concurrent cleanups, no cyclic leaks)                              |
| Runtime & Diagnostics (1.25/1.26)  | Container-aware `GOMAXPROCS`, Green Tea GC (default 1.26), `trace.FlightRecorder`, `GOEXPERIMENT=goroutineleakprofile`, `go fix` | Drops `automaxprocs`; low-overhead ring-buffer tracing and analyzer-backed modernizers              |

## Design Principles (Go-SOLID)

| SOLID                       | Go 解釈              | ルール                                           |
| --------------------------- | -------------------- | ------------------------------------------------ |
| **S** Single Responsibility | パッケージ凝集度     | 1 package = 1 責務                               |
| **O** Open/Closed           | インターフェース拡張 | 既存型を変更せず interface + composition で拡張  |
| **L** Liskov Substitution   | インターフェース契約 | interface の暗黙契約（戻り値・エラー条件）を厳守 |
| **I** Interface Segregation | 最小インターフェース | → 「Interface Design」参照                       |
| **D** Dependency Inversion  | 依存性逆転           | consumer 側で interface を定義                   |

See [reference.md](reference.md) → "Design Principles (Go-SOLID)".

## Error Handling Patterns

- **Wrap with Context** — `fmt.Errorf("...: %w", err)` for diagnosable chains.
- **Typed & Sentinel Errors** — domain structs (`ValidationError`) + sentinels (`ErrNotFound`).
- **Type-Safe Inspection** — `errors.Is` for sentinels and `errors.AsType[T]` (or `errors.As` pre-1.26) for types; never inspect `err.Error()` strings.
- **Never Ignore Errors** — handle or document why discarding is safe.

See [reference.md](reference.md) → "Error Handling Patterns".

## Concurrency Patterns

- **Coordinated Fan-Out** — `sync.WaitGroup.Go` for fire-and-join, `golang.org/x/sync/errgroup` to propagate the first error and cancel siblings.
- **Context & Shutdown** — thread `context.Context` as first arg, `defer cancel()`, trap `SIGINT`/`SIGTERM` for bounded `server.Shutdown(ctx)`.
- **Leak Prevention** — buffer result channels or `select` on `ctx.Done()`; profile with `GOEXPERIMENT=goroutineleakprofile`.

See [reference.md](reference.md) → "Concurrency Patterns".

## Interface, Package, Struct & Memory Rules

- **Interfaces** — small (1–2 methods), defined in consumer package; probe optional behavior via type assertion. ([reference.md](reference.md) → "Interface Design")
- **Packages** — `cmd/`, `internal/`, `pkg/`, `api/`; short lowercase names; inject dependencies via constructors, avoid `init()` globals. ([reference.md](reference.md) → "Package Organization")
- **Structs** — functional options for optional config; embedding for composition. ([reference.md](reference.md) → "Struct Design")
- **Memory** — preallocate slices (`make([]T, 0, n)`), use `strings.Builder`/`strings.Join` in loops, reuse short-lived buffers via `sync.Pool`. ([reference.md](reference.md) → "Memory and Performance")

## Legacy `reference.md` Overrides

`reference.md` contains pre-v2/pre-1.22 snippets — apply these corrections whenever referencing it:

- **`sync.Pool` UAF fix** (overrides `ProcessRequest` in `reference.md` → "Memory and Performance"): never return `buf.Bytes()` when `defer` resets and returns `buf` to the pool — copy first via `return bytes.Clone(buf.Bytes())`.
- **Go 1.22+ idioms**: drop obsolete `i, url := i, url` loop-var captures and replace `interface{}` with `any`.
- **`golangci-lint` v2** (overrides v1 `.golangci.yml` in `reference.md` → "Go Tooling Integration"): requires `version: "2"`, moves `gofmt`/`goimports` to `formatters.enable` (`golangci-lint fmt`), renames `linters-settings` → `linters.settings`, removes `gosimple` (in `staticcheck`), uses `govet.enable: [shadow]` and `linters.exclusions.presets`, and requires `forbidigo` v2 `pattern:` objects with `analyze-types: true` (no v1 `p:` shorthand):

```yaml
version: "2"
linters:
  default: standard
  enable: [forbidigo, errorlint, modernize, nilerr, gocritic]
  settings:
    govet:
      enable: [shadow]
    forbidigo:
      analyze-types: true
      forbid:
        - pattern: '^fmt\.Print.*$'
          msg: "use log/slog instead of fmt.Print*"
        - pattern: '^http\.DefaultClient$'
          msg: "inject an explicit *http.Client with timeouts"
formatters:
  enable: [gofmt, goimports]
```

## Go Tooling Integration

```bash
go build ./... && go test -race -cover ./...
go vet ./... && go fix ./...
golangci-lint fmt && golangci-lint run   # or: go tool golangci-lint run
go mod tidy && go mod verify
```

## Anti-Patterns to Avoid

- Naked returns in non-trivial functions; `panic` for ordinary control flow.
- Storing `context.Context` in a struct; mixing value and pointer receivers on one type.
- Returning pooled slice backing arrays without `bytes.Clone`; path checks via `filepath.Clean` instead of `os.Root`.

See [reference.md](reference.md) → "Anti-Patterns to Avoid".
