#!/bin/bash
# Offline regression tests for spec 313a46ead9964765. No root, PostgreSQL, or UDM required.
set -euo pipefail

REPO=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
ROOT=$(mktemp -d "${TMPDIR:-/tmp}/udm-pg-tune-test.XXXXXXXX")
trap 'rm -rf -- "$ROOT"' EXIT
REAL_INSTALL=$(command -v install)
export REAL_INSTALL
mkdir -p "$ROOT/bin"

# All PostgreSQL/process-boundary commands terminate here, including su's child psql.
cat > "$ROOT/mock" <<'MOCK'
#!/bin/bash
set -euo pipefail
case ${0##*/} in
    pg_lsclusters)
        [[ $# == 1 && $1 == --no-header ]] || exit 90
        [[ ! -e $FIXTURE/ls-fail ]] || exit 89
        cat "$FIXTURE/clusters"
        ;;
    pg_ctlcluster)
        printf 'ctl %s\n' "$*" >> "$FIXTURE/calls"
        [[ $# == 3 && $3 == reload ]] || exit 91
        if [[ -f $FIXTURE/fail-reload.$2 ]]; then
            rm "$FIXTURE/fail-reload.$2"
            exit 91
        fi
        touch "$FIXTURE/reloaded.$2"
        awk -v v="$1" -v n="$2" '$1 == v && $2 == n && $4 ~ /^online(,|$)/ {found=1} END {exit !found}' "$FIXTURE/clusters"
        ;;
    install)
        printf 'install %s\n' "$*" >> "$FIXTURE/calls"
        args=()
        while (($#)); do
            case $1 in
                -o|-g|--owner|--group) shift 2 ;;
                --owner=*|--group=*) shift ;;
                *) args+=("$1"); shift ;;
            esac
        done
        n=${#args[@]}
        [[ $n -ge 2 && ${args[n-2]} == "$FIXTURE/"* && ${args[n-1]} == "$FIXTURE/etc/postgresql/"* ]] || exit 92
        "$REAL_INSTALL" "${args[@]}"
        ;;
    sleep) ;;
    su|runuser)
        while (($#)); do
            case $1 in
                -c|--command) exec /bin/bash -c "$2" ;;
                --) shift; exec "$@" ;;
                *) shift ;;
            esac
        done
        exit 93
        ;;
    psql)
        FIXTURE=${FIXTURE:-$PWD}
        port='' query='' target='' database=''
        while (($#)); do
            case $1 in
                --dbname=*) database=${1#*=}; shift ;;
                --cluster) target=$2; shift 2 ;;
                -p|--port) port=$2; shift 2 ;;
                --port=*) port=${1#*=}; shift ;;
                -c|-*c) query=$2; shift 2 ;;
                *) shift ;;
            esac
        done
        if [[ -f $FIXTURE/expected-targets ]]; then
            [[ ! -v PGHOST && ! -v PGHOSTADDR && ! -v PGPORT && ! -v PGSERVICE && ! -v PGDATABASE && ! -v PGOPTIONS && $database == postgres ]] || exit 89
            grep -qxF -- "$target" "$FIXTURE/expected-targets" || exit 90
        fi
        if [[ -n $target ]]; then
            port=$(awk -v target="$target" '$1 "/" $2 == target && $4 ~ /^online(,|$)/ {print $3}' "$FIXTURE/clusters")
        fi
        printf 'sql %s %s\n' "$port" "$query" >> "$FIXTURE/calls"
        [[ -n $port && ! -e "$FIXTURE/sql-fail" ]] || exit 94
        awk -v p="$port" '$3 == p && $4 ~ /^online(,|$)/ {found=1} END {exit !found}' "$FIXTURE/clusters" || exit 95
        [[ -f "$FIXTURE/values.$port" ]] || exit 96
        query=${query,,}
        expected="current_setting('checkpoint_timeout'), current_setting('wal_compression'), current_setting('fsync'), current_setting('full_page_writes'), current_setting('jit');"
        stamp=old
        [[ ! -e "$FIXTURE/reloaded.${target#*/}" ]] || stamp=new
        case $query in
            'select pg_conf_load_time();') printf '%s\n' "$stamp"; exit 0 ;;
            "select $expected"|"select pg_conf_load_time(), $expected") ;;
            *) exit 97 ;;
        esac
        values=$(cat "$FIXTURE/values.$port")
        if [[ -f $FIXTURE/stale.$port ]]; then
            rm "$FIXTURE/stale.$port"
            stamp=old
            values='5min|off|on|on|on'
        elif [[ $stamp == new && -f $FIXTURE/stale-healthy.$port ]]; then
            rm "$FIXTURE/stale-healthy.$port"
            stamp=old
            values='15min|pglz|on|on|off'
        fi
        if [[ $query == 'select pg_conf_load_time(), '* ]]; then
            printf '%s|%s\n' "$stamp" "$values"
        else
            printf '%s\n' "$values"
        fi
        ;;
    *) printf 'Forbidden external command: %s\n' "$0 $*" >&2; exit 99 ;;
