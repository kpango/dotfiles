---
name: rust-patterns
description: Rust 2024 ownership, traits, async, Miri. 実装は rust-expert agent に委譲。
origin: ECC
---

# Rust Development Patterns

## When to Use

- Writing, reviewing, or refactoring Rust crates, traits, async services, or `unsafe` boundaries

## Rust 2024 Edition (1.85+) & 1.86–1.100 Deltas

- **Unsafe Tightening**:
  - `unsafe_op_in_unsafe_fn` warns by default — wrap every unsafe op inside `unsafe fn` in an explicit `unsafe { ... }` block with a `// SAFETY:` comment.
  - `unsafe extern "C" { safe fn ...; }` is required for FFI blocks.
  - Unsafe attributes require `#[unsafe(no_mangle)]`, `#[unsafe(export_name = "...")]`, `#[unsafe(link_section = "...")]`.
  - `std::env::set_var`, `std::env::remove_var`, and `CommandExt::before_exec` are `unsafe` (concurrent `getenv`/`setenv` is POSIX UB).
  - `static_mut_refs` is deny-by-default — never take `&STATIC_MUT` / `&mut STATIC_MUT`; use `&raw const` / `&raw mut` or `Atomic*` / `OnceLock` / `Mutex`.
- **Lifetimes & Drop Scopes**:
  - **RPIT 2024 Capture**: `-> impl Trait` implicitly captures all in-scope generic and lifetime params (including in traits since 1.87). Opt out of unneeded lifetimes explicitly via `-> impl Trait + use<T>`.
  - **`if let` & Tail Drop Scopes**: temporaries in `if let` scrutinees drop _before_ `else`, and tail-expression temporaries drop before locals (eliminates `MutexGuard`/`RwLockReadGuard` deadlocks).
- **Language & Toolchain**: `async || {}` closures (`AsyncFn`/`AsyncFnMut`/`AsyncFnOnce`), trait-object upcasting (1.86), let chains (1.88), `gen` reserved keyword, Cargo resolver v3 (MSRV-aware), `mismatched_lifetime_syntaxes` & `dangerous_implicit_autorefs` (1.89), `lld` default linker on `x86_64-unknown-linux-gnu` (1.90).

## Ownership, Errors & Types

- **Borrow, Don't Clone**: accept `&[T]` / `&str` over `&Vec<T>` / `String`; use `Cow<'_, str>` when mutation is conditional; preallocate `Vec::with_capacity`.
- **Errors**: `thiserror` for structured library enums, `anyhow` (`Context`/`bail!`) for binaries/applications; propagate with `?`, never `.unwrap()` / `.expect()` in production paths, and never discard `#[must_use]` `Result`s (`let _ =`).
- **Make Illegal States Unrepresentable**: model states as enums with exhaustive `match` (no catch-all `_` on domain logic); parse at boundaries into validated newtypes (`struct UserId(u64)`).
- **API & Module Surface**: organize by domain (`auth/`, `orders/`, `db/`); default to private or `pub(crate)` and re-export public API from `lib.rs`; accept generics/impl Trait (`&mut impl Read`) and return concrete types.

## Async Traits (AFIT / RPITIT) Decision Matrix

| Need                                     | Pattern                                                                                             | Trade-off / Gotcha                                                                               |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Internal / single-thread static dispatch | Native `async fn` in `trait`                                                                        | Zero-cost static dispatch; **NOT `+ Send`**, **NOT `dyn`-compatible**.                           |
| Public multi-threaded (`tokio::spawn`)   | `#[trait_variant::make(Send)]` (`trait-variant`) or `fn f(&self) -> impl Future<Output = T> + Send` | `Send` futures without boxing; add `+ use<Self, ...>` (1.87+) to avoid over-capturing lifetimes. |
| Dynamic dispatch (`Box<dyn Service>`)    | `dynosaur` (or `#[async_trait]` if macro simplicity > alloc cost)                                   | Boxes future per call; prefer enum dispatch or generics on hot paths.                            |

## Concurrency & Bounded Async

- **Sync**: `Arc<Mutex<T>>` (keep critical sections short, never hold `std::sync::Mutex` across `.await`) and bounded `mpsc::sync_channel(n)` for backpressure.
- **Async (Tokio)**: never call blocking I/O or `std::thread::sleep` on async worker threads (use `tokio::time::sleep` or `spawn_blocking`); wrap external I/O in `tokio::time::timeout`.
- **Bounded Fan-Out (No Unbounded Spawn / Panic)**: bound concurrency with `JoinSet` + `Semaphore` (or `futures::stream::iter(...).buffer_unordered(limit)`) and propagate `JoinError` as `Result`, never `unwrap_or_else(|e| panic!(...))`:

```rust
use anyhow::{Context, Result};
use std::sync::Arc;
use tokio::{sync::Semaphore, task::JoinSet, time::{timeout, Duration}};

async fn fetch_all(urls: Vec<String>, max_in_flight: usize) -> Vec<Result<String>> {
    let sem = Arc::new(Semaphore::new(max_in_flight));
    let mut set = JoinSet::new();
    for url in urls {
        let sem = Arc::clone(&sem);
        set.spawn(async move {
            let _permit = sem.acquire_owned().await.context("semaphore closed")?;
            let resp = timeout(Duration::from_secs(5), reqwest::get(&url))
                .await.context("request timed out")?.context("request failed")?;
            resp.text().await.context("failed to read body")
        });
    }
    let mut out = Vec::new();
    while let Some(joined) = set.join_next().await {
        out.push(joined.context("task panicked or cancelled").and_then(|r| r));
    }
    out
}
```

## Unsafe Soundness & Workspace Lints

- Allow `unsafe` only for FFI or proven hot-path invariants; document `# Safety` on every `unsafe fn` and `// SAFETY:` on every `unsafe` block; never transmute unrelated types or bypass the borrow checker.
- Enforce Clippy pedantic and unsafe discipline in workspace `Cargo.toml`:

```toml
[workspace.lints.rust]
unsafe_op_in_unsafe_fn = "deny"

[workspace.lints.clippy]
pedantic = { level = "warn", priority = -1 }
unwrap_used = "deny"
expect_used = "deny"
undocumented_unsafe_blocks = "deny"
module_name_repetitions = "allow"
```

## Verification & Supply-Chain Commands

```bash
cargo fmt --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo +nightly miri test                            # UB/aliasing check on unsafe code
MIRIFLAGS="-Zmiri-tree-borrows" cargo +nightly miri test
cargo deny check                                    # advisories, licenses, bans, sources (supersedes cargo audit)
cargo tree -d                                       # inspect duplicate dependency versions
```

## Anti-Patterns to Avoid

- `.unwrap()` / `.expect()` in library or service paths; `Box<dyn Error>` in public library APIs.
- Unbounded `tokio::spawn` loops or panicking on `JoinError`; blocking calls inside `async fn`.
- `&STATIC_MUT` / `&mut STATIC_MUT`, undocumented `unsafe` blocks, or `std::env::set_var` in multi-threaded tests/apps.
- Wildcard `_ => {}` hiding new enum variants; over-exposing internal helpers as `pub`.
