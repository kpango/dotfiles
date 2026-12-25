#!/usr/bin/env bash
# リリース前の強制検証。詳細ログは隔離された一時ディレクトリに書き、標準出力には要約のみ返す。
# usage: verify.sh [--] [repo-root]  (省略時はカレントの git root)
set -uo pipefail

SELF_DIR="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source-path=SCRIPTDIR
# shellcheck source=../../swarm-implement/scripts/swarm-common-lib.sh
. "$SELF_DIR/../../swarm-implement/scripts/swarm-common-lib.sh"

usage() {
  printf 'usage: verify.sh [--] [repo-root]\n' >&2
}

end_opts=false
pos_args=()
for arg in "$@"; do
  if ! $end_opts; then
    case "$arg" in
      --) end_opts=true; continue ;;
      -h|--help) usage; exit 0 ;;
      -*)
        printf 'ERROR: unknown option: %s\n' "$arg" >&2
        usage
        exit 2
        ;;
    esac
  fi
  pos_args+=("$arg")
done

if [ "${#pos_args[@]}" -gt 1 ]; then
  printf 'ERROR: expected at most 1 positional argument, got %d\n' "${#pos_args[@]}" >&2
  usage
  exit 2
fi

if ! command -v git >/dev/null 2>&1; then
  printf 'ERROR: required tool missing: git\n' >&2
  exit 1
fi
if ! command -v timeout >/dev/null 2>&1; then
  printf 'ERROR: required tool missing: timeout\n' >&2
  exit 1
fi

is_pos_int() {
  local val="$1" max_digits="$2"
  local LC_ALL=C
  [[ "$val" =~ ^[1-9][0-9]*$ ]] && (( ${#val} <= max_digits ))
}

step_timeout="${SWARM_VERIFY_TIMEOUT:-1800}"
kill_after="${SWARM_VERIFY_KILL_AFTER:-30}"
if ! is_pos_int "$step_timeout" 6; then
  printf 'ERROR: invalid SWARM_VERIFY_TIMEOUT=%s\n' "$step_timeout" >&2
  exit 2
fi
if ! is_pos_int "$kill_after" 4; then
  printf 'ERROR: invalid SWARM_VERIFY_KILL_AFTER=%s\n' "$kill_after" >&2
  exit 2
fi

if [ "${#pos_args[@]}" -eq 1 ]; then
  root="${pos_args[0]}"
else
  root="$(swarm_repo_root 2>/dev/null || true)"
fi

if [ -z "$root" ] || [ ! -d "$root" ]; then
  printf 'ERROR: repo root does not exist or is not a directory: %s\n' "${root:-<empty>}" >&2
  exit 1
fi
if ! root="$(CDPATH='' cd -P -- "$root" 2>/dev/null && pwd -P)"; then
  printf 'ERROR: failed to canonicalize repo root: %s\n' "$root" >&2
  exit 1
fi

if [ "$(git -C "$root" rev-parse --is-inside-work-tree 2>/dev/null || true)" != "true" ]; then
  printf 'ERROR: not inside a git worktree: %s\n' "$root" >&2
  exit 1
fi

git_common_dir="$(git -C "$root" rev-parse --git-common-dir 2>/dev/null || true)"
if [ -z "$git_common_dir" ]; then
  printf 'ERROR: failed to resolve git common dir for: %s\n' "$root" >&2
  exit 1
fi
case "$git_common_dir" in
  /*) ;;
  *) git_common_dir="$root/$git_common_dir" ;;
esac
if ! git_common_dir="$(CDPATH='' cd -P -- "$git_common_dir" 2>/dev/null && pwd -P)"; then
  printf 'ERROR: failed to canonicalize git common dir: %s\n' "$git_common_dir" >&2
  exit 1
fi
is_bare="$(git -C "$root" rev-parse --is-bare-repository 2>/dev/null || true)"
if [ "$is_bare" = "true" ]; then
  canonical_root="$git_common_dir"
else
  canonical_root="$(dirname -- "$git_common_dir")"
fi

repo_kind=""
case "$canonical_root" in
  */vdaas/vald) repo_kind="vald" ;;
  */Atrae/wevox-common-backends-prototype) repo_kind="wevox" ;;
  */kpango/dotfiles) repo_kind="dotfiles" ;;
  */vdaas/ArcFlare) repo_kind="arcflare" ;;
  *)
    printf 'unknown repo: %s (canonical: %s) — 検証セットが未定義。人間に確認せよ\n' "$root" "$canonical_root" >&2
    exit 1
    ;;
