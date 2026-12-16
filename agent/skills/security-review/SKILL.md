---
name: security-review
description: Security checklist for auth, inputs, secrets, APIs, sensitive features.
origin: ECC
---

# Security Review Skill

Code review and pre-deployment security checklist for systems, APIs, and agentic/LLM workflows (aligned with `agent/rules/grill-interview.md` §2.5). Web FAIL/PASS examples live in `reference.md` at the explicit anchors linked below.

## When to Activate

- Auth/AuthZ, sessions, privilege boundaries, or sensitive logging
- Untrusted input, file I/O, symlinks, subprocesses, or outbound HTTP/SSRF
- Secrets, env forwarding, dependencies, CI workflows, or third-party APIs
- LLM/agent prompts, tool schemas, MCP servers, or untrusted text ingestion

## Security Checklist

### 1. Secrets & Environment Hygiene

- [ ] No hardcoded keys/tokens/passwords; none in git history; `.env*` ignored
- [ ] Retrieve secrets via secret manager or scoped runtime injection
- [ ] Child processes/MCP servers use **allowlisted env forwarding** (e.g., `RLM_BACKEND_PASS_ENV`), never blind `os.environ` inheritance

### 2. Input Validation & SQL Injection

- [ ] Schema + allowlist validation (`reference.md#2-input-validation`)
- [ ] Uploads enforce size, MIME/magic-byte, and extension allowlists
- [ ] Parameterized queries only; zero SQL string concatenation

### 3. Path Traversal, Symlinks & TOCTOU (`CWE-22`, `CWE-59`, `CWE-367`)

- [ ] Never rely on lexical prefix checks under concurrent filesystem access
- [ ] Confine I/O via `openat2(RESOLVE_NO_SYMLINKS | RESOLVE_IN_ROOT)` or patched Go `os.Root` (`>= 1.25.12` / `>= 1.26.5`, `CVE-2026-39822`)
- [ ] Reject dangling symlinks, FIFOs/device nodes, NUL bytes, and control chars

### 4. OS Command Injection (`CWE-78`)

- [ ] Exec via argv arrays only; never interpolate untrusted input into `sh -c`
- [ ] Terminate option parsing with `--` before untrusted positional args

### 5. SSRF & DNS Rebinding (`CWE-918`)

- [ ] Allowlist scheme/host; resolve once and pin validated IP (`net.Dialer.Control` / `CURLOPT_RESOLVE`)
- [ ] Block RFC1918, loopback, CGNAT (`100.64.0.0/10`), link-local, metadata (`169.254.169.254`)
- [ ] Re-validate redirect hops; require IMDSv2 (`http_tokens=required`, hop-limit 1)

### 6. Authentication, Authorization, XSS & CSRF

- [ ] Deny-default AuthZ before sensitive actions (`reference.md#4-authentication--authorization`)
- [ ] `HttpOnly; Secure` cookies (never `localStorage`); `SameSite=Strict` default, or `SameSite=Lax` when top-level OAuth/OIDC redirects require it
- [ ] CSRF protection on state changes; strict CORS allowlist (no `*` with credentials)
- [ ] Sanitize untrusted HTML; enforce CSP / `X-Frame-Options` (`reference.md#5-xss-prevention`)

### 7. OWASP LLM / Agentic (`ASI01`-`ASI10`) & MCP (`MCP01`-`MCP10`)

- [ ] Separate instructions from data; untrusted content never drives tool calls
- [ ] Break the **Lethal Trifecta** (untrusted input + sensitive data + external egress/exec) with deterministic gates or human confirmation
- [ ] Enforce least-privilege tool scopes; pin MCP schemas against rug pulls

### 8. Unicode, BiDi & Invisible Tag Injection (UTS #39 / UTS #55)

- [ ] Reject/strip Unicode Tags (`U+E0000`-`U+E007F`), BiDi overrides (`U+202A`-`U+202E`, `U+2066`-`U+2069`), zero-width invisibles, and raw ANSI escapes

### 9. Sensitive Data Exposure & Rate Limiting

- [ ] Redact secrets/PII from logs; generic errors only (`reference.md#8-sensitive-data-exposure`)
- [ ] Enforce per-IP and per-user rate limits, stricter on auth and costly routes

### 10. Dependency & Supply-Chain Security

- [ ] Commit lockfiles and pin CI actions to full 40-char commit SHAs
- [ ] Clean scans: `govulncheck`, `cargo audit`, `cargo deny`, `uvx pip-audit`, `bun audit`, `gitleaks`, `zizmor`

## Security Testing & Pre-Deployment Gate

Cover AuthZ, input validation, path/SSRF boundaries, and rate limits with negative tests (`reference.md#security-testing`). Re-verify all 10 categories before deploy.
