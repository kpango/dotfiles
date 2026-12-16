---
name: pytorch-patterns
description: PyTorch training, models, data loading. 実装は python-expert agent に委譲。
origin: ECC
---

# PyTorch Development Patterns (PyTorch 2.6–2.10)

## When to Activate

- Writing/reviewing PyTorch models, training/eval loops, data pipelines, distributed FSDP2 training, `torch.compile`, or checkpointing.

## Device, Reproducibility & Autograd Invariants

- **Device-agnostic (`torch.accelerator`, 2.6+)**: resolve device via `torch.accelerator.current_accelerator(check_available=True) or torch.device("cpu")` instead of hardcoding `"cuda"`. Move model once before the loop; transfer batches with `.to(device, non_blocking=True)` whenever `DataLoader(..., pin_memory=True)` is set.
- **Out-of-place ops only**: never use `inplace=True` (e.g., `nn.ReLU()`, `F.relu(x)`, `x = x + residual`) — in-place ops break autograd version counters, `torch.compile`, activation checkpointing, and FSDP2 hooks.
- **Complete deterministic RNG**:
  ```python
  def set_seed(seed: int = 42) -> None:
      random.seed(seed); np.random.seed(seed)
      torch.manual_seed(seed); torch.cuda.manual_seed_all(seed)
      torch.use_deterministic_algorithms(True)  # pair with CUBLAS_WORKSPACE_CONFIG=:4096:8
      torch.backends.cudnn.benchmark = False

  def seed_worker(worker_id: int) -> None:
      s = torch.initial_seed() % 2**32
      np.random.seed(s); random.seed(s)
  # Pass worker_init_fn=seed_worker and generator=torch.Generator().manual_seed(seed) to DataLoader.
  ```
- **Inference & logging**: use `@torch.inference_mode()` + `model.eval()` for pure inference (skips autograd version/view tracking; caveat: `.clone()` a tensor before feeding it into autograd later). Call `.item()` only after `loss.backward()` (and sparingly to avoid host-device sync stalls).

## Training Loop, AMP (BF16 vs FP16) & Checkpointing

- **AMP precision**: on Ampere/Hopper/Blackwell GPUs, prefer `torch.amp.autocast(device.type, dtype=torch.bfloat16)` **without** `GradScaler` (eliminates FP16 underflow/overflow). Use `float16` + `torch.amp.GradScaler(device.type)` only on GPUs without native BF16.
- **Gradients & activation checkpointing**: clear grads with `optimizer.zero_grad(set_to_none=True)`; clip after `scaler.unscale_(optimizer)` when scaling; use `torch.utils.checkpoint.checkpoint(block, x, use_reentrant=False)`.

```python
model.train()
for data, target in loader:  # pin_memory=True, persistent_workers=True, num_workers>=2
    data, target = data.to(device, non_blocking=True), target.to(device, non_blocking=True)
    optimizer.zero_grad(set_to_none=True)
    with torch.amp.autocast(device.type, dtype=torch.bfloat16):
        loss = criterion(model(data), target)
    loss.backward()
    torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm=1.0)
    optimizer.step()
```

### Safe Serialization (PyTorch 2.6+ `weights_only=True` & DCP)

- PyTorch 2.6 flipped `torch.load(..., weights_only=True)` to the **default**, raising `UnpicklingError` on legacy checkpoints containing pickled modules, NumPy scalars, or custom classes.
- Inspect unknown globals with `torch.serialization.get_unsafe_globals_in_checkpoint(path)`; allowlist strictly verified classes via `with torch.serialization.safe_globals([MyClass]):` (or `add_safe_globals`). Never pass `weights_only=False` on untrusted files.
- Prefer **`safetensors`** for portable model weights; never `torch.save(model, ...)` whole modules.
- For sharded FSDP2 training state, use **`torch.distributed.checkpoint` (DCP)** (`dcp.save` / `dcp.load`) for parallel rank I/O and load-time resharding.

## Modern Attention (SDPA, FlashAttention-3, FlexAttention, `varlen_attn`)

- Use `F.scaled_dot_product_attention` wrapped in `torch.nn.attention.sdpa_kernel([SDPBackend.FLASH_ATTENTION, SDPBackend.EFFICIENT_ATTENTION])` (replaces deprecated `torch.backends.cuda.sdp_kernel`); leverages FlashAttention-2/3 on supported Hopper+ GPUs.
- For custom bias/sparsity masks (ALiBi, sliding window, document masking), use **`torch.nn.attention.flex_attention`** (`score_mod` / `mask_mod` + `create_block_mask`, compiled to fused Triton Flash kernels).
- For ragged/packed variable-length sequences without padding waste, use PyTorch 2.10 **`varlen_attn()`** (or `pad_sequence` in `collate_fn` only for small fixed models).

## `torch.compile` Guardrails (PyTorch 2.6–2.10)

| Mode / Feature                        | Rule & Trap                                                                                                                                                                                                                                                 |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CUDAGraphs (`mode="reduce-overhead"`) | Outputs are **overwritten** on the next replay unless you call `torch.compiler.cudagraph_mark_step_begin()` at every step boundary (or `.clone()` escaped tensors).                                                                                         |
| Dynamic shapes                        | Varying batch/sequence lengths trigger recompilation storms — pass `dynamic=True` or annotate dims via `torch.compiler.mark_dynamic(x, dim)`.                                                                                                               |
| Graph breaks & compilation scope      | Use `fullgraph=True` for critical kernels; prefer **regional compilation** (compile repeated transformer blocks rather than the outer wrapper); control graph-break policy (2.9+) and `torch.compiler.set_stance(...)` (2.6+) for debugging/eager fallback. |
| Startup caching & runtime             | Export/import portable Mega Cache via `torch.compiler.save_cache_artifacts()` / `load_cache_artifacts()` (2.7+). PyTorch 2.10 supports `torch.compile` on Python 3.14 / `3.14t`.                                                                            |

## FSDP2 (`fully_shard`) & `DTensor`

Prefer **FSDP2** (`torch.distributed.fsdp.fully_shard`, backed by `DTensor` and `DeviceMesh`) over legacy FSDP1 flat-param wrapping:

1. Initialize large models on `with torch.device("meta"):` to avoid host OOM before sharding.
2. Apply `fully_shard(layer, mesh=mesh)` bottom-up on submodules, then `fully_shard(model, mesh=mesh)` on the root.
3. Materialize/load weights via DCP, then **construct the optimizer _after_ `fully_shard`** so optimizer states wrap `DTensor` parameters cleanly.

## Debugging & Profiling

- **Numerical divergence**: wrap suspicious regions in PyTorch 2.10 **`DebugMode`** (`torch.utils._debug_mode.DebugMode`) to log op-level hashes/NaNs without modifying model code.
- **Performance & memory**: profile with `torch.profiler` and `torch.cuda.memory_summary()`; document tensor shapes in `forward()` comments and apply explicit `kaiming_normal_`/`zeros_`/`ones_` weight init via `model.apply(...)`.
