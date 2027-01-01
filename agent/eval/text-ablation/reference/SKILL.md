---
name: makefile-patterns
description: Use when adding or modifying targets in this repo's Makefile or Makefile.d modules.
---

# Makefile patterns

- Read the root `Makefile` and the relevant `Makefile.d/*.mk` module first. Add targets to the owning module rather than creating a parallel entry point.
- Recipe lines require a literal tab. Declare non-file targets as `.PHONY`; a `%` pattern listed in `.PHONY` does not make its matching targets phony.
- Reuse existing variables and module conventions instead of duplicating install or symlink logic.
- Verify with the target's existing tests. `make -n` is not a fully safe dry run: recursive `$(MAKE)` recipe lines can still execute, so use an isolated checkout for install-related verification.