esac

is_safe_private_dir() {
  local d="$1" expected_uid="$2" info="" uid="" perm=""
  local LC_ALL=C
  case "$d" in
    /*) ;;
    *) return 1 ;;
  esac
  [ ! -L "$d" ] && [ -d "$d" ] && [ -r "$d" ] && [ -w "$d" ] && [ -x "$d" ] || return 1
  command -v stat >/dev/null 2>&1 || return 1
  if info="$(stat -c '%u %a' -- "$d" 2>/dev/null)" && [ -n "$info" ]; then
    :
  elif info="$(stat -f '%u %Lp' -- "$d" 2>/dev/null)" && [ -n "$info" ]; then
    :
  else
    return 1
  fi
  IFS=' ' read -r uid perm <<< "$info"
  [[ "$uid" =~ ^[0-9]+$ ]] && [[ "$perm" =~ ^[0-7]{3,4}$ ]] || return 1
  [ "$uid" = "$expected_uid" ] || return 1
  (( (8#$perm & 8#077) == 0 ))
}

is_valid_session_id() {
  local s="$1"
  local LC_ALL=C
  [ "$s" != "." ] && [ "$s" != ".." ] && [[ "$s" =~ ^[A-Za-z0-9_.-]{1,64}$ ]]
}

my_uid="$(id -u)"
run_dir=""
if [ -n "${XDG_RUNTIME_DIR:-}" ] && is_safe_private_dir "$XDG_RUNTIME_DIR" "$my_uid"; then
  base_dir="${XDG_RUNTIME_DIR%/}/swarm-verify"
  if [ ! -e "$base_dir" ] && [ ! -L "$base_dir" ]; then
    (umask 077 && mkdir -p -- "$base_dir") 2>/dev/null || true
  fi
  if is_safe_private_dir "$base_dir" "$my_uid"; then
    sid="${CLAUDE_CODE_SESSION_ID:-}"
    if [ -n "$sid" ] && is_valid_session_id "$sid"; then
      sess_dir="$base_dir/$sid"
      if [ ! -e "$sess_dir" ] && [ ! -L "$sess_dir" ]; then
        (umask 077 && mkdir -p -- "$sess_dir") 2>/dev/null || true
      fi
      if is_safe_private_dir "$sess_dir" "$my_uid"; then
        base_dir="$sess_dir"
      fi
    fi
    run_dir="$(umask 077 && mktemp -d "$base_dir/run.XXXXXX" 2>/dev/null || true)"
  fi
fi

if [ -z "$run_dir" ] || ! is_safe_private_dir "$run_dir" "$my_uid"; then
  tmp_base="${TMPDIR:-/tmp}"
  tmp_base="${tmp_base%/}"
  [ -n "$tmp_base" ] || tmp_base="/tmp"
  if ! run_dir="$(umask 077 && mktemp -d "$tmp_base/swarm-verify.XXXXXX")"; then
    printf 'ERROR: failed to create secure temporary directory\n' >&2
    exit 1
  fi
fi

if ! log="$(umask 077 && mktemp "$run_dir/swarm-verify.XXXXXX.log")"; then
  printf 'ERROR: failed to create verification log file\n' >&2
  exit 1
fi
if [ -z "$log" ] || [ -L "$log" ] || [ ! -f "$log" ]; then
  printf 'ERROR: verification log file is invalid: %s\n' "${log:-<empty>}" >&2
  exit 1
fi

fail=0
allow_missing_tools="${SWARM_VERIFY_ALLOW_MISSING_TOOLS:-0}"

py_env_clean=(
  env
  -u PYTHONPATH
  -u PYTHONHOME
  -u PYTHONSTARTUP
  -u PYTHONINSPECT
  -u PYTHONUSERBASE
  -u LD_PRELOAD
  -u LD_LIBRARY_PATH
  python3 -I -B
)

sanitize_excerpt() {
  if command -v python3 >/dev/null 2>&1; then
    "${py_env_clean[@]}" -c '
import re, sys
data = sys.stdin.buffer.read().decode("utf-8", "replace")
data = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", data)
data = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", data)
data = re.sub(r"\x1b[@-Z\\-_]", "", data)
data = re.sub(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]", "", data)
sys.stdout.write(data)
'
  else
    LC_ALL=C tr -cd '\11\12\40-\176'
  fi
}

require_tool() {
  local tool="$1" desc="$2"
  if command -v "$tool" >/dev/null 2>&1; then
    return 0
  fi
  if [ "$allow_missing_tools" = "1" ]; then
    printf '== %s: SKIP (%s missing; allowed by SWARM_VERIFY_ALLOW_MISSING_TOOLS=1)\n' "$desc" "$tool"
    return 1
  fi
  printf '== %s\n   FAIL: required tool missing: %s\n' "$desc" "$tool"
  fail=1
  return 1
}

run() {
  local desc="$1"; shift
  local step_log rc=0
  printf '== %s\n' "$desc"
  if ! step_log="$(umask 077 && mktemp "$run_dir/step.XXXXXX.log")"; then
    printf '   FAIL: cannot create step log for %s\n' "$desc" >&2
    fail=1
    return 1
  fi
  if (CDPATH='' cd -P -- "$root" && timeout -k "$kill_after" -- "$step_timeout" "$@") >"$step_log" 2>&1; then
    rc=0
  else
    rc=$?
  fi
  {
    printf '===== %s (rc=%d) =====\n' "$desc" "$rc"
    cat -- "$step_log"
    printf '\n'
  } >>"$log"
  if [ "$rc" -eq 0 ]; then
    printf '   OK\n'
  else
    local reason=""
    case "$rc" in
      124) reason="TIMEOUT (SIGTERM after ${step_timeout}s)" ;;
      137) reason="TIMEOUT/SIGKILL (reaped after ${step_timeout}s+${kill_after}s)" ;;
      125) reason="TIMEOUT_LAUNCHER_ERROR (rc=125)" ;;
      126) reason="NOT_EXECUTABLE (rc=126)" ;;
      127) reason="COMMAND_NOT_FOUND (rc=127)" ;;
      *)   reason="exit $rc" ;;
    esac
    printf '   FAIL [%s]: %s (log: %s)\n' "$reason" "$desc" "$log"
    printf -- '---- last 40 lines (sanitized) ----\n'
    tail -n 40 -- "$step_log" | sanitize_excerpt
    fail=1
  fi
  rm -f -- "$step_log"
}

# 全リポジトリ共通: fail-closed git 整合性検査（未解決マージ・衝突マーカー・任意 clean-tree）
if require_tool python3 "git integrity check"; then
  run "git integrity check" "${py_env_clean[@]}" -c '
import os, subprocess, sys

root = sys.argv[1]
require_clean = os.environ.get("SWARM_VERIFY_REQUIRE_CLEAN", "0") == "1"
errors = []

for marker in ("MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"):
    p = subprocess.check_output(["git", "-C", root, "rev-parse", "--git-path", marker], text=True).strip()
    full = p if os.path.isabs(p) else os.path.join(root, p)
    if os.path.exists(full):
        errors.append(f"IN_PROGRESS_GIT_OP: {marker} exists ({full})")

raw = subprocess.check_output(["git", "-C", root, "status", "--porcelain=v1", "-z"])
entries = raw.split(b"\0")
unmerged_codes = {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}
i = 0
while i < len(entries):
    ent = entries[i]
    i += 1
    if not ent:
        continue
    if len(ent) < 3:
        errors.append(f"MALFORMED_STATUS_ENTRY: {ent!r}")
        continue
    xy = ent[:2].decode("ascii", "replace")
    path = ent[3:].decode("utf-8", "replace")
    if "R" in xy or "C" in xy:
        i += 1
    if xy in unmerged_codes:
        errors.append(f"UNMERGED: {xy} {path}")
    elif require_clean:
        errors.append(f"DIRTY: {xy} {path}")

for args, label in ((["diff", "--check"], "git diff --check"), (["diff", "--cached", "--check"], "git diff --cached --check")):
    proc = subprocess.run(["git", "-C", root, *args], capture_output=True, text=True)
    if proc.returncode != 0:
        detail = (proc.stdout + proc.stderr).strip()
        errors.append(f"{label} failed (rc={proc.returncode}):\n{detail}")

if errors:
    for err in errors:
        print(err, file=sys.stderr)
    sys.exit(1)
' "$root"
fi

# 全リポジトリ共通: 非シンボリックリンク・値秘匿のシークレット/認証情報スキャン
if require_tool python3 "secret & credential scan"; then
  run "secret & credential scan (non-symlink)" "${py_env_clean[@]}" -c '
import os, re, stat, subprocess, sys

root = sys.argv[1]
raw = subprocess.check_output(["git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"])
paths = [p.decode("utf-8", "surrogateescape") for p in raw.split(b"\0") if p]

SAFE_ENV = {".env.example", ".env.sample", ".env.template"}
PROHIBITED_EXACT = {".credentials.json", ".env", "id_rsa", "id_ed25519"}
PROHIBITED_EXT = (".pem", ".key", ".p12", ".pfx")
MAX_BYTES = 2 * 1024 * 1024

RULES = [
    ("PEM_PRIVATE_KEY", re.compile(r"-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----")),
    ("AWS_ACCESS_KEY_ID", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("GITHUB_TOKEN", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b")),
    ("ANTHROPIC_API_KEY", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b")),
    ("OPENAI_API_KEY", re.compile(r"\bsk-proj-[A-Za-z0-9_-]{20,}\b")),
    ("SLACK_TOKEN", re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b")),
    ("GCP_API_KEY", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
]

def is_test_file(rel):
    b = os.path.basename(rel)
    return (
        b.endswith(".test.ts")
        or b.endswith(".test.js")
        or b.endswith("_test.go")
        or (b.startswith("test-") and b.endswith(".sh"))
        or (b.startswith("test_") and b.endswith(".py"))
    )

findings = []
for rel in paths:
    b = os.path.basename(rel)
    bl = b.lower()
    if bl in PROHIBITED_EXACT or (bl.startswith(".env.") and bl not in SAFE_ENV) or bl.endswith(PROHIBITED_EXT):
        findings.append(f"{rel}:0 [PROHIBITED_CREDENTIAL_FILE]")
    if is_test_file(rel):
        continue
    full = os.path.join(root, rel)
    try:
        fd = os.open(full, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        continue
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            continue
        chunks = []
        rem = MAX_BYTES
        while rem > 0:
            chunk = os.read(fd, min(65536, rem))
            if not chunk:
                break
            chunks.append(chunk)
            rem -= len(chunk)
        data = b"".join(chunks)
    finally:
        os.close(fd)
    if b"\x00" in data:
        continue
    text = data.decode("utf-8", "replace")
    for lineno, line in enumerate(text.splitlines(), 1):
        for rule_id, pattern in RULES:
            if pattern.search(line):
                findings.append(f"{rel}:{lineno} [{rule_id}]")

if findings:
    for item in findings:
        print(item, file=sys.stderr)
    sys.exit(1)
' "$root"
fi

case "$repo_kind" in
  vald)
    # Makefile 構造は不可侵 — 既存ターゲットのみ使用
    run "make test/pkg"      make test/pkg
    run "make test/internal" make test/internal
    ;;
  wevox)
    # 既存 make 構造を尊重する(vald ケースと同方針)。
    # lint.mk の `ci: format/go/check vet lint proto/lint test` がリポジトリ正準のマージ前検証セット
    # (Makefile.d/format.mk 新設に伴い fmt/check → format/go/check へ統合、2026-08-13)。
    run "make format/go/check" make format/go/check
    run "make vet"        make vet
    run "make proto/lint" make proto/lint
    run "make test"       make test
    run "make lint"       make lint
    ;;
  arcflare)
    # ISA benchmark launcher: 決定論的ユニットテスト（ホスト非依存・ベンチ実行なし）。
    # 本体 (src/include/CMake/tests) は変更対象外のため CTest は対象外。
    if require_tool python3 "ArcFlare bench launcher tests"; then
      run "ArcFlare bench launcher unit tests" python3 -B -m unittest discover -s scripts -p test_bench_isa.py
    fi
    if require_tool actionlint "ArcFlare workflow lint"; then
      run "ArcFlare workflow lint" actionlint -color=false
    fi
    ;;
  dotfiles)
    if require_tool python3 "JSON validity"; then
      run "JSON validity" bash -c '
        set -uo pipefail
        root="$1"
        find -P "$root" \( -name .git -o -name node_modules \) -prune -o -type f -name "*.json" -print0 |
          env -u PYTHONPATH -u PYTHONHOME -u PYTHONSTARTUP -u PYTHONINSPECT -u PYTHONUSERBASE -u LD_PRELOAD -u LD_LIBRARY_PATH \
            python3 -I -B -c '\''
import json, os, stat, sys
bad = 0
for raw in sys.stdin.buffer.read().split(b"\0"):
    if not raw:
        continue
    path = os.fsdecode(raw)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as e:
        print(f"FAIL: JSON unreadable: {path}: {e}", file=sys.stderr)
        bad += 1
        continue
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            continue
        with os.fdopen(fd, "rb", closefd=False) as f:
            data = f.read()
        json.loads(data.decode("utf-8"))
    except Exception as e:
        print(f"FAIL: JSON invalid: {path}: {e}", file=sys.stderr)
        bad += 1
    finally:
        os.close(fd)
sys.exit(1 if bad else 0)
'\''
      ' _ "$root"
    fi

    if require_tool hadolint "hadolint (.hadolint.yaml respected)"; then
      run "hadolint (.hadolint.yaml respected)" bash -c '
        set -uo pipefail
        root="$1"
        cfg=()
        if [ ! -L "$root/.hadolint.yaml" ] && [ -f "$root/.hadolint.yaml" ]; then
          cfg=(--config "$root/.hadolint.yaml")
        fi
        find -P "$root" \( -name .git -o -name node_modules \) -prune -o -type f \( -name "*.Dockerfile" -o -name "Dockerfile" \) -print0 | {
          bad=0
          while IFS= read -r -d "" f; do
            [ ! -L "$f" ] && [ -f "$f" ] || continue
            if ! hadolint "${cfg[@]}" -- "$f"; then
              printf "FAIL: hadolint: %s\n" "$f" >&2
              bad=1
            fi
          done
          exit "$bad"
        }
      ' _ "$root"
    fi

    if require_tool zsh "zsh syntax"; then
      run "zsh syntax" bash -c '
        set -uo pipefail
        root="$1"
        bad=0
        for f in "$root/zshrc" "$root/zshenv"; do
          [ ! -L "$f" ] && [ -f "$f" ] || continue
          if ! zsh --no-rcs -n -- "$f"; then
            printf "FAIL: zsh -n: %s\n" "$f" >&2
            bad=1
          fi
        done
        # *.zwc は zcompile 済みバイトコードで zsh -n では構文解析できない (偽陽性)。
        # ソースの *.zsh は引き続き全件検査対象。
        if [ ! -L "$root/zsh" ] && [ -d "$root/zsh" ]; then
          if ! find -P "$root/zsh" -type f -not -name "*.zwc" -print0 | {
            zbad=0
            while IFS= read -r -d "" f; do
              [ ! -L "$f" ] && [ -f "$f" ] || continue
              if ! zsh --no-rcs -n -- "$f"; then
                printf "FAIL: zsh -n: %s\n" "$f" >&2
                zbad=1
              fi
            done
            exit "$zbad"
          }; then
            bad=1
          fi
        fi
        exit "$bad"
      ' _ "$root"
    fi

    refresh_script="$root/agent/skills/_swarm-common/refresh-index.sh"
    if [ -L "$refresh_script" ] || [ ! -f "$refresh_script" ] || [ ! -r "$refresh_script" ]; then
      printf '== CORE.md index sync (refresh-index.sh --check)\n   FAIL: required script missing or non-regular: %s\n' "$refresh_script"
      fail=1
    else
      run "CORE.md index sync (refresh-index.sh --check)" bash -- "$refresh_script" --check
    fi

    if require_tool shellcheck "shellcheck (agent/skills)"; then
      run "shellcheck (agent/skills)" bash -c '
        set -uo pipefail
        root="$1"
        if [ -L "$root/agent/skills" ] || [ ! -d "$root/agent/skills" ]; then
          printf "FAIL: missing directory: %s/agent/skills\n" "$root" >&2
          exit 1
        fi
        find -P "$root/agent/skills" -type f -name "*.sh" -not -name "test-*.sh" -print0 | {
          files=()
          while IFS= read -r -d "" f; do
            files+=("$f")
          done
          if [ "${#files[@]}" -eq 0 ]; then
            printf "FAIL: no skill scripts found under %s/agent/skills\n" "$root" >&2
            exit 1
          fi
          shellcheck -x -P SCRIPTDIR -S warning -- "${files[@]}"
        }
      ' _ "$root"
    fi

    # Pi ホスト能力表明 (hashline / session_before_fork / agent_before_settle / registerVirtualModel 等) と
    # リポジトリ設定・拡張の一致を検証する。ホスト未導入時はスクリプト自身が SKIP で exit 0。
    host_test="$root/agent/scripts/test-host-capabilities.sh"
    if [ -L "$host_test" ] || [ ! -f "$host_test" ] || [ ! -r "$host_test" ]; then
      printf '== host capabilities (Pi)\n   FAIL: required test missing or non-regular: %s\n' "$host_test"
      fail=1
    else
      run "host capabilities (Pi)" bash -- "$host_test"
    fi

    # swarm スクリプトの全回帰テスト (14 スクリプト)。
    # 各テストは HOME/registry/fixture を mktemp へ隔離するため実カウンタ・grant・ログを汚さない。
    # パスは agent/skills（正典）。旧 claude/skills は 2026-09-03 の SSoT 集約で廃止済み。
    for t in \
      "$root/agent/skills/_swarm-common/test-common.sh" \
      "$root/agent/skills/swarm-implement/scripts/test-fable-guard.sh" \
      "$root/agent/skills/swarm-implement/scripts/test-fable-gate.sh" \
      "$root/agent/skills/swarm-implement/scripts/test-parallel-gate.sh" \
      "$root/agent/skills/swarm-implement/scripts/test-stats-record.sh" \
      "$root/agent/skills/swarm-implement/scripts/test-write-scope-gate.sh" \
      "$root/agent/skills/swarm-loop/scripts/test-nesting-guards.sh" \
      "$root/agent/skills/swarm-loop/scripts/test-loop-status.sh" \
      "$root/agent/skills/swarm-loop/scripts/test-self-improve-register.sh" \
      "$root/agent/skills/swarm-graph/scripts/test-graph-compile.sh" \
      "$root/agent/skills/swarm-meta/scripts/test-harness-guard.sh" \
      "$root/agent/skills/swarm-meta/scripts/test-harness-record-retention.sh" \
      "$root/agent/skills/swarm-meta/scripts/test-harness-select-regression.sh" \
      "$root/agent/skills/swarm-relay/scripts/test-relay-protocol.sh"; do
      if [ -L "$t" ] || [ ! -f "$t" ] || [ ! -r "$t" ]; then
        printf '== swarm tests: %s\n   FAIL: required test missing or non-regular: %s\n' "$(basename -- "$t")" "$t"
        fail=1
      else
        run "swarm tests: $(basename -- "$t")" bash -- "$t"
      fi
    done

    # trail: 変更 diff と .trail/learnings/ の衝突検査（決定論的・$0・LLM 不要）。
    # Trail 未導入の環境は hook/skill と同じく fail-open とし、SKIP を明示する。
    if command -v trail >/dev/null 2>&1; then
      run "trail check (learnings conflict)" trail check
    else
      printf '== trail check: SKIP (trail not installed)\n'
    fi

    # Harness² (arXiv:2610.14224): 決定論的オフライン検証（Security Monotonicity Gate /
    # Training+Hold-Out probe / EXPERIENCE 冪等性）。sandbox 不可の環境では fail-closed 経路
    # 自体を検証するため、スクリプトが rc=2 を返すのは仕様（テスト内で判定される）。
    h2_test="$root/agent/scripts/test-harness2-offline.sh"
    if [ -L "$h2_test" ] || [ ! -f "$h2_test" ] || [ ! -r "$h2_test" ]; then
      printf '== harness2 offline (security monotonicity gate)\n   FAIL: required test missing or non-regular: %s\n' "$h2_test"
      fail=1
    else
      run "harness2 offline (security monotonicity gate)" bash -- "$h2_test"
    fi
    ;;
esac

if [ "$fail" -ne 0 ]; then
  printf 'VERIFY FAILED (log: %s)\n' "$log"
  exit 1
fi
printf 'ALL CHECKS PASSED (log: %s)\n' "$log"
