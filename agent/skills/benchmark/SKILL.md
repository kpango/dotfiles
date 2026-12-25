---
name: benchmark
description: Measure performance baselines, detect PR regressions, compare stacks.
---

# Benchmark — Reproducible Measurement & Regression Detection

Measure performance across CLI, library, and HTTP/API stacks with noise isolation, open-loop load generation, and non-parametric statistical gates.

## When to Use

- Before/after a PR to detect statistically significant regressions
- Establishing latency, throughput, memory, or build-time baselines
- Comparing implementations or stacks under identical conditions

## Noise Isolation & Preconditions

Control variance and record commit SHA, CPU, kernel, compiler/runtime, and build flags:

```bash
sudo cpupower frequency-set -g performance  # restore governor afterward
taskset -c 2 <benchmark-command>
```

- Always run warmups before timed samples; interleave A/B runs on the same host/dataset.
- On noisy CI VMs (>5% wall-clock variance), prefer deterministic instruction counts (`gungraun` / `perf stat -e instructions,cycles`).

## Executable Multi-Stack Commands

### CLI & Build (`hyperfine`)

```bash
hyperfine --warmup 3 --runs 10 --export-json bench-summary.json \
  'make build' 'cargo test --no-run'
```

### Go (`go test -bench` + `benchstat`)

```bash
go test -bench=. -benchmem -count=10 ./... | tee old.txt
# apply change, then re-run
go test -bench=. -benchmem -count=10 ./... | tee new.txt
benchstat old.txt new.txt
```

### Rust (`criterion` / `gungraun`)

```bash
cargo bench -- --save-baseline main   # Criterion wall-clock
cargo bench -- --baseline main        # Compare against baseline
cargo bench --bench instruction_suite # Gungraun instruction count (CI-stable)
```

### C++ (`google/benchmark`) & Python (`pyperf`)

```bash
./build/my_bench --benchmark_repetitions=10 --benchmark_report_aggregates_only=true \
  --benchmark_format=json --benchmark_out=bench-cpp.json
python3 -m pyperf timeit --rigorous -o bench-py.json 'target_fn()'
```

### HTTP / API (Open-Loop — Avoid Coordinated Omission)

Never use closed-loop "hit endpoint 100 times" loops — stalls pause new arrivals and hide tail latency (Coordinated Omission). Use open-loop arrival-rate generators + HdrHistogram (`p50`/`p95`/`p99`/`p99.9`):

```bash
k6 run --summary-trend-stats="med,p(95),p(99),p(99.9)" load-test.js  # constant-arrival-rate + enough VUs
wrk2 -t4 -c64 -d60s -R1000 --latency http://127.0.0.1:8080/health
oha -z 60s -q 1000 --latency-correction http://127.0.0.1:8080/health
```

## Statistical Regression Gate

Never gate on a single-run flat percentage delta:

- **Go**: `benchstat` (Mann-Whitney U + bootstrap CI, require `p < 0.05`).
- **General**: **Mann-Whitney U** (`p < 0.05`) + **Cliff's delta** effect-size gate (`|delta| >= 0.33` medium) or Change Point Detection in CI series.
- Report median, IQR/MAD, `p95`/`p99`, `n`, `p`-value, and effect size.

## Compact Snapshot Hygiene

Do **not** git-track raw multi-run JSON in `.benchmarks/` (bloats history). Keep raw samples in untracked scratch or CI artifacts; retain only compact summary snapshots (metric, median, IQR, p99, `n`, commit, env) or PR comments.
