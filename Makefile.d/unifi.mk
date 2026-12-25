## UDM Pro user-asset management
## -----------------------------------------------------------------------------
## SSoT: dotfiles/unifi/{data,root}/ for user-authored assets on the UDM Pro.
## UniFi controller state (networkconf/setting/wlanconf/...) is intentionally not
## dumped — UniFi Cloud owns that side (see unifi/CONTEXT.md §7 incident log).
## The exception is unifi/controller/: hand-written, secret-free declarations of
## firewall policies, traffic matching lists and the mDNS mode, applied by
## unifi/unifictl (CONTEXT.md Q25–Q31).
##
## Single entry point: `make unifi/sync` (UNIFI_MODE selects the action).
##
## Variables (override on the command line):
##   UNIFI_MODE=apply|plan|check|status|logs|pull|test   (default apply; not MODE, install.mk owns that)
##        apply   deploy + converge + verify (file diff 0, controller plan 0, audit PASS)
##        plan    read-only preview of what apply would push / change
##        check   read-only verification only (diff, controller plan, audit)
##        status  read-only diagnostic snapshot
##        logs    tail UDM-side logs (LINES=50)
##        pull    snapshot UDM /data allowlist and /root into unifi/
##        test    unifictl unit tests (no UDM access)
##   UDM=local|udmpro     local on UDM Pro (/usr/bin/ubnt-device-info), else SSH alias
##   UDM_FALLBACK=...     LAN SSH fallback if UDM is down (default root@10.0.0.1)
##   WITH_UPDATE=1        apply: also run apt/clean-clients/tailscale restart maintenance
##   WITH_ONU=1           apply: also enforce F2886Q ONU state; plan: also show ONU plan
##   SKIP_CONTROLLER=1    skip controller (unifictl) apply and drift checks

UNIFI_DIR     := $(ROOTDIR)/unifi
UNIFI_SCRIPTS := $(UNIFI_DIR)/scripts
ifneq ($(wildcard /usr/bin/ubnt-device-info),)
UDM           ?= local
else
UDM           ?= udmpro
endif

.PHONY: unifi/help unifi/sync

## list the unifi/ targets with their inline help text
unifi/help:
	@awk '/^## / { desc = (desc == "" ? substr($$0,4) : desc " " substr($$0,4)); next } \
	      /^unifi\/[A-Za-z0-9_-]+:/ && desc != "" { \
	        name = $$1; sub(/:$$/, "", name); \
	        printf "  \033[36m%-24s\033[0m %s\n", name, desc; desc = "" } \
	      !/^## / { desc = "" }' $(ROOTDIR)/Makefile.d/unifi.mk

## the only UDM Pro target: UNIFI_MODE=apply (default, deploy+verify) | plan | check | status | logs | pull | test
unifi/sync:
	@UDM=$(UDM) UNIFI_MODE=$(or $(UNIFI_MODE),apply) $(UNIFI_SCRIPTS)/unifi-sync.sh
