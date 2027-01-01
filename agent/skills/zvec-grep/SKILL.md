---
name: zvec-grep
description: Use zg (zvec-grep) for semantic, exact, and call-graph code search, and zvec for local vector indexing instead of ad-hoc grep.
---

# zvec-grep / zvec

`zg` is the zvec-grep CLI. It is exposed as the Pi `zvec_grep` extension tool and as the shared `zvec-grep` MCP server in agy, Pi, and Claude Code (tools `zvec_grep_search`, `zvec_grep_rg`, `zvec_grep_callers`, `zvec_grep_callees`, `zvec_grep_index`, `zvec_grep_index_status`, `zvec_grep_index_drop`, `zvec_grep_server_status`). `zvec` is the Python vector database package. Both are installed on hosts and in the dev/tools images.

## When to use

- Concept/semantic lookup across a repo: `zg "where auth is validated"`
- Exact symbol/text lookup: `zg --fts "AuthService"`
- Fast literal/ripgrep-compatible search: `zg --rg -F "AuthService" src`
- Call relationships: `zg --callers "AuthService"` / `zg --callees "AuthService"`
- Index management: `zg --status`, `zg --index [--graph] [--embedding local/potion-code-16m-v2]`
- Custom local vector collections in Python: `python3 -c 'import zvec; ...'`

Prefer `zg`/`zvec_grep` before broad grep when the question is semantic or spans many files. Use `trail ask` first when available for repository context and prior decisions. For Claude Code, register the shared user-scope MCP server with `claude mcp add-json --scope user zvec-grep - < agent/project/claude/zvec-grep-mcp.json` if it is not listed by `claude mcp list`.

## Usage notes

- `zg` indexes per workspace under `.zvec-grep/`. Non-interactive searches do not create an index: run `zg --index` first (add `--graph` for `--callers`/`--callees`). The first index downloads the local embedding model, so prefer cheap exact lookup (`rg`/`grep`) when semantic search is unnecessary.
- Output is plain text; use `--preview detail` for more context and `--color never` in scripts.
- Keep search scope narrow: `zg --rg ... path`, `-g '*.go'`, or `-t go`.
- Check `zg --status` before assuming an index exists; do not commit `.zvec-grep/`.
- For Python, `zvec` requires numpy. Keep embedding/model artifacts out of repositories and never send proprietary code to remote embedding providers without explicit approval (`--allow-remote` is opt-in).