esac
MOCK
chmod 0755 "$ROOT/mock"
for command in pg_lsclusters pg_ctlcluster install su runuser psql sleep systemctl service ssh curl wget; do
    cp "$ROOT/mock" "$ROOT/bin/$command"
done
export PATH="$ROOT/bin:$PATH"

fail() {
    printf '%s\n' "$*" >&2
    if [[ -f $FIXTURE/output ]]; then cat "$FIXTURE/output" >&2; fi
    if [[ -s $FIXTURE/calls ]]; then
        printf 'mock calls:\n' >&2
        cat "$FIXTURE/calls" >&2
    fi
    return 1
}

cluster() {
    local version=$1 name=$2 port=$3 state=$4
    mkdir -p "$FIXTURE/etc/postgresql/$version/$name/conf.d"
    printf '%s %s %s %s postgres %s/data/%s/%s %s/log/%s-%s.log\n' \
        "$version" "$name" "$port" "$state" "$FIXTURE" "$version" "$name" "$FIXTURE" "$version" "$name" >> "$FIXTURE/clusters"
}

fixture() {
    local version=$1 compression=$2 script v name dir
    FIXTURE="$ROOT/case-$((TOTAL + 1))"
    export FIXTURE
    mkdir -p "$FIXTURE/data/udm-pg-tune" "$FIXTURE/etc/postgresql"
    : > "$FIXTURE/calls"
    : > "$FIXTURE/clusters"
    for script in install.sh rollback.sh clusters.sh; do
        [[ $script != clusters.sh || -f $REPO/unifi/data/udm-pg-tune/clusters.sh ]] || continue
        # Rewrite copies, never use a production-only override or source the live script.
        sed -e "s@/data@$FIXTURE/data@g" -e "s@/etc/postgresql@$FIXTURE/etc/postgresql@g" \
            "$REPO/unifi/data/udm-pg-tune/$script" > "$FIXTURE/data/udm-pg-tune/$script"
    done
    cp "$REPO/unifi/data/udm-pg-tune/99-udm-emmc.conf" "$FIXTURE/data/udm-pg-tune/"
    for v in 14 17 18; do
        for name in apps main analytics; do
            dir="$FIXTURE/etc/postgresql/$v/$name/conf.d"
            mkdir -p "$dir"
            printf '# local %s/%s\n' "$v" "$name" > "$dir/01-local.conf"
        done
    done
    cluster "$version" apps 5434 online
    cluster "$version" main 5432 online
    if [[ $version == 18 ]]; then
        cluster 14 apps 5434 down
        cluster 14 main 5432 down
    fi
    cluster 18 analytics 5440 online
    # Version 17 has stale directories, but is intentionally absent from discovery.
    printf '15min|%s|on|on|off\n' "$compression" > "$FIXTURE/values.5434"
    cp "$FIXTURE/values.5434" "$FIXTURE/values.5432"
}

invoke() {
    STATUS=0
    (cd "$FIXTURE" && bash "$FIXTURE/data/udm-pg-tune/$1.sh") > "$FIXTURE/output" 2>&1 || STATUS=$?
}

expect_status() {
    if [[ $1 == success ]]; then
        [[ $STATUS == 0 ]] || fail "expected success, got exit $STATUS"
    else
        [[ $STATUS != 0 ]] || fail 'expected nonzero exit, got success'
    fi
}

# Relative paths and checksums detect additions, deletions, or content changes.
snapshot() {
    (cd "$FIXTURE/etc/postgresql" && find . -print | LC_ALL=C sort && find . -type f -exec cksum {} + | LC_ALL=C sort)
}

expect_reloads() {
    local version=$1
    printf 'ctl %s apps reload\nctl %s main reload\n' "$version" "$version" > "$FIXTURE/expected-reloads"
    grep '^ctl ' "$FIXTURE/calls" | LC_ALL=C sort > "$FIXTURE/reloads" || :
    cmp -s "$FIXTURE/expected-reloads" "$FIXTURE/reloads" || fail "expected exactly apps/main reload for PostgreSQL $version (never restart); calls: $(cat "$FIXTURE/calls")"
}

