#!/usr/bin/env bash
# Antigravity PostToolUse Lint & Syntax Verifier
set -euo pipefail

if ! command -v python3 &>/dev/null; then
    printf '{}\n'
    exit 0
fi

run_py() {
    if command -v timeout &>/dev/null; then
        env -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u GCONV_PATH \
            -u DYLD_INSERT_LIBRARIES -u DYLD_LIBRARY_PATH \
            -u PYTHONPATH -u PYTHONSTARTUP -u PYTHONHOME \
            -u PYTHONINSPECT -u PYTHONUSERBASE -u PYTHONEXECUTABLE \
            timeout -k 1 12 python3 -I -B "$@"
    else
        env -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u GCONV_PATH \
            -u DYLD_INSERT_LIBRARIES -u DYLD_LIBRARY_PATH \
            -u PYTHONPATH -u PYTHONSTARTUP -u PYTHONHOME \
            -u PYTHONINSPECT -u PYTHONUSERBASE -u PYTHONEXECUTABLE \
            python3 -I -B "$@"
    fi
}

trap 'printf "{}\n"; exit 0' INT TERM HUP
rc=0
set +e
run_py -c '
import ast, json, os, re, shutil, stat, subprocess, sys

MAX_STDIN_BYTES = 1024 * 1024
MAX_DATA_BYTES = 1024 * 1024
MAX_CODE_BYTES = 2 * 1024 * 1024
MAX_MSG_CHARS = 500

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]")
CTL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")
BIDI_TAG_RE = re.compile(r"[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\U000e0000-\U000e007f]")

def sanitize_msg(msg: str) -> str:
    msg = ANSI_RE.sub("", msg)
    msg = BIDI_TAG_RE.sub("", msg)
    msg = CTL_RE.sub(" ", msg)
    msg = " ".join(msg.split())
    return msg[:MAX_MSG_CHARS]

def emit_and_exit(obj: dict) -> None:
    print(json.dumps(obj))
    sys.exit(0)

try:
    if hasattr(sys.stdin, "buffer") and sys.stdin.buffer is not None:
        raw = sys.stdin.buffer.read(MAX_STDIN_BYTES + 1)
    else:
        raw = sys.stdin.read(MAX_STDIN_BYTES + 1).encode("utf-8")
except Exception:
    emit_and_exit({})

if len(raw) > MAX_STDIN_BYTES or not raw.strip():
    emit_and_exit({})

try:
    data = json.loads(raw.decode("utf-8"))
except Exception:
    emit_and_exit({})

if not isinstance(data, dict):
    emit_and_exit({})

tool_call = data.get("toolCall")
if tool_call is not None and not isinstance(tool_call, dict):
    emit_and_exit({})
tool_call = tool_call if isinstance(tool_call, dict) else {}

tool_name = tool_call.get("name") if "name" in tool_call and tool_call.get("name") is not None else data.get("tool_name")
if not isinstance(tool_name, str):
    emit_and_exit({})

if tool_name not in ("write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file"):
    emit_and_exit({})

if "args" in tool_call and tool_call.get("args") is not None:
    args = tool_call.get("args")
elif "tool_input" in data and data.get("tool_input") is not None:
    args = data.get("tool_input")
else:
    args = {}
if not isinstance(args, dict):
    emit_and_exit({})

target = args.get("TargetFile")
if target is None or target == "":
    target = args.get("file_path")
if not isinstance(target, str) or not target or "\x00" in target:
    emit_and_exit({})

try:
    st = os.lstat(target)
except OSError:
    emit_and_exit({})

if not stat.S_ISREG(st.st_mode):
    emit_and_exit({})

def read_regular_bounded(path: str, max_bytes: int):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = -1
    try:
        fd = os.open(path, flags)
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode) or fst.st_size > max_bytes:
            return None
        with os.fdopen(fd, "rb") as fp:
            fd = -1
            content = fp.read(max_bytes + 1)
        if len(content) > max_bytes:
            return None
        return content
    except OSError:
        return None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass

err_msg = None

# 1. Go file formatting & syntax check
if target.endswith(".go"):
    if st.st_size <= MAX_CODE_BYTES:
        gofmt = shutil.which("gofmt")
        if gofmt:
            try:
                res = subprocess.run(
                    [gofmt, "-s", "-w", "--", target],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    text=True,
                    timeout=5,
                )
                if res.returncode != 0 and res.stderr:
                    err_msg = f"gofmt error in {os.path.basename(target)}: {res.stderr.strip()}"
            except (OSError, subprocess.TimeoutExpired):
                pass

# 2. Python syntax check
elif target.endswith(".py"):
    raw_py = read_regular_bounded(target, MAX_CODE_BYTES)
    if raw_py is not None:
        try:
            ast.parse(raw_py, filename=os.path.basename(target))
        except SyntaxError as exc:
            err_msg = f"Python syntax error in {os.path.basename(target)}: line {exc.lineno}: {exc.msg}"
        except Exception:
            pass

# 3. JSON syntax check
elif target.endswith(".json"):
    raw_json = read_regular_bounded(target, MAX_DATA_BYTES)
    if raw_json is not None:
        try:
            json.loads(raw_json.decode("utf-8"))
        except Exception as exc:
            err_msg = f"JSON syntax error in {os.path.basename(target)}: {exc}"

# 4. Shell syntax check
elif target.endswith(".sh") or target.endswith(".bash"):
    if st.st_size <= MAX_CODE_BYTES:
        try:
            res = subprocess.run(
                ["bash", "-n", "--", target],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                timeout=5,
            )
            if res.returncode != 0 and res.stderr:
                err_msg = f"Shell syntax error in {os.path.basename(target)}: {res.stderr.strip()}"
        except (OSError, subprocess.TimeoutExpired):
            pass

# 5. YAML syntax check (claude/hooks/post-write.shとの対象拡張子superset化、2026-09-03)
elif target.endswith(".yaml") or target.endswith(".yml"):
    raw_yaml = read_regular_bounded(target, MAX_DATA_BYTES)
    if raw_yaml is not None:
        try:
            import yaml
        except ImportError:
            yaml = None
        if yaml is not None:
            try:
                yaml.safe_load(raw_yaml.decode("utf-8"))
            except Exception as exc:
                err_msg = f"YAML syntax error in {os.path.basename(target)}: {exc}"

# 6. TOML syntax check
elif target.endswith(".toml"):
    raw_toml = read_regular_bounded(target, MAX_DATA_BYTES)
    if raw_toml is not None:
        try:
            import tomllib
        except ImportError:
            tomllib = None
        if tomllib is not None:
            try:
                tomllib.loads(raw_toml.decode("utf-8"))
            except Exception as exc:
                err_msg = f"TOML syntax error in {os.path.basename(target)}: {exc}"

# Makefileの構文チェックは意図的に実装しない: `make -n`(dry-run)はGNU Makeの`$(shell ...)`/`!=`を
# パース(変数展開)時に評価するため、`-n`は実行を抑制しない。書き込まれたMakefile次第で
# 確認なしの任意コマンド実行プリミティブになる(2026-09-03 security-audit指摘、HIGH、実機PoCで
# `make -n -f`実行だけで`$(shell touch PWNED_MARKER)`が実際に走ることを確認済み)。安全な
# dry-run手段がGNU Make自体に存在しないため、チェックそのものを削除する(claude/hooks/
# post-write.shの同パターンも同時に削除済み)。

if err_msg:
    clean = sanitize_msg(err_msg)
    if clean:
        emit_and_exit({"systemMessage": clean})

emit_and_exit({})
'
rc=$?
set -e
trap - INT TERM HUP

if [[ "$rc" -ne 0 ]]; then
    printf '{}\n'
fi
exit 0
