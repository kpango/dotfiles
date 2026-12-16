---
name: ann-benchmark-patterns
description: ann-benchmarks規約とSIMD最適化の参照。実装は ann-perf-engineer agent に委譲。
trigger: /ann-benchmark-patterns
---

# ANN Benchmark & SIMD Optimization Patterns

## Core Principles

- Trust a benchmark number only after verifying dispatcher path, scalar mathematical equivalence, and host noise floor.
- Recall must be stable run-to-run (±0.0001); a recall swing is a bug signal, not noise. QPS fluctuates more (±5–15%) unless host noise is locked.
- Small subsets (30k/200k rows) are hypotheses — graph navigability and footprint constants change at 1M+ scale. Only same-machine relative comparisons are honest (never compare local AVX2 numbers to published AVX-512 baselines).

## `ann-benchmarks` Layout, Recall Tie-Breaking & Mode Separation

Layout: `ann_benchmarks/algorithms/<name>/{module.py,Dockerfile,config.yml}` (`BaseANN` with `fit(X)` / `query(q, k)`). Track index-build params and query sweeps in `algos.yaml` with measurement dates; never silently overwrite historical Pareto rows.

- **HDF5 `metric` parsing gotcha**: `DATA['metric']` may be an HDF5 dataset/attribute object or a plain value — check `hasattr(m, 'shape')` before `[()]`, then decode `bytes` -> `str`, with explicit `'euclidean'` fallback.
- **Epsilon tie-breaking (`1 + 1e-3`)**: `ann_benchmarks/plotting/metrics.py` evaluates recall using HDF5 `distances` with an epsilon tolerance (`1 + 1e-3` relative / `1e-3` additive by metric), not strict ID set equality alone. Enforce deterministic heap tie-breaking (by vector ID) so rank-`k` ties never cause recall jitter.
- **Batch vs single-query Pareto**: single-query mode measures single-threaded latency/QPS; `--batch` allows multi-threaded/batched GEMM/AMX execution. **Never** mix `--batch` and single-query points on one Pareto curve.
- **`--runs` & warmup**: `--runs` reports best-of-N timing; warm up I-cache/TLB and fix RNG seeds for graph construction (HNSW/Vamana) before measuring.
- **Pareto dominance & gap-fill**: accept `(r, q)` only if `not any(er >= r and eq >= q and (er > r or eq > q) for er, eq in existing)`. Integrate gap-fill candidates before the next phase only when **≥3 candidates are non-dominated AND each fills ≥0.002 recall**.

## Host Noise Locking & Hardware Counters

```bash
# Pin core & local NUMA node; lock governor & disable Turbo/SMT contention
echo performance | sudo tee /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor
echo 1 | sudo tee /sys/devices/system/cpu/intel_pstate/no_turbo
numactl --cpunodebind=0 --membind=0 taskset -c 0-7 ./bench_runner
perf stat -e cache-misses,L1-dcache-load-misses,instructions,cycles -- ./bench_runner
```

## SIMD ISAs, Runtime Dispatch & Memory Layout

Compile-time `#if defined(__AVX2__)` alone fails portable binaries and can silently fall back to scalar.

- **Runtime dispatch (mandatory)**: detect ISA at runtime (`__builtin_cpu_supports("avx512vnni")` on x86, `getauxval(AT_HWCAP2)` on Linux ARM64) or use **Google Highway** / **SimSIMD**. Log the active ISA kernel at startup and disassemble/grep mnemonics if a speedup vanishes.
- **AVX-512**: use `AVX-512 VNNI` (`_mm512_dpbusd_epi32` / `VPDPBUSD`) for INT8/SQ4/RaBitQ dot products, `AVX-512 VPOPCNTDQ` for 64-bit binary/RaBitQ popcount, and `AVX-512 FP16/BF16`. **Caveat**: Skylake-X/Cascade Lake downclock under heavy AVX-512; Zen 4/5 and Sapphire/Granite Rapids show minimal throttling — always measure full-loop wall-clock QPS, not isolated micro-kernels.
- **Intel AMX (Sapphire/Emerald/Granite Rapids)**: 2D tile TMUL (`_tile_dpbssd`, `_tile_dpbf16ps`) requires `arch_prctl(ARCH_REQ_XCOMP_PERM, ...)` and pays off only in **batched** scoring/reranking (`--batch` or large IVF centroid scans), not single-vector HNSW hops.
- **ARM NEON & SVE2**: use NEON `SDOT`/`UDOT`/`BFDOT` (`vdotq_s32`) on Graviton3+/Apple Silicon and vector-length-agnostic **SVE2** (`svdot_s32`, `svcnt_u64`) on Graviton4 to scale across 128/256/512-bit widths.
- **Cache-line alignment & prefetching**: align vector/code blocks to 64 bytes (`alignas(64)`) to prevent split loads and false sharing. In graph traversal (HNSW/Vamana/DiskANN), DRAM latency dominates — prefetch 1–2 neighbors ahead via `_mm_prefetch(addr, _MM_HINT_T0)` / `__builtin_prefetch(addr, 0, 3)`.

### Correctness-Before-Speed Gate

Every new SIMD kernel must pass exact (integer) or documented-tolerance (float) verification against a scalar reference **before** benchmarking:

```cpp
assert(dot_q_sq2_simd(q_int8, code, D) == dot_q_sq2_scalar(q_int8, code, D));
```

## Quantization & Metric Invariants

| Scheme                 | Footprint          | Best Fit                                  | Caveat                                                                   |
| ---------------------- | ------------------ | ----------------------------------------- | ------------------------------------------------------------------------ |
| SQ8                    | `1 B/dim`          | Bandwidth-bound refinement                | Verify L2 vs Angular/Cosine separately.                                  |
| SQ4 / SQ2              | `0.5 / 0.25 B/dim` | Aggressive bandwidth cut                  | Precision loss compounds; recall-match baseline.                         |
| RaBitQ 1-bit           | `D/8 B/vec`        | Low-D (`D≈128`)                           | Can exceed PQ footprint at high D (`D≈960–1024`) without dim reduction.  |
| Extended RaBitQ (2–9b) | `b·D/8 B/vec`      | Arbitrary bit-rate accuracy (SIGMOD 2025) | Optimal error bounds + fast SIMD LUT/dot kernels; verify low-D & high-D. |

- **Orthogonal projection only**: for RaBitQ high-D front-ends, use truncated SRHT/PCA (orthogonal), **never** whitening (breaks L2 distance identity).
- **Cosine**: L2-normalize (`||x||=1`) at ingest and query so Cosine ≡ IP and `||x - y||^2 = 2(1 - <x, y>)`; never normalize _after_ quantization without preserving scale factors.
- **MIPS (Maximum Inner Product)**: never naively L2-normalize (destroys magnitude ordering); use norm-preserving transforms (asymmetric spherical augmentation) or store separate norm factors in ADC/RaBitQ.
- **ADC vs symmetric**: keep queries at higher precision (FP32/INT8/LUT) against compressed DB codes (SQ4/PQ/RaBitQ); always validate recall per metric (L2 vs Cosine vs IP).

## Common Mistakes

- Reusing a cached index built with different quantization/metric params in an A/B run.
- Triggering a blanket build-everything target when a narrow target exists and other artifacts are sensitive to rebuilds.