expect_queries() {
    local port
    for port in 5434 5432; do
        grep -q "^sql $port " "$FIXTURE/calls" || fail "no SQL verification for port $port"
    done
}

conflicting_connections() {
    cluster 19 other 5432 online
    printf '%s\n' '18/apps' '18/main' > "$FIXTURE/expected-targets"
    export PGHOST=/nonexistent PGHOSTADDR=192.0.2.1 PGPORT=5540 PGSERVICE=other
    export PGDATABASE="host=192.0.2.1 dbname=other" PGOPTIONS="-c jit=off"
}

install_ok() {
    local version=$1 compression=$2 status=${3:-online} name path
    fixture "$version" "$compression"
    if [[ $status == same-port ]]; then
        conflicting_connections
    else
        sed -i "s/^$version main 5432 online /$version main 5432 $status /" "$FIXTURE/clusters"
    fi
    invoke install
    expect_status success
    for name in apps main; do
        path="$FIXTURE/etc/postgresql/$version/$name/conf.d/99-udm-emmc.conf"
        cmp -s "$FIXTURE/data/udm-pg-tune/99-udm-emmc.conf" "$path" || fail "actual drop-in missing or incorrect: $version/$name"
        [[ $(stat -c %a "$path") == 644 ]] || fail "drop-in mode is not 0644: $version/$name"
    done
    expect_reloads "$version"
    expect_queries
    [[ $(find "$FIXTURE/etc/postgresql" -name 99-udm-emmc.conf | wc -l) == 2 ]] || fail 'install wrote to an unrelated/stopped/stale cluster'
    # A converged install verifies settings again, but must not reload unchanged files.
    : > "$FIXTURE/calls"
    invoke install
    expect_status success
    ! grep -qE '^(ctl|install) ' "$FIXTURE/calls" || fail 'second install rewrote/reloaded unchanged drop-ins'
    expect_queries
}

reload_converges() {
    fixture 18 pglz
    touch "$FIXTURE/stale.5434"
    invoke install
    expect_status success
    expect_reloads 18
    [[ $(grep -ci '^sql 5434 .*current_setting' "$FIXTURE/calls") == 2 ]] || fail 'installer did not retry after an asynchronous reload'
}

reload_rejects_stale_success() {
    fixture 18 pglz
    touch "$FIXTURE/stale-healthy.5434"
    printf '15min|pglz|off|on|off\n' > "$FIXTURE/values.5434"
    invoke install
    expect_status failure
    [[ $(grep -ci '^sql 5434 .*current_setting' "$FIXTURE/calls") -gt 1 ]] || fail 'installer did not wait for the new configuration to load'
}

rollback_ok() {
    local version=$1 v name path
    fixture "$version" on
    for v in 9.6 14 17 18; do
        for name in apps main analytics; do
            mkdir -p "$FIXTURE/etc/postgresql/$v/$name/conf.d"
            printf '# managed %s/%s\n' "$v" "$name" > "$FIXTURE/etc/postgresql/$v/$name/conf.d/99-udm-emmc.conf"
        done
    done
    printf "# unrelated backup\n" > "$FIXTURE/etc/postgresql/$version/apps/conf.d/99-udm-emmc.conf.rollback"
    cp -R "$FIXTURE/etc/postgresql" "$FIXTURE/expected"
    for name in apps main; do rm "$FIXTURE/expected/$version/$name/conf.d/99-udm-emmc.conf"; done
    invoke rollback
    expect_status success
    diff -r "$FIXTURE/expected" "$FIXTURE/etc/postgresql" || fail 'rollback changed files outside selected managed drop-ins'
    expect_reloads "$version"
    : > "$FIXTURE/calls"
    invoke rollback
    expect_status success
    diff -r "$FIXTURE/expected" "$FIXTURE/etc/postgresql" || fail 'repeated rollback changed unrelated files'
    expect_reloads "$version"
}

rollback_retry() {
    fixture 18 pglz
    local path name
    for name in apps main; do
        path="$FIXTURE/etc/postgresql/18/$name/conf.d/99-udm-emmc.conf"
        cp "$FIXTURE/data/udm-pg-tune/99-udm-emmc.conf" "$path"
    done
    touch "$FIXTURE/fail-reload.apps"
    invoke rollback
    expect_status failure
    expect_reloads 18
    [[ ! -e $FIXTURE/etc/postgresql/18/main/conf.d/99-udm-emmc.conf ]] || fail 'main drop-in was not removed after apps reload failed'
    : > "$FIXTURE/calls"
    invoke rollback
    expect_status success
    expect_reloads 18
}

