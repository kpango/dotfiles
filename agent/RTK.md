# RTK - Rust Token Killer

Operational rules for `rtk` output-filtering proxy across Claude/AGY/Pi hooks.

## Rewrite Scope & Controls

- **18-command raw-prefix whitelist** (Claude/AGY/Pi): `go test`, `cargo test`, `cargo check`, `cargo clippy`, `cargo build`, `npm test`, `pnpm test`, `bun test`, `pytest`, `git status`, `git diff`, `git log`, `kubectl get`, `kubectl logs`, `docker ps`, `docker logs`, `gh pr checks`, `make`.
- Never rewrites `cat`/`head`/`tail`/`read`/`rg` or emits `permissionDecision: "allow"`.
- Controls: `RTK_DISABLED=1` kill-switch (all); `RTK_SKIP_AUTO_MODE=1` (Claude auto-mode skip); Pi 120s failure-rerun cooldown per command family.
- `rtk rewrite --` exit codes: `0`/`3` rewrite; `2` denies in AGY hook (Claude/Pi fall through).
- Lossy filtering can add turns; set `RTK_DISABLED=1` when raw output is needed.

## Security Policy

- Require `rtk >= 0.42.2` (CVE-2026-54555); verify `.rtk/filters.toml` via `rtk trust` SHA-256 policy (CVE-2026-45792).
- Never run `rtk proxy` or `rtk read`/`grep`/`diff`/`log`/`smart` on secret/protected paths.
