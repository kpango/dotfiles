---
description: Security audit and vulnerability assessment across the codebase.
argument-hint: "[scope]"
---

# Security & Vulnerability Audit

Scope: $@

1. Scan for leaked secrets, credentials, API keys, and sensitive paths.
2. Delegate OWASP Top 10 & supply-chain audit to `security-audit` subagent.
3. Check permissions and sandbox boundaries.
4. Run `govulncheck ./...` or `cargo audit` where applicable.
5. Output structured report with exploitability assessment.