rollback_interrupted() {
    fixture 18 pglz
    invoke rollback
    expect_status success
    expect_reloads 18
    ! grep -q '^sql ' "$FIXTURE/calls" || fail 'rollback depended on SQL visibility of the removed file'
}

missing_conf_dir() {
    local action=$1 dir
    fixture 18 pglz
    dir="$FIXTURE/etc/postgresql/18/main/conf.d"
    rm -- "$dir/01-local.conf"
    rmdir -- "$dir"
    invoke "$action"
    if [[ $action == rollback ]]; then
        expect_status success
        expect_reloads 18
    else
        expect_status failure
        ! grep -qE '^(ctl|install) ' "$FIXTURE/calls" || fail 'install mutated before validating both conf.d directories'
    fi
}

invalid_pair() {
    local action=$1 scenario=$2
    fixture 18 pglz
    case $scenario in
        missing-apps) sed -i '/^18 apps /d' "$FIXTURE/clusters" ;;
        missing-main) sed -i '/^18 main /d' "$FIXTURE/clusters" ;;
        stopped) sed -i 's/ online / down /g' "$FIXTURE/clusters" ;;
        ambiguous-apps) cluster 19 apps 5434 online ;;
        ambiguous-main) cluster 19 main 5432 online ;;
        wrong-port) sed -i 's/^18 main 5432 /18 main 5540 /' "$FIXTURE/clusters" ;;
    esac
    # Seed drop-ins so rollback cannot accidentally pass by having nothing to remove.
    find "$FIXTURE/etc/postgresql" -type d -name conf.d -exec sh -c 'for d do printf "# sentinel\n" > "$d/99-udm-emmc.conf"; done' _ {} +
    snapshot > "$FIXTURE/before"
    invoke "$action"
    expect_status failure
    snapshot > "$FIXTURE/after"
    cmp -s "$FIXTURE/before" "$FIXTURE/after" || fail 'invalid cluster pair mutated PostgreSQL configuration before failing'
    ! grep -qE '^(ctl|install) ' "$FIXTURE/calls" || fail 'invalid cluster pair installed/reloaded before failing'
}

# Use 14 here so a failure cannot be caused just by failure to discover version 18.
invalid_value() {
    local setting=$1 tuple=$2
    fixture 14 on
    printf '%s\n' "$tuple" > "$FIXTURE/values.5434"
    invoke install
    expect_status failure
    grep -q "^sql 5434 .*current_setting('$setting')" "$FIXTURE/calls" || fail "installer did not query the mismatching setting: $setting"
}

sql_failure() {
    fixture 14 on
    touch "$FIXTURE/sql-fail"
    invoke install
    expect_status failure
    grep -q '^sql ' "$FIXTURE/calls" || fail 'SQL failure case never reached SQL verification'
}

# Extract only the PostgreSQL loop, not the rest of the on-box/network audit.
audit_case() {
    local tuple=$1 expected=$2 scenario=${3:-normal} port
    fixture 18 pglz
    for port in 5434 5432; do printf '%s\n' "$tuple" > "$FIXTURE/values.$port"; done
    case $scenario in
        wrong-name) sed -i 's/^18 main 5432 online /18 other 5432 online /' "$FIXTURE/clusters" ;;
        ambiguous) cluster 19 main 5432 online ;;
        same-port)
            conflicting_connections
            ;;
        recovery) sed -i 's/^18 main 5432 online /18 main 5432 online,recovery /' "$FIXTURE/clusters" ;;
        listing-failure) touch "$FIXTURE/ls-fail" ;;
    esac
    cat > "$FIXTURE/audit" <<'AUDIT'
#!/bin/bash
set -u
FAILS=0
chk() { shift; if ! "$@"; then FAILS=$((FAILS + 1)); fi; }
AUDIT
    awk '/^for p in 5434 5432; do$/ {copy=1} copy {print} copy && /^done$/ {exit}' \
        "$REPO/unifi/scripts/udm-audit.sh" > "$FIXTURE/audit-pg"
    [[ -s $FIXTURE/audit-pg ]] || fail 'PostgreSQL audit loop moved; update extraction rather than running the whole audit'
    cat "$FIXTURE/audit-pg" >> "$FIXTURE/audit"
    # shellcheck disable=SC2016  # Evaluated by the generated audit script.
    printf '\nexit "$((FAILS > 0))"\n' >> "$FIXTURE/audit"
    STATUS=0
    (cd "$FIXTURE" && bash "$FIXTURE/audit") > "$FIXTURE/output" 2>&1 || STATUS=$?
    expect_status "$expected"
    case $scenario in
        wrong-name|ambiguous)
            grep -q '^sql 5434 ' "$FIXTURE/calls" || fail 'valid apps cluster was not checked'
            ! grep -q '^sql 5432 ' "$FIXTURE/calls" || fail 'audit queried a port with no unique expected cluster'
            ;;
        listing-failure) ! grep -q '^sql ' "$FIXTURE/calls" || fail 'audit queried despite discovery failure' ;;
        *) expect_queries ;;
    esac
    ! grep -qE '^(ctl|install) ' "$FIXTURE/calls" || fail 'audit mutated PostgreSQL'
}

