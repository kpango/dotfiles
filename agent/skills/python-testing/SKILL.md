---
name: python-testing
description: Python pytest (TDD, fixtures, mocks). 実装は python-expert agent に委譲。
origin: ECC
---

# Python Testing Patterns (pytest 8/9, `pytest-asyncio` 1.x, Hypothesis)

Testing standards using `uv run pytest`. Foundational code examples live in [reference.md](reference.md); **inline rules below override legacy `tmpdir`, `[tool.pytest.ini_options]`, and pre-1.x `pytest-asyncio` snippets in `reference.md`**.

## When to Activate

- Writing/reviewing Python tests (TDD: RED -> GREEN -> REFACTOR), configuring pytest 9 / async / property / parallel suites, or chasing coverage and race bugs.

## Core Rules

- **Runner & coverage**: `uv run pytest --cov=<pkg> --cov-report=term-missing` (80%+ overall, 100% critical paths).
- **Isolation**: test behavior, not internals; zero shared mutable state; mock external boundaries with `autospec=True` and `side_effect` for errors.
- **Filesystem**: use `tmp_path` (`pathlib.Path`) exclusively — **never** deprecated `tmpdir` (`py.path`) or manual `tempfile` + `try/finally`.
- **Fixtures & layout**: default `function` scope (`yield` for teardown); `@pytest.mark.parametrize(..., ids=...)` over loops; `tests/{unit,integration,e2e}` + `tests/conftest.py`.

## pytest 9.0 (`[tool.pytest]`, `strict`, `RaisesGroup`)

- Native TOML `[tool.pytest]` in `pyproject.toml` is **mutually exclusive** with `[tool.pytest.ini_options]`.
- `strict = true` enables `strict_config`, `strict_markers`, `strict_xfail`, and `strict_parametrization_ids`.
- Use **`pytest.RaisesGroup`** (8.4+/9.0) with `match=`/`check=` for `ExceptionGroup` / `asyncio.TaskGroup` assertions:

```toml
[tool.pytest]
testpaths = ["tests"]
strict = true
markers = ["slow: slow tests", "integration: external service tests"]
asyncio_mode = "auto"
asyncio_default_fixture_loop_scope = "function"
asyncio_default_test_loop_scope = "function"
```

```python
with pytest.RaisesGroup(pytest.RaisesExc(ValueError, match="bad id"), check=lambda eg: len(eg.exceptions) == 1):
    await run_task_group(bad_inputs)
```

## `pytest-asyncio` 1.x Breaking Changes

- **Removed `event_loop` fixture**: control loop lifetimes via `loop_scope` (`@pytest.mark.asyncio(loop_scope="module")` or `asyncio_default_*_loop_scope`).
- **Strict fixture `UsageError`**: in strict mode, plain `@pytest.fixture` on an `async def` fixture raises `pytest.UsageError` — use `asyncio_mode = "auto"` or `@pytest_asyncio.fixture`.
- **Loop alignment**: mismatched `scope`/`loop_scope` causes `RuntimeError: Task got Future <Pending> attached to a different loop`; align scopes for shared async clients/DB engines and tear down with `async with` + `yield`.
- **Async mocks**: assert with `assert_awaited_once()` / `assert_awaited_once_with()`.

## Hypothesis, `pytest-xdist` & Free-Threading

- **`hypothesis`**: `@given(...)` for boundary/invariant fuzzing; `@settings(deadline=None)` on async/I/O tests to avoid flaky `DeadlineExceeded`; `RuleBasedStateMachine` for stateful protocols; pytest fixtures compose with `@given` kwargs.
- **`pytest-xdist` (`-n auto`)**: isolate workers via `tmp_path` + `worker_id` (unique DB schemas, ephemeral ports, zero shared module globals).
- **Free-threaded race tests (`3.14t`)**: run `PYTHON_GIL=0 uv run --python 3.14t pytest` with `ThreadPoolExecutor` + `threading.Barrier` to surface missing locks.

```bash
uv run pytest -x --lf -v
uv run pytest -n auto -m "not slow"
```

## Reference Routing ([reference.md](reference.md))

| Topic                   | `reference.md` Section                          | Inline Override                                       |
| ----------------------- | ----------------------------------------------- | ----------------------------------------------------- |
| Assertions & exceptions | `pytest Fundamentals`, `Testing Exceptions`     | Add `pytest.RaisesGroup` for `ExceptionGroup`.        |
| Fixtures & layout       | `Fixtures`, `Test Organization`                 | Narrowest scope; sparing `autouse=True`.              |
| Parametrize & markers   | `Parametrization`, `Markers and Test Selection` | Enforce via `strict = true`.                          |
| Mocking & patching      | `Mocking and Patching`                          | Prefer `autospec=True`.                               |
| Async tests/fixtures    | `Testing Async Code`                            | Follow `pytest-asyncio` 1.x `loop_scope` rules above. |
| Temp files & API/DB     | `Testing Side Effects`, `Common Patterns`       | Use `tmp_path` only (ignore `tmpdir`).                |
| Legacy config           | `pytest Configuration`                          | Prefer `[tool.pytest]` on pytest 9+.                  |
