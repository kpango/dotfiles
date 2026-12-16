.PHONY: test/harness test/dotfiles-map test/sync-verify test/repo-hygiene

## run validation harness
test/harness:
	@bash "$(ROOTDIR)/agent/scripts/test-all-harnesses.sh"

## verify every *_MAP entry in install.mk has a git-tracked src and a unique dst
test/dotfiles-map:
	@bash "$(ROOTDIR)/Makefile.d/scripts/check-dotfiles-map.sh" "$(ROOTDIR)"

## verify live agent dotfiles symlinks, regular files, and generated outputs against sync-manifest.json
test/sync-verify:
	@bash "$(ROOTDIR)/agent/scripts/sync-verify.sh"

## run repository hygiene checks (strict JSON formatting, trailing whitespace, shell strict-mode ratchet)
test/repo-hygiene:
	@bash "$(ROOTDIR)/agent/scripts/test-repo-hygiene.sh"
