#!/bin/bash
# Remove only the managed drop-in from the discovered online cluster pair.
set -euo pipefail
# shellcheck source=clusters.sh
. /data/udm-pg-tune/clusters.sh
pg_tune_discover
failed=0
for c in apps main; do
    dst="${PG_DIRS[$c]}/99-udm-emmc.conf"
    if ! rm -f -- "$dst"; then
        printf 'FAIL: could not remove PostgreSQL %s/%s drop-in\n' "${PG_VERSIONS[$c]}" "$c" >&2
        failed=1
        continue
    fi
    # Reload even if the drop-in is gone: a prior rollback may have stopped before reload.
    if ! pg_ctlcluster "${PG_VERSIONS[$c]}" "$c" reload; then
        printf 'FAIL: could not reload PostgreSQL %s/%s\n' "${PG_VERSIONS[$c]}" "$c" >&2
        failed=1
    fi
done
[ "$failed" = 0 ] || exit "$failed"
echo "udm-pg-tune: rolled back to cluster defaults and reloaded."
