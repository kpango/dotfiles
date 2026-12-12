---
name: python-patterns
description: Pythonic idioms, PEP 8, type hints. 実装は python-expert agent に委譲。
origin: ECC
---

# Python Development Patterns (Python 3.12–3.14 & Modern Stack)

Modern Python standards (3.12–3.14). Foundational code walkthroughs live in [reference.md](reference.md); **inline rules below override legacy `black`/`mypy`/`bandit`/`isort` tooling snippets in `reference.md`**.

## When to Activate

- Writing, reviewing, or refactoring Python applications, libraries, or packages.

## Modern Tooling Stack (`uv` + `ruff` + `ty` / `basedpyright`)

Standardize on the Rust-native toolchain (replaces `pip`/`poetry`/`black`/`isort`/`flake8`/`bandit`/`mypy`):

| Concern       | Tool                          | Rules                                                                                             |
| ------------- | ----------------------------- | ------------------------------------------------------------------------------------------------- |
| Env & deps    | **`uv`**                      | PEP 735 `[dependency-groups]` in `pyproject.toml`; commit `uv.lock`; invoke via `uv run` / `uvx`. |
| Lint & format | **`ruff`**                    | `ruff check` (`B`, `UP`, `SIM`, `S`, `I`, `RUF` cover Bandit/isort/pyupgrade) + `ruff format`.    |
| Type check    | **`ty`** / **`basedpyright`** | `ty` (Astral, Rust, checks unannotated bodies 10–100x faster) or `basedpyright` strict mode.      |

```bash
uv sync --locked && uv run ruff check . && uv run ruff format --check . && uv run ty check
```

## Python 3.12–3.14 Language Idioms

- **PEP 695 generics (3.12+)**: `type Vector = list[float]` and `def first[T](xs: Sequence[T]) -> T:` over legacy `TypeVar`/`TypeAlias`.
- **PEP 649 / 749 deferred annotations (3.14)**: lazy by default via `annotationlib` — drop `from __future__ import annotations` on 3.14+. Read runtime annotations via `annotationlib.get_annotations(obj)`, not raw `cls.__annotations__`.
- **PEP 750 `t-strings` (3.14)**: use `string.templatelib.Template` (`t"SELECT ... WHERE id={uid}"`) for injection-proof SQL/HTML/shell builders instead of eager `f-strings`.
- **Types & errors**: `@dataclass(slots=True, frozen=True)` (`kw_only=True` for >3 fields), `typing.Self` (PEP 673), `@typing.override` (PEP 698), `enum.StrEnum`, `ExceptionGroup` + `except*`, and `raise DomainError(...) from err`.

## Free-Threading (`3.14t`) & Concurrency (PEP 703 / 779 / 734)

Free-threaded CPython (`3.14t`, `uv python install 3.14+freethreaded`) is officially supported (opt-in) in 3.14:

| Hazard / Choice               | Rule & Mitigation                                                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Silent GIL re-enable**      | Importing any C-extension missing `Py_MOD_GIL_NOT_USED` silently re-enables the GIL. Assert `not sys._is_gil_enabled()` in startup/CI checks, or force `PYTHON_GIL=0` in tests. |
| **Broken implicit atomicity** | Compound RMW (`d[k] += 1`, check-then-set on shared state) races without the GIL; guard with `threading.Lock` or pass immutable snapshots/queues.                               |
| **Unsafe C-extensions**       | Use Python 3.14 **`concurrent.interpreters`** (PEP 734) for in-process multi-core isolation with per-interpreter GILs.                                                          |
| **I/O vs CPU**                | `asyncio` (`TaskGroup`) for I/O concurrency; `3.14t` threads or `concurrent.interpreters`/`ProcessPoolExecutor` for CPU work.                                                   |

## Non-Obvious Gotchas

- Never perform network/DB/global init on `import`; wire dependencies explicitly.
- Manage resources with `with` / `async with` (`ExitStack` / `AsyncExitStack` for dynamic stacks).
- Catch specific exceptions (EAFP when failures are rare); never swallow `BaseException` (`KeyboardInterrupt`/`CancelledError`).
- Stream large datasets with generators; assemble strings with `"".join(...)`.

## Reference Catalog

See [reference.md](reference.md) for foundational examples: Type Hints & `Protocol`, Exception Hierarchies, Context Managers, Comprehensions & Generators, Dataclasses & `NamedTuple`, Decorators, Package Layout, and Memory (`__slots__`, `StringIO`).
