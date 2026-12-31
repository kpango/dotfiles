#!/bin/bash
# Shared discovery: validate the complete pair before either hook changes files.
pg_tune_discover() {
    local listing c port matches version dir
    listing=$(pg_lsclusters --no-header) || return 1
    declare -gA PG_VERSIONS PG_PORTS PG_DIRS
    for c in apps main; do
        case "$c" in apps) port=5434 ;; main) port=5432 ;; esac
        matches=$(awk -v name="$c" -v port="$port" '$2 == name && $3 == port && $4 ~ /^online(,|$)/ {print $1}' <<< "$listing")
        if [[ ! $matches =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
            echo "FAIL: expected one online PostgreSQL $c cluster on port $port; versions: ${matches:-none}" >&2
            return 1
        fi
        version=$matches
        dir="/etc/postgresql/$version/$c/conf.d"
        PG_VERSIONS[$c]=$version
        PG_PORTS[$c]=$port
        PG_DIRS[$c]=$dir
    done
}

pg_tune_query() {
    runuser -u postgres -- env -i PATH="$PATH" PGCONNECT_TIMEOUT=3 psql --dbname=postgres --cluster "$1" -X -v ON_ERROR_STOP=1 -tAc "$2"
}

pg_tune_verify() {
    local result loaded
    PG_SETTINGS=
    result=$(pg_tune_query "$1" "SELECT pg_conf_load_time(), current_setting('checkpoint_timeout'), current_setting('wal_compression'), current_setting('fsync'), current_setting('full_page_writes'), current_setting('jit');") || return 1
    loaded=${result%%|*}
    PG_SETTINGS=${result#*|}
    [[ -n $loaded && $loaded != "${2:-}" ]] || return 1
    case "$PG_SETTINGS" in
        '15min|on|on|on|off'|'15min|pglz|on|on|off') return 0 ;;
        *) return 1 ;;
    esac
}