TOTAL=0
FAILED=0
run() {
    local label=$1 status
    shift
    # Do not put the test function in an if-condition: that disables errexit inside it.
    set +e
    (set -e; "$@") > "$ROOT/result" 2>&1
    status=$?
    set -e
    TOTAL=$((TOTAL + 1))
    if ((status == 0)); then
        printf 'PASS %s\n' "$label"
    else
        FAILED=$((FAILED + 1))
        printf 'FAIL %s\n' "$label"
        cat "$ROOT/result"
    fi
}

run 'install: PostgreSQL 18 on, ignore stopped 14 and stale directories' install_ok 18 on
run 'install: PostgreSQL 18 SHOW wal_compression=pglz' install_ok 18 pglz
run 'install: legacy PostgreSQL 14 SHOW wal_compression=on' install_ok 14 on
run 'install accepts online,recovery cluster status' install_ok 18 pglz online,recovery
run 'install pins both named clusters despite same-port and environment conflicts' install_ok 18 pglz same-port
run 'install retries while reload is still taking effect' reload_converges
run 'install rejects a stale successful probe after reload' reload_rejects_stale_success
run 'rollback: PostgreSQL 18, preserve unrelated/stopped/stale files' rollback_ok 18
run 'rollback reloads when a conf.d directory is absent' missing_conf_dir rollback
run 'install fails before changes if a conf.d directory is absent' missing_conf_dir install
run 'rollback retries failed reload' rollback_retry
run 'rollback recovers when interrupted after removing the file' rollback_interrupted
run 'rollback accepts a dotted major version' rollback_ok 9.6
run 'rollback: legacy PostgreSQL 14, preserve unrelated/stale files' rollback_ok 14
for action in install rollback; do
    for scenario in missing-apps missing-main stopped ambiguous-apps ambiguous-main wrong-port; do
        run "$action: $scenario fails before writing" invalid_pair "$action" "$scenario"
    done
done
run 'install rejects checkpoint_timeout mismatch' invalid_value checkpoint_timeout '5min|on|on|on|off'
run 'install rejects wal_compression mismatch' invalid_value wal_compression '15min|off|on|on|off'
run 'install rejects fsync=off' invalid_value fsync '15min|on|off|on|off'
run 'install rejects full_page_writes=off' invalid_value full_page_writes '15min|on|on|off|off'
run 'install rejects jit=on' invalid_value jit '15min|on|on|on|on'
run 'install rejects SQL command failure' sql_failure
run 'audit accepts legacy on tuple' audit_case '15min|on|on|on|off' success
run 'audit accepts PostgreSQL 18 pglz tuple' audit_case '15min|pglz|on|on|off' success
run 'audit rejects a different cluster on port 5432' audit_case '15min|pglz|on|on|off' failure wrong-name
run 'audit pins both named clusters despite same-port and environment conflicts' audit_case '15min|pglz|on|on|off' success same-port
run 'audit rejects ambiguous cluster metadata' audit_case '15min|pglz|on|on|off' failure ambiguous
run 'audit accepts online,recovery metadata' audit_case '15min|pglz|on|on|off' success recovery
run 'audit rejects cluster discovery failure' audit_case '15min|pglz|on|on|off' failure listing-failure
run 'audit rejects checkpoint_timeout mismatch' audit_case '5min|on|on|on|off' failure
run 'audit rejects wal_compression=off' audit_case '15min|off|on|on|off' failure
run 'audit rejects fsync=off' audit_case '15min|on|off|on|off' failure
run 'audit rejects full_page_writes=off' audit_case '15min|on|on|off|off' failure
run 'audit rejects jit=on' audit_case '15min|on|on|on|on' failure
printf '\n%d tests, %d failures\n' "$TOTAL" "$FAILED"
((FAILED == 0))
