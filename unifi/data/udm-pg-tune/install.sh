#!/bin/bash
# Install PostgreSQL eMMC tuning; reload only, never restart.
set -euo pipefail
D=/data/udm-pg-tune
SRC="$D/99-udm-emmc.conf"
# shellcheck source=clusters.sh
. "$D/clusters.sh"
pg_tune_discover
for c in apps main; do
    if [ ! -d "${PG_DIRS[$c]}" ]; then
        printf 'FAIL: missing PostgreSQL %s/%s conf.d: %s\n' "${PG_VERSIONS[$c]}" "$c" "${PG_DIRS[$c]}" >&2
        exit 1
    fi
done
chmod 0755 "$D/rollback.sh"

for c in apps main; do
    target="${PG_VERSIONS[$c]}/$c"
    dst="${PG_DIRS[$c]}/99-udm-emmc.conf"
    if ! cmp -s "$SRC" "$dst" 2>/dev/null; then
        install -m 0644 -o postgres -g postgres "$SRC" "$dst"
    elif pg_tune_verify "$target"; then
        continue
    fi
    # An interrupted prior apply can leave the right file but stale live settings.
    previous_load=$(pg_tune_query "$target" 'SELECT pg_conf_load_time();')
    [ -n "$previous_load" ]
    pg_ctlcluster "${PG_VERSIONS[$c]}" "$c" reload
    converged=0
    for attempt in 1 2 3 4 5; do
        if pg_tune_verify "$target" "$previous_load"; then
            converged=1
            break
        fi
        [ "$attempt" = 5 ] || sleep 1
    done
    if [ "$converged" != 1 ]; then
        echo "FAIL: PostgreSQL ${PG_VERSIONS[$c]}/$c port ${PG_PORTS[$c]} did not converge after reload; expected checkpoint_timeout=15min, wal_compression=on|pglz, fsync=on, full_page_writes=on, jit=off; observed: ${PG_SETTINGS:-SQL failed}" >&2
        exit 1
    fi
done
echo "udm-pg-tune: both clusters verified (checkpoint_timeout=15min, wal_compression=on|pglz, fsync=on, full_page_writes=on, jit=off)."
