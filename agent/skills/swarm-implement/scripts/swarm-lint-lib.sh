#!/usr/bin/env bash
# swarm系hookが共有するlint呼び出し・grant消費ロジックの単一ソース。
# write-scope-lib.sh・flock-guard-lib.sh・agents-log-lib.sh と同じ「hookからsourceする」慣行。
# 以下4関数は元々複数のagent/hooks/claude/(旧claude/hooks/)配下のhookファイルに独立コピーされて
# いたロジックを統合したもの(重複実装は片方だけ修正され食い違うバグを生むため):
#
# - grant_consume(2026-09-03統合): swarm-fable-gate.sh・swarm-write-scope-gate.sh で一字一句同一の
#   grant消費ループ(TTL失効チェック+mvによる原子的消費)が独立実装されていた。
# - swarm_lint_dockerfile / swarm_lint_go_package(2026-09-03新設、2026-09-04配線): swarm-post-edit-
#   lint.sh(PostToolUse、1ファイル単位で即block)・swarm-stop-verify.sh(Stop、セッション全体を
#   バッチ収集して報告)で hadolint呼び出し・golangci-lintのbuild-tag再試行ロジックが20行超ほぼ
#   同一のまま重複していた。呼び出し側の「即exit 2する」か「エラーを蓄積して後でまとめて報告する」
#   かという制御フロー自体は意図的に異なる(PreToolUse即時フィードバック vs Stop時のバッチ検証)
#   ため、本libは「lintツールを安全に呼び出し、出力とexit codeを返す」ところまでに留め、判定・
#   メッセージ整形・ログ記録は呼び出し側の責務として残す。新設時点(2026-09-03)ではgrant_consume()
#   の配線のみに留まり、この2関数自体はどこからも呼ばれていなかった — 2026-09-04の
#   claude-hooks-full-agent-consolidationミッションで実際に配線した。
# - swarm_lint_is_vald_repo(2026-09-04統合): swarm-post-edit-lint.sh・swarm-stop-verify.sh で
#   一字一句同一のgo.modモジュール名判定grepが重複していた。ディレクトリ名の部分一致では別名
#   クローン時にサイレントに検証が無効化されるため、go.modのモジュール名で判定する。

if [ "${_SWARM_LINT_LIB_LOADED:-0}" = "1" ]; then
    return 0 2>/dev/null || exit 0
fi
_SWARM_LINT_LIB_LOADED=1

# swarm_lint_is_vald_repo <root>
# rootのgo.modがvdaas/valdモジュールか判定する(0=vald、1=非vald/go.mod無し)。
swarm_lint_is_vald_repo() {
    local root="${1:-}"
    [ -n "$root" ] && [ ! -L "$root/go.mod" ] && [ -f "$root/go.mod" ] || return 1
    grep -qm1 -- '^module github\.com/vdaas/vald$' "$root/go.mod" </dev/null 2>/dev/null
}

# swarm_lint_dockerfile <file> <root>
# hadolintをrootの.hadolint.yaml(あれば)で実行する。出力をstdoutへ、exit codeをそのまま返す
# (0=pass)。hadolint未インストール時は何もチェックせず0を返す(fail-open、既存2実装と同じ方針)。
swarm_lint_dockerfile() {
    local file="${1:-}" root="${2:-}"
    command -v hadolint >/dev/null 2>&1 || return 0
    [ -n "$file" ] && [ ! -L "$file" ] && [ -f "$file" ] || return 1
    local cfg=()
    if [ -n "$root" ] && [ ! -L "$root/.hadolint.yaml" ] && [ -f "$root/.hadolint.yaml" ]; then
        cfg=(--config "$root/.hadolint.yaml")
    fi
    if command -v timeout >/dev/null 2>&1; then
        timeout -k 5 60 hadolint "${cfg[@]}" -- "$file" </dev/null 2>&1
    else
        hadolint "${cfg[@]}" -- "$file" </dev/null 2>&1
    fi
}

