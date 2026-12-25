---
name: rust-testing
description: Rust nextest, async, proptest, Miri, TDD. 実装は rust-expert agent に委譲。
origin: ECC
---

# Rust Testing Patterns

Full code examples live in `reference.md` (same directory) — this file covers modern tooling (`cargo-nextest`, Tokio paused time, Miri, Rust 2024 doctests), decision criteria, and overrides for legacy `reference.md` snippets.

## When to Use

- Writing/extending Rust unit, integration, async, property, doc, or benchmark tests
- Verifying `unsafe` code soundness with Miri or following TDD in Rust crates

## TDD Workflow

Follow **RED** (failing test first) → **GREEN** (minimal code to pass) → **REFACTOR** (clean up under green tests). Step-by-step walkthrough: `reference.md#step-by-step-tdd-in-rust`.

## Modern Rust Testing Tooling & Idioms

- **`cargo-nextest`**:
  - Runs **process-per-test**, eliminating cross-test global/env pollution (essential after Rust 2024 made `std::env::set_var` `unsafe`).
  - Built-in leaky-test detection, per-test retries/timeouts, test groups (`threads-required`), CI partitioning (`--partition hash:i/n`), and build-once archives (`--archive-file`).
  - _Gotcha_: `cargo nextest run` does **NOT** run doctests — always pair with `cargo test --doc` in CI.
- **Tokio Deterministic Time**:
  - Use `#[tokio::test(start_paused = true)]` + `tokio::time::advance(Duration::from_secs(60)).await` so timeouts/retries/backoffs run in microseconds with zero flakiness.
  - _Caveat_: `start_paused = true` ONLY works with `flavor = "current_thread"` (default); combining it with `flavor = "multi_thread"` panics.
- **Miri UB Verification**:
  - Run `cargo +nightly miri test` (and `MIRIFLAGS="-Zmiri-tree-borrows"`) on `unsafe` code to catch aliasing UB, UAF, alignment errors, data races, and leaks.
  - Guard FFI/OS-dependent tests with `#[cfg_attr(miri, ignore)]` and cap property tests with `PROPTEST_CASES=16` under Miri to prevent CI timeouts.
- **`proptest` Persistence & Strategies**:
  - Commit `proptest-regressions/` to git so minimal failing counterexamples replay deterministically on every run.
  - Build composite generators with `proptest::prop_compose!` and stateful checks with `proptest-state-machine`; avoid high-rejection `.prop_filter` (causes `TooManyRejects`).
- **Rust 2024 Combined Doctests**:
  - Rust 2024 merges compatible doctests into one binary for faster compile/run; opt out per snippet with ` ```rust,standalone_crate ` only when mutating global state or testing process abort.
- **Benchmarking (`std::hint::black_box`)**:
  - Use `std::hint::black_box` (overrides deprecated `criterion::black_box` in `reference.md#benchmarking-with-criterion`); consider `divan` or Criterion + nextest benchmark support for latency/alloc profiling.

## Pattern Catalog

- **Unit Organization** (`reference.md#module-level-test-organization`) — `#[cfg(test)] mod tests { use super::*; }` alongside code.
- **Assertions & `Result` / Panics** (`reference.md#assertion-macros`, `reference.md#testing-result-returns`, `reference.md#testing-panics`) — `assert_eq!`, `matches!(err, Variant(_))`, `Result<(), Box<dyn Error>>` with `?`; prefer `is_err()` over `#[should_panic]`.
- **Integration Tests** (`reference.md#file-structure`, `reference.md#writing-integration-tests`) — files under `tests/`, shared helpers in `tests/common/mod.rs`.
- **Async Tests** (`reference.md#with-tokio`) — `#[tokio::test(start_paused = true)]` + `tokio::time::advance` / `timeout`.
- **Parameterized & Helpers** (`reference.md#parameterized-tests-with-rstest`, `reference.md#test-helpers`) — `rstest` `#[case]`/`#[fixture]` + factory helpers.
- **Property Tests** (`reference.md#basic-property-tests`, `reference.md#custom-strategies`) — `proptest!` roundtrip/invariant checks + committed `proptest-regressions/`.
- **Mocking** (`reference.md#trait-based-mocking`) — `mockall` `#[automock]` on small traits.
- **Doc Tests & Benchmarks** (`reference.md#executable-documentation`, `reference.md#benchmarking-with-criterion`) — `///` examples (`no_run` / `standalone_crate` when needed) and Criterion with `std::hint::black_box`.

## Testing & Coverage Commands

```bash
cargo nextest run && cargo test --doc          # fast isolated suite + doctests
cargo test --lib                               # unit tests only
cargo test --test api_test -- --nocapture      # single integration target
PROPTEST_CASES=16 cargo +nightly miri test     # UB check for unsafe code
cargo llvm-cov --fail-under-lines 80           # coverage gate (--lcov > lcov.info for CI)
```

| Code Type                | Target  |
| ------------------------ | ------- |
| Critical business logic  | 100%    |
| Public API               | 90%+    |
| General code             | 80%+    |
| Generated / FFI bindings | Exclude |

## Best Practices

**DO:** TDD first; `cargo nextest run` + `cargo test --doc`; `#[tokio::test(start_paused = true)]` (`current_thread`); commit `proptest-regressions/`; run Miri on `unsafe`; test public behavior and error paths.
**DON'T:** use `#[should_panic]` where `Result::is_err()` applies; sleep on real wall-clock time; mock everything over integration tests; ignore flaky tests or `std::env::set_var` races.

## CI Integration

Workflow template (`cargo fmt --check` → `cargo clippy -- -D warnings` → `cargo nextest run` + `cargo test --doc` → `cargo llvm-cov`): `reference.md#ci-integration`.
