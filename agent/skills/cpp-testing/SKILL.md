---
name: cpp-testing
description: C++ tests, GoogleTest/CTest, and sanitizers. 実装は cpp-expert agent に委譲。
origin: ECC
---

# C++ Testing (GoogleTest, CTest, Sanitizers & FuzzTest)

## When to Use

- Writing/fixing C++ unit, integration, or fuzz tests; configuring CMake/CTest presets, sanitizers, or coverage; diagnosing flaky tests (skip non-C++ or non-test tasks).

## Core Rules

- **TDD**: RED (failing test) -> GREEN (minimal fix) -> REFACTOR while green.
- **Isolation**: inject dependencies; use fakes for state and mocks only for interactions; avoid wall-clock time, network, and fixed temp paths (use unique per-test temp dirs cleaned in `TearDown()`).
- **Matchers & assertions**: `ASSERT_*` for preconditions, `EXPECT_*` for multiple checks; prefer GMock `EXPECT_THAT` (`ElementsAre`, `UnorderedElementsAre`, `Optional`, `ThrowsMessage`) over manual loops.
- **Layout & version**: `tests/{unit,integration,testdata}` separated via CTest `LABELS`/`RUN_SERIAL`. GoogleTest v1.16/v1.17 requires **C++17+** (`CMAKE_CXX_STANDARD 20` recommended).

## CMake / CTest (`DISCOVERY_MODE PRE_TEST` & Presets)

`gtest_discover_tests()` defaults to `POST_BUILD`, breaking cross-compilation, containers/emulators, and sanitizer runtime setups — always pass `DISCOVERY_MODE PRE_TEST`.

```cmake
cmake_minimum_required(VERSION 3.24)
project(example LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
include(FetchContent)
FetchContent_Declare(googletest
  URL https://github.com/google/googletest/archive/refs/tags/v1.17.0.zip)
FetchContent_MakeAvailable(googletest)

add_executable(example_tests tests/foo_test.cpp src/foo.cpp)
target_link_libraries(example_tests PRIVATE GTest::gtest GTest::gmock GTest::gtest_main)
enable_testing()
include(GoogleTest)
gtest_discover_tests(example_tests DISCOVERY_MODE PRE_TEST)
```

Define isolated `configurePresets` / `buildPresets` / `testPresets` in `CMakePresets.json` (`debug`, `asan-ubsan`, `tsan`, `coverage`) so flags never leak across builds:

```bash
cmake --preset asan-ubsan && cmake --build --preset asan-ubsan -j
ctest --preset asan-ubsan --output-on-failure
./build/example_tests --gtest_filter=UserStoreTest.FindsExistingUser
```

## Sanitizers (Target-Level & Mutual Exclusion)

Link a dedicated `INTERFACE` sanitizer target instead of global `add_compile_options`. Enforce mutual exclusion: **ASan+UBSan(+LSan)** combine cleanly, while **TSan** and **MSan** are each mutually exclusive with ASan and with each other (**fatal** if combined in one binary). **MSan** also requires **instrumented `libc++`** to avoid STL false positives.

```cmake
set(SANITIZER "none" CACHE STRING "none|asan-ubsan|tsan|msan")
add_library(project_sanitizers INTERFACE)
if(SANITIZER STREQUAL "asan-ubsan")
  target_compile_options(project_sanitizers INTERFACE -fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all)
  target_link_options(project_sanitizers INTERFACE -fsanitize=address,undefined)
elseif(SANITIZER STREQUAL "tsan")
  target_compile_options(project_sanitizers INTERFACE -fsanitize=thread -fno-omit-frame-pointer)
  target_link_options(project_sanitizers INTERFACE -fsanitize=thread)
elseif(SANITIZER STREQUAL "msan")
  target_compile_options(project_sanitizers INTERFACE -fsanitize=memory -fsanitize-memory-track-origins -fno-omit-frame-pointer)
  target_link_options(project_sanitizers INTERFACE -fsanitize=memory)
endif()
# Third-party suppressions: -fsanitize-ignorelist=san.ignore (replaces deprecated -fsanitize-blacklist=).
```

CI runtime env vars:

- `ASAN_OPTIONS=detect_leaks=1:detect_stack_use_after_return=1:abort_on_error=1`
- `UBSAN_OPTIONS=print_stacktrace=1:halt_on_error=1`
- `TSAN_OPTIONS=history_size=7:halt_on_error=1`

## Code Coverage (Parallel-Safe)

Attach coverage flags per target (`PRIVATE`). Under Clang + parallel `ctest -j`, a static `default.profraw` file is clobbered across processes — always use `%p-%m.profraw`:

```bash
# Clang + llvm-cov (parallel-safe)
LLVM_PROFILE_FILE="build-llvm/%p-%m.profraw" ctest --test-dir build-llvm -j --output-on-failure
llvm-profdata merge -sparse build-llvm/*.profraw -o build-llvm/merged.profdata
llvm-cov report build-llvm/example_tests -instr-profile=build-llvm/merged.profdata
# GCC + lcov: ctest --test-dir build-cov -j && lcov --capture -d build-cov -o cov.info
```

## Fuzzing (Google FuzzTest) & Alternatives

Prefer **Google FuzzTest** over raw `libFuzzer`: `FUZZ_TEST` integrates with GTest/CTest (deterministic unit-test mode in CI + coverage-guided fuzz mode on demand) and configures target-only coverage via `fuzztest_setup_fuzzing_flags()` / `link_fuzztest(target)` (never global `-fsanitize-coverage`):

```cpp
#include "fuzztest/fuzztest.h"
void RoundTripNeverCrashes(const std::string& s) {
  if (auto p = ParseConfig(s)) EXPECT_EQ(Serialize(*p), Normalize(s));
}
FUZZ_TEST(ConfigFuzz, RoundTripNeverCrashes).WithDomains(fuzztest::Arbitrary<std::string>());
```

Alternatives: **Catch2** (expressive matchers), **doctest** (minimal compile overhead), **RapidCheck** (property tests).

## Flaky Test Guardrails

- Never `sleep` for sync — use `std::condition_variable`, `std::latch`, or `std::barrier` with bounded waits; seed RNGs deterministically and log seeds on failure.
- Debug order: isolate via `--gtest_filter` -> run under `asan-ubsan`/`tsan` -> fix root cause -> re-run full preset.