# swarm_lint_go_package <pkg_dir> <root> <timeout_seconds> [extra_golangci_flags...]
# golangci-lintを実行する。"build constraints exclude all Go files"エラー(//go:buildタグ
# ガード付きパッケージがタグ無しでは全ファイル除外される既知の挙動)を検出した場合、パッケージ内の
# //go:buildタグを抽出して1回だけ再実行する。golangci-lint未インストール・vald以外のリポジトリ
# (呼び出し側でgo.modのモジュール名判定を先に行う想定)では呼び出し側が本関数自体を呼ばない設計
# (fail-openの判定自体は呼び出し側に残す — 本関数は「vald配下のGoパッケージをlintする」ことだけに
# 責務を絞る)。出力をstdoutへ、exit code(124=timeoutを含む)をそのまま返す。
swarm_lint_go_package() {
    [ "$#" -ge 3 ] || return 1
    local pkg_dir="${1:-}" root="${2:-}" timeout_seconds="${3:-}"
    shift 3
    local extra_flags=("$@")
    [ -n "$pkg_dir" ] && [ -n "$root" ] || return 1
    [ ! -L "$root" ] && [ -d "$root" ] || return 1
    [ ! -L "$pkg_dir" ] && [ -d "$pkg_dir" ] || return 1
    local LC_ALL=C
    if [[ ! "$timeout_seconds" =~ ^[0-9]+$ ]] || [ "${#timeout_seconds}" -gt 9 ] || (( 10#$timeout_seconds < 1 )); then
        return 1
    fi
    timeout_seconds=$(( 10#$timeout_seconds ))

    local rel out rc tags
    rel=$(realpath --relative-to="$root" -- "$pkg_dir" 2>/dev/null) || return 1
    case "$rel" in
        ""|..|../*|/*) return 1 ;;
    esac

    rc=0
    if command -v timeout >/dev/null 2>&1; then
        out=$(CDPATH='' cd -P -- "$root" && timeout -k 5 "$timeout_seconds" golangci-lint run "${extra_flags[@]}" -- "./$rel/" </dev/null 2>&1) || rc=$?
    else
        out=$(CDPATH='' cd -P -- "$root" && golangci-lint run "${extra_flags[@]}" -- "./$rel/" </dev/null 2>&1) || rc=$?
    fi

    if [ "$rc" -ne 0 ] && [[ "$out" == *"build constraints exclude all Go files"* ]]; then
        local go_files=() f
        for f in "$pkg_dir"/*.go; do
            [ ! -L "$f" ] && [ -f "$f" ] || continue
            case "$f" in
                /*|./*) go_files+=("$f") ;;
                *) go_files+=("./$f") ;;
            esac
        done
        tags=""
        if [ "${#go_files[@]}" -gt 0 ]; then
            tags=$(awk -- '
                /^\/\/go:build[[:space:]]/ {
                    expr = $0
                    sub(/^\/\/go:build[[:space:]]+/, "", expr)
                    sub(/\/\/.*$/, "", expr)
                    gsub(/!\([^)]*\)/, " ", expr)
                    gsub(/![A-Za-z0-9_]+/, " ", expr)
                    gsub(/(&&|\|\||[()])/, " ", expr)
                    n = split(expr, parts, /[[:space:]]+/)
                    for (i = 1; i <= n; i++) {
                        t = parts[i]
                        if (t ~ /^[A-Za-z0-9_]+$/) {
                            seen[t] = 1
                        }
                    }
                }
                END {
                    first = 1
                    for (t in seen) {
                        if (!first) printf ","
                        printf "%s", t
                        first = 0
                    }
                }
            ' "${go_files[@]}" </dev/null 2>/dev/null) || tags=""
        fi
        if [ -n "$tags" ] && [[ "$tags" =~ ^[A-Za-z0-9_,]+$ ]]; then
            if [[ "$tags" == *,* ]]; then
                tags=$(printf '%s\n' "${tags//,/$'\n'}" | LC_ALL=C sort -u | paste -sd, -) || tags=""
            fi
        fi
        if [ -n "$tags" ] && [[ "$tags" =~ ^[A-Za-z0-9_,]+$ ]]; then
            rc=0
            if command -v timeout >/dev/null 2>&1; then
                out=$(CDPATH='' cd -P -- "$root" && timeout -k 5 "$timeout_seconds" golangci-lint run --build-tags="$tags" "${extra_flags[@]}" -- "./$rel/" </dev/null 2>&1) || rc=$?
            else
                out=$(CDPATH='' cd -P -- "$root" && golangci-lint run --build-tags="$tags" "${extra_flags[@]}" -- "./$rel/" </dev/null 2>&1) || rc=$?
            fi
        fi
    fi
    printf '%s' "$out"
    return "$rc"
}

# grant_consume <grants_dir> <ttl_seconds> <match_key>
# <grants_dir>内のgrantファイル(命名規則: <epoch_nanos>-<key>、budget-guard.shが発行)を走査し、
# TTLを超過したものは無条件に削除する(機会主義的クリーンアップ、対象keyを問わない)。
# <match_key>に一致する最初の(=最も古い、ファイル名の辞書順=時刻順のため)非失効grantを
# mvによる原子的消費(一時名は.consuming.<pid>.<rand>.<rand>、並行スポーンでの二重消費を防ぐ)で1件取得する。
# 消費成功時は消費したgrantファイルのbasenameをstdoutへ出力しreturn 0、
# 一致するgrantが無ければ何も出力せずreturn 1。
grant_consume() {
    local grants_dir="${1:-}" ttl="${2:-}" match_key="${3:-}"
    [ -n "$grants_dir" ] && [ ! -L "$grants_dir" ] && [ -d "$grants_dir" ] || return 1
    local LC_ALL=C
    if [[ ! "$ttl" =~ ^[0-9]+$ ]] || [ "${#ttl}" -gt 10 ]; then
        return 1
    fi
    ttl=$(( 10#$ttl ))
    [ -n "$match_key" ] || return 1

    local now="${EPOCHSECONDS:-}"
    if [[ ! "$now" =~ ^[0-9]+$ ]]; then
        now=$(date +%s 2>/dev/null) || return 1
    fi
    now=$(( 10#$now ))

    local my_uid="${EUID:-}"
    if [[ ! "$my_uid" =~ ^[0-9]+$ ]]; then
        my_uid=$(id -u 2>/dev/null) || return 1
    fi

    local gf base st mt nlink fuid fn_prefix fn_epoch gkey tmp
    for gf in "$grants_dir"/*; do
        base="${gf##*/}"
        case "$base" in
            ""|.*) continue ;;
        esac
        [ ! -L "$gf" ] && [ -f "$gf" ] || continue

        st=$(stat -c '%Y %h %u' -- "$gf" 2>/dev/null || stat -f '%m %l %u' -- "$gf" 2>/dev/null) || continue
        mt="${st%% *}"
        st="${st#* }"
        nlink="${st%% *}"
        fuid="${st#* }"
        if [[ ! "$mt" =~ ^[0-9]+$ ]] || [[ ! "$nlink" =~ ^[0-9]+$ ]] || [[ ! "$fuid" =~ ^[0-9]+$ ]]; then
            continue
        fi
        mt=$(( 10#$mt ))
        nlink=$(( 10#$nlink ))
        fuid=$(( 10#$fuid ))
        if [ "$nlink" -ne 1 ] || [ "$fuid" -ne "$my_uid" ]; then
            continue
        fi

        fn_epoch=0
        if [[ "$base" == *-* ]]; then
            fn_prefix="${base%%-*}"
            if [[ "$fn_prefix" =~ ^[0-9]+$ ]]; then
                if [ "${#fn_prefix}" -ge 16 ]; then
                    fn_epoch="${fn_prefix%?????????}"
                elif [ "${#fn_prefix}" -ge 13 ]; then
                    fn_epoch="${fn_prefix%???}"
                elif [ "${#fn_prefix}" -ge 10 ]; then
                    fn_epoch="$fn_prefix"
                fi
                if [[ "$fn_epoch" =~ ^[0-9]+$ ]] && [ "${#fn_epoch}" -le 12 ]; then
                    fn_epoch=$(( 10#$fn_epoch ))
                else
                    fn_epoch=0
                fi
            fi
        fi

        if (( (now - mt) > ttl )) \
            || (( fn_epoch > 0 && (now - fn_epoch) > ttl )) \
            || (( mt > now + 5 )) \
            || (( fn_epoch > 0 && fn_epoch > now + 5 )); then
            rm -f -- "$gf" 2>/dev/null || true
            continue
        fi

        if [[ "$base" != *-* ]]; then
            continue
        fi
        gkey="${base#*-}"
        [ "$gkey" = "$match_key" ] || continue

        tmp="$grants_dir/.consuming.${BASHPID:-$$}.${RANDOM}.${RANDOM}"
        if mv -T -- "$gf" "$tmp" 2>/dev/null || { [ ! -d "$tmp" ] && [ -f "$gf" ] && mv -f -- "$gf" "$tmp" 2>/dev/null; }; then
            printf '%s\n' "$base"
            rm -f -- "$tmp" 2>/dev/null || true
            return 0
        fi
    done
    return 1
}

_swarm_lint_run_python() {
    local timeout_sec="$1" py_code="$2" file="$3"
    local LC_ALL=C
    if [[ ! "$timeout_sec" =~ ^[0-9]+$ ]] || [ "${#timeout_sec}" -gt 9 ] || (( 10#$timeout_sec < 1 )); then
        return 1
    fi
    timeout_sec=$(( 10#$timeout_sec ))
    [ -n "$file" ] && [ ! -L "$file" ] && [ -f "$file" ] || return 1
    command -v python3 >/dev/null 2>&1 || return 0
    local env_cmd=(
        env
        -u PYTHONPATH
        -u PYTHONHOME
        -u PYTHONSTARTUP
        -u PYTHONINSPECT
        -u PYTHONUSERBASE
        -u PYTHONWARNINGS
        -u PYTHONDEBUG
        -u LD_PRELOAD
        -u LD_LIBRARY_PATH
        -u BASH_ENV
        -u ENV
        python3 -I -B -c "$py_code" "$file"
    )
    if command -v timeout >/dev/null 2>&1; then
        timeout -k 5 "$timeout_sec" "${env_cmd[@]}" </dev/null 2>&1
    else
        "${env_cmd[@]}" </dev/null 2>&1
    fi
}

# swarm_lint_json_file <file> [timeout=10]
# O_NOFOLLOW + fstat(S_ISREG) + <=2MiB で JSON 構文を検証する(C55 caller向け)。
swarm_lint_json_file() {
    local file="${1:-}" timeout_sec="${2:-10}"
    local py_code='
import io, json, os, stat, sys
MAX = 2 * 1024 * 1024
path = sys.argv[1]
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
fd = -1
try:
    fd = os.open(path, flags)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        sys.stderr.write(f"not a regular file: {path}\n")
        sys.exit(1)
    if st.st_size > MAX:
        sys.stderr.write(f"file exceeds 2MiB limit: {path}\n")
        sys.exit(1)
    chunks = []
    total = 0
    while True:
        buf = os.read(fd, 65536)
        if not buf:
            break
        total += len(buf)
        if total > MAX:
            sys.stderr.write(f"file exceeds 2MiB limit: {path}\n")
            sys.exit(1)
        chunks.append(buf)
    raw = b"".join(chunks)
    json.load(io.BytesIO(raw))
except (OSError, UnicodeDecodeError, ValueError) as exc:
    sys.stderr.write(f"{path}: {exc}\n")
    sys.exit(1)
finally:
    if fd >= 0:
        os.close(fd)
'
    _swarm_lint_run_python "$timeout_sec" "$py_code" "$file"
}

# swarm_lint_python_file <file> [timeout=10]
# O_NOFOLLOW + fstat(S_ISREG) + <=2MiB で Python 構文を読取専用 compile() 検証する(__pycache__ 書込ゼロ)。
swarm_lint_python_file() {
    local file="${1:-}" timeout_sec="${2:-10}"
    local py_code='
import os, stat, sys
MAX = 2 * 1024 * 1024
path = sys.argv[1]
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
fd = -1
try:
    fd = os.open(path, flags)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        sys.stderr.write(f"not a regular file: {path}\n")
        sys.exit(1)
    if st.st_size > MAX:
        sys.stderr.write(f"file exceeds 2MiB limit: {path}\n")
        sys.exit(1)
    chunks = []
    total = 0
    while True:
        buf = os.read(fd, 65536)
        if not buf:
            break
        total += len(buf)
        if total > MAX:
            sys.stderr.write(f"file exceeds 2MiB limit: {path}\n")
            sys.exit(1)
        chunks.append(buf)
    raw = b"".join(chunks)
    compile(raw, path, "exec", dont_inherit=True)
except (OSError, SyntaxError, ValueError) as exc:
    sys.stderr.write(f"{path}: {exc}\n")
    sys.exit(1)
finally:
    if fd >= 0:
        os.close(fd)
'
    _swarm_lint_run_python "$timeout_sec" "$py_code" "$file"
}
