#!/usr/bin/env python3
"""rule_engine.py を各ツールのシム(agent/hooks/{claude,agy}/*.sh・agent/hooks/pi/*.ts)から
呼び出すためのCLI/インプロセス共通エントリポイント。

stdinで正規化済みJSONを受け取り、stdoutへ正規化済みの決定JSONを1行で返す。exit codeは常に0
(判定結果はstdoutのJSONで表現し、シム側がツール固有のexit code/JSON形式へ変換する)。
Python製hookからは `dispatch(req)` を直接呼び出して同一判定をインプロセスで実行できる。

入力(stdinのJSON、"family"で分岐):
  security_shell:  {family, command, cwd, rules_file, resolve_command_target}
  security_write:  {family, file_path, cwd, home, rules_file}
  write_scope:     {family, file_path, cwd, home, rules_file}  (Tier B, fail-closed — 他familyと違いrules_file欠落時もblock)
  vald_law1:        {family, file_path, vald_rules_file}
  vald_law2:        {family, command, cwd, vald_rules_file, scope_mode, workspaces?}
  vald_law345:      {family, file_path, content, vald_rules_file, scope_mode, cwd?, workspaces?}

出力(stdoutのJSON、1行):
  {"decision": "allow"|"ask"|"block", "reason": "...", "matches": [...]}
  security_shell はtier別に "block_matches"/"ask_matches" のIDリストも含める(シム側が
  claudeの「block全件→ask全件」評価順序を再現できるようにするため)。

旧 memory_context family は Phase 1 で supermemory.sh とともに完全撤去済み(各ハーネスは
ネイティブメモリ / MEMORY.md 経由でコンテキストを読み込む)。
"""
from __future__ import annotations

import json
import os
import re as _re_mod
import struct
import sys

_HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, _HERE)
import rule_engine as re_  # noqa: E402

# --- decide_daemon.py (Unix ソケット常駐デーモン) への fast path クライアント --------------
# 不変条件: デーモンの有無・故障・偽物で hook の判定(decision と reason)は変わらない。
#   * デーモンは要求ごとに fork した子プロセスで評価する。子はクライアントの cwd(os.getcwd())へ chdir し、
#     環境変数をクライアントの os.environ へ丸ごと置換してから decide.dispatch() を呼ぶ。つまり
#     cwd・環境・相対パス・`git -C` を呼び出しプロセスの文脈で in-process と同じに解決する。
#     deadline を超えた子は SIGKILL され、その結果は絶対に採用しない({"ok": false} -> in-process へ)。
#   * 子が再現できない要求(未知キー・非 str の値・/proc /dev/fd /dev/std* を指す/経由するパス文字列)は
#     デーモンへ送らず in-process dispatch() で評価する(_process_relative_path)。
#   * デーモン不在・無応答・不正応答・タイムアウト・身元/コード署名の不一致は全て in-process へ
#     フォールバックする(判定は必ず行う。エラーを allow に変換することはない)。
#   * 接続先が正規のデーモンであることを、要求を送る前に /proc で確認する(_identity_ok)。
# in-process(fail-open)との違い(意図した仕様 D2): デーモンは一度ロードに成功したルール JSON /
#   コードが後で壊れた(再ロード失敗)場合に decision "block" を返す(fail-closed)。in-process は壊れた
#   ルールファイルを読むと各 handler の既定(多くは allow=fail-open、write_scope のみ block)に従う。
#   デーモンの方が安全側に倒れる差で、壊れたルールを直せば(stat が変われば)自動復旧する。
#   一度も正常ロードしていないルール、およびデーモンを使わない場合は in-process と同一挙動。
# 限界(正直に): 同一 uid の攻撃者は自プロセスの argv(/proc/<pid>/cmdline)を書き換えられるため、
# cmdline/exe/cgroup 検査は「偶発的な偽物・古いデーモン・別 repo のデーモン」を弾くもので、
# 同一 uid の悪意あるプロセスに対する完全な防御ではない(同一 uid は hook 自身も改変できる信頼境界内)。
# クライアントが別 mount namespace(コンテナ等)から同じソケットへ繋ぐ構成は対象外。
# 既定ではデーモンを使わない(実測で CLI 直呼びより速くならなかった。`agent/scripts/bench/run-agent-bench.sh --hooks --quick`
# 2026-11-20: CLI 直呼び p50 30.4ms、デーモン経由 p50 34.0ms。常駐プロセス・身元検査・systemd unit の複雑さに見合う利益が無い)。
# AGENT_DECIDE_DAEMON=1 を明示した場合だけ fast path を試す。
# AGENT_DECIDE_NO_DAEMON=1 は AGENT_DECIDE_DAEMON=1 より優先する kill switch(子プロセスへそのまま継承される)。
# AGENT_DECIDE_ALLOW_UNMANAGED=1 は systemd 管理外(テスト・手動起動)のデーモンを許す(cgroup 検査のみ緩和)。
# AGENT_DECIDE_DAEMON_SCRIPT は期待する decide_daemon.py のパス(テスト用。通常は本ファイルと同じ dir)。

MAX_REQ_BYTES = 4 * 1024 * 1024
MAX_RESP_BYTES = 8 * 1024 * 1024
MAX_RULES_FILE_BYTES = 16 * 1024 * 1024
MAX_JSON_DEPTH = 64
DEFAULT_TIMEOUT_S = 1.0
_VALID_DECISIONS = ("allow", "ask", "block")
CODE_FILES = ("rule_engine.py", "decide.py", "decide_daemon.py")
_STR_KEYS = {"family", "command", "cwd", "rules_file", "harness", "file_path", "home", "vald_rules_file",
             "scope_mode", "content"}
_PATH_KEYS = ("file_path", "cwd", "rules_file", "vald_rules_file", "home")
# 子プロセスが再現できない「呼び出しプロセス固有」のパス(fd 番号・他 pid・/proc 経由)。
_PROC_MARKERS = ("/proc/", "/dev/fd", "/dev/stdin", "/dev/stdout", "/dev/stderr")
# NUL / BiDi overrides & isolates / Unicode TAG block (preserves \n, \r, \t, U+200D ZWJ, U+00A0 NBSP, CJK IVS)
_FORBIDDEN_CHARS_RE = _re_mod.compile(r"[\x00\u202a-\u202e\u2066-\u2069\U000e0000-\U000e007f]")
# Invisible format characters stripped for dual-check command evaluation (parity with Pi BASH_INVISIBLE_RE + Hangul fillers)
_CMD_INVISIBLE_RE = _re_mod.compile(
    r"[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u2060-\u2064\u206a-\u206f\u3164\ufeff\uffa0]"
)


def code_signature(directory: str | os.PathLike[str] | None = None, frozen: dict | None = None) -> str:
    """rule_engine.py / decide.py / decide_daemon.py の内容ハッシュ(クライアントは常にディスクから計算)。
    frozen={name: sha256hex} を渡すと、そのファイルはディスクを読まずその値を使う(デーモンが
    decide_daemon.py の起動時ハッシュを固定するため。ディスク上で編集されると不一致になる)。"""
    import hashlib
    d = os.fspath(directory) if directory is not None else _HERE
    h = hashlib.sha256()
    for name in CODE_FILES:
        digest = (frozen or {}).get(name)
        if not digest:
            with open(os.path.join(d, name), "rb") as f:
                digest = hashlib.sha256(f.read()).hexdigest()
        h.update(f"{name}:{digest}\n".encode())
    return h.hexdigest()


def sock_path() -> str:
    p = os.environ.get("AGENT_DECIDE_SOCK")
    if p:
        return p
    d = os.environ.get("XDG_RUNTIME_DIR") or f"/tmp/uid-{os.getuid()}"
    return os.path.join(d, "agent-decide.sock")


def client_timeout() -> float:
    try:
        ms = float(os.environ.get("AGENT_DECIDE_TIMEOUT_MS", ""))
        if ms > 0:
            return ms / 1000.0
    except ValueError:
        pass
    return DEFAULT_TIMEOUT_S


def _is_process_relative(p: str) -> bool:
    return p == "/proc" or p == "/dev/fd" or p.startswith(("/proc/", "/dev/fd/", "/dev/stdin", "/dev/stdout", "/dev/stderr"))


def _process_relative_path(p: str) -> bool:
    """p(相対なら現 cwd 基準)をシンボリックリンクを手で辿って解決し、途中で /proc /dev/fd /dev/std* へ
    入るなら True。realpath だと解決後に目印が消える(symlink -> /dev/fd/3 -> 実ファイル)ため手で辿る。"""
    if any(m in p for m in _PROC_MARKERS):
        return True
    try:
        cur = p if os.path.isabs(p) else os.path.join(os.getcwd(), p)
        stack = [x for x in cur.split("/") if x not in ("", ".")][::-1]
        resolved, links = "/", 0
        while stack:
            name = stack.pop()
            if name == "..":
                resolved = os.path.dirname(resolved)
                continue
            cand = os.path.join(resolved, name)
            if _is_process_relative(cand):
                return True
            if os.path.islink(cand):
                links += 1
                target = os.readlink(cand)
                if links > 40 or any(m in target for m in _PROC_MARKERS):
                    return True
                if os.path.isabs(target):
                    resolved = "/"
                stack.extend([x for x in target.split("/") if x not in ("", ".")][::-1])
            else:
                resolved = cand
        return False
    except Exception:
        return True


def daemon_eligible(req) -> bool:
    """子プロセスが「クライアントの cwd・環境を再現すれば」同一判定を返せる要求だけ True。"""
    if not isinstance(req, dict):
        return False
    for k, v in req.items():
        if k in _STR_KEYS:
            if not isinstance(v, str) or any(m in v for m in _PROC_MARKERS):
                return False
        elif k == "workspaces":
            if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
                return False
        elif k == "resolve_command_target":
            if not isinstance(v, bool):
                return False
        else:
            return False  # 未知のキーは同一性を保証できない
    if req.get("family") not in HANDLERS:
        return False
    for k in _PATH_KEYS:
        if k in req and _process_relative_path(req[k]):
            return False
    try:
        os.getcwd()
    except OSError:
        return False
    return True


def _sock_trusted(path: str) -> bool:
    """ソケットと親ディレクトリが自分所有・他者アクセス不可であること(squatting 対策)。"""
    import stat
    me = os.getuid()
    parent = os.path.dirname(path) or "."
    base = os.path.basename(path)
    if not base or base in (".", ".."):
        return False
    try:
        dir_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        return False
    try:
        dst = os.fstat(dir_fd)
        if not stat.S_ISDIR(dst.st_mode) or dst.st_uid != me or (dst.st_mode & 0o077):
            return False
        st = os.lstat(base, dir_fd=dir_fd)
        return stat.S_ISSOCK(st.st_mode) and st.st_uid == me and not (st.st_mode & 0o077)
    except OSError:
        return False
    finally:
        os.close(dir_fd)


def _exe_is_python(exe_link: str) -> bool:
    return bool(_re_mod.fullmatch(r"python[0-9.]*", os.path.basename(exe_link)))


def _cmdline_is_daemon(cmdline: bytes, cwd: str, expected_script: str) -> bool:
    """argv が `python* -I [-opts] <expected decide_daemon.py> --daemon` であること(-I 必須)。

    -I(isolated)が無い起動は PYTHONPATH / sitecustomize / usercustomize を解釈するため、
    同 uid の drop-in で偽コードを正規の argv・cgroup 内に差し込める。よって -I を要求する。
    """
    args = [a.decode("utf-8", "surrogateescape") for a in cmdline.split(b"\0") if a != b""]
    if len(args) < 3:
        return False
    rest = args[1:]
    i = 0
    isolated = False
    # 許可リスト方式: -I -B -E -s -S -u -O -q とその結合形(-IB 等)だけ。-c/-m を含む結合形(-Ic 等)・
    # -X/-W/-x/-R 等のオプション、"--"、"-" は全て拒否する。
    while i < len(rest) and rest[i].startswith("-"):
        if not _re_mod.fullmatch(r"-[IBEsSuOq]+", rest[i]):
            return False
        isolated = isolated or "I" in rest[i]
        i += 1
    if not isolated or i >= len(rest) or rest[i] == "-":
        return False
    script = os.path.realpath(os.path.join(cwd, rest[i]))
    return script == expected_script and rest[i + 1:] == ["--daemon"]


def _environ_is_clean(raw: bytes) -> bool:
    """/proc/<pid>/environ に PYTHON* / LD_* が無いこと(-I でも LD_PRELOAD 等は効くため環境ごと見る)。"""
    for ent in raw.split(b"\0"):
        name = ent.split(b"=", 1)[0]
        if name.startswith(b"PYTHON") or name.startswith(b"LD_"):
            return False
    return True


def _cgroup_is_managed(text: str) -> bool:
    for line in text.splitlines():
        if not line.startswith("0::/"):
            continue
        segs = [s for s in line[4:].split("/") if s]
        if segs and segs[-1] == "agent-decide.service":
            return True
    return False


def _pidfd_matches_pid(pidfd: int, pid: int) -> bool:
    """Verify a pinned pidfd still refers to a live process with the expected PID."""
    import select
    try:
        poller = select.poll()
        poller.register(pidfd, select.POLLIN)
        if poller.poll(0):
            return False
        with open(f"/proc/self/fdinfo/{pidfd}", encoding="utf-8") as f:
            for line in f:
                if line.startswith("Pid:"):
                    return line.split(":", 1)[1].strip() == str(pid)
        return False
    except OSError:
        return False


def _identity_ok(pid: int) -> bool:
    """SO_PEERCRED の pid が、期待する decide_daemon.py を python で実行している正規のデーモンか。"""
    try:
        if not isinstance(pid, int) or pid <= 0:
            return False
        proc = f"/proc/{pid}"
        for ns in ("mnt", "pid", "user"):
            try:
                self_ns = os.readlink(f"/proc/self/ns/{ns}")
            except FileNotFoundError:
                continue
            except OSError:
                return False
            try:
                peer_ns = os.readlink(f"{proc}/ns/{ns}")
            except OSError:
                return False
            if peer_ns != self_ns:
                return False
        if not _exe_is_python(os.readlink(f"{proc}/exe")):
            return False
        expected = os.path.realpath(
            os.environ.get("AGENT_DECIDE_DAEMON_SCRIPT") or os.path.join(_HERE, "decide_daemon.py")
        )
        with open(f"{proc}/cmdline", "rb") as f:
            cmdline = f.read(65536)
        if not _cmdline_is_daemon(cmdline, os.readlink(f"{proc}/cwd"), expected):
            return False
        # 同 uid なら読める。読めない/失敗は except で False(=in-process へフォールバック)。
        with open(f"{proc}/environ", "rb") as f:
            if not _environ_is_clean(f.read(1 << 20)):
                return False
        if not os.environ.get("AGENT_DECIDE_ALLOW_UNMANAGED"):
            with open(f"{proc}/cgroup") as f:
                if not _cgroup_is_managed(f.read(65536)):
                    return False
        return True
    except Exception:
        return False


def daemon_call(msg: dict, timeout: float):
    """1 往復の JSON 通信。失敗・身元不一致は全て None(呼び出し側がフォールバックする)。"""
    import errno
    import socket
    import time
    path = sock_path()
    try:
        if not _sock_trusted(path):
            return None
        payload = (json.dumps(msg) + "\n").encode("utf-8")
        if len(payload) > MAX_REQ_BYTES:
            return None
        deadline = time.monotonic() + timeout
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            if sys.platform == "linux":
                try:
                    s.setsockopt(socket.SOL_SOCKET, getattr(socket, "SO_PASSRIGHTS", 83), 0)
                except OSError:
                    pass
            s.settimeout(timeout)
            s.connect(path)
            cred = s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
            pid, uid, _gid = struct.unpack("3i", cred)
            if pid <= 0 or uid != os.getuid():
                return None  # 要求を送る前に棄却する(要求内容を偽物へ渡さない)
            pidfd = -1
            try:
                so_peerpidfd = getattr(socket, "SO_PEERPIDFD", 77)
                try:
                    raw_pfd = s.getsockopt(socket.SOL_SOCKET, so_peerpidfd, 4)
                    cand_fd = int.from_bytes(raw_pfd, sys.byteorder, signed=True)
                    if cand_fd >= 0:
                        pidfd = cand_fd
                        try:
                            os.set_inheritable(pidfd, False)
                        except OSError:
                            pass
                except OSError as e:
                    if e.errno in (errno.EMFILE, errno.ENFILE, errno.ESRCH):
                        return None
                    # Older kernel without SO_PEERPIDFD -> fall back to SO_PEERCRED
                if pidfd >= 0 and not _pidfd_matches_pid(pidfd, pid):
                    return None
                if not _identity_ok(pid):
                    return None  # 要求を送る前に棄却する(要求内容を偽物へ渡さない)
                if pidfd >= 0 and not _pidfd_matches_pid(pidfd, pid):
                    return None
            finally:
                if pidfd >= 0:
                    try:
                        os.close(pidfd)
                    except OSError:
                        pass
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            s.settimeout(remaining)
            s.sendall(payload)
            buf = bytearray()
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                s.settimeout(remaining)
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
                if len(buf) > MAX_RESP_BYTES:
                    return None
                if buf.endswith(b"\n"):
                    break
        finally:
            s.close()
        resp = _loads_strict_json(bytes(buf))
        return resp if isinstance(resp, dict) else None
    except Exception:
        return None


def query_daemon(req: dict, timeout: float | None = None):
    """デーモンの判定結果 dict、または使えない場合 None(呼び出し側がインプロセスへ落とす)。"""
    if not daemon_eligible(req):
        return None
    try:
        msg = {"op": "decide", "req": req, "env": dict(os.environ), "cwd": os.getcwd()}
    except OSError:
        return None
    resp = daemon_call(msg, timeout if timeout is not None else client_timeout())
    if not resp or resp.get("ok") is not True:
        return None
    try:
        if resp.get("sig") != code_signature():
            return None  # 古い/別のコードのデーモンの応答は採用しない
    except Exception:
        return None
    result = resp.get("result")
    if not isinstance(result, dict) or result.get("decision") not in _VALID_DECISIONS:
        return None
    return result


def _reject_duplicate_keys(pairs: list[tuple[str, object]]) -> dict:
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise ValueError(f"duplicate JSON key: {k!r}")
        obj[k] = v
    return obj


def _reject_json_constant(token: str):
    raise ValueError(f"non-standard JSON constant: {token}")


def _check_json_depth(obj, max_depth: int = MAX_JSON_DEPTH) -> None:
    stack = [(obj, 0)]
    while stack:
        cur, depth = stack.pop()
        if depth > max_depth:
            raise ValueError("JSON nesting depth exceeded")
        if isinstance(cur, dict):
            next_d = depth + 1
            for v in cur.values():
                if isinstance(v, (dict, list)):
                    stack.append((v, next_d))
        elif isinstance(cur, list):
            next_d = depth + 1
            for v in cur:
                if isinstance(v, (dict, list)):
                    stack.append((v, next_d))


def _loads_strict_json(raw: bytes | str):
    text = raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else raw
    parsed = json.loads(
        text,
        object_pairs_hook=_reject_duplicate_keys,
        parse_constant=_reject_json_constant,
    )
    if isinstance(parsed, (dict, list)):
        _check_json_depth(parsed)
    return parsed


def _has_forbidden_chars(s: str) -> bool:
    if s.isascii():
        return "\0" in s
    return _FORBIDDEN_CHARS_RE.search(s) is not None


_ANSI_C_SIMPLE = {
    "a": "\a", "b": "\b", "e": "\x1b", "E": "\x1b",
    "f": "\f", "n": "\n", "r": "\r", "t": "\t", "v": "\v",
    "\\": "\\", "'": "'", '"': '"', "?": "?",
}
_HEX_DIGITS = frozenset("0123456789abcdefABCDEF")
_OCT_DIGITS = frozenset("01234567")
_IDENT_CHARS = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_")


def _decode_ansi_c_quote(cmd: str, start: int) -> tuple[str, int]:
    """Decode Bash $'...' starting at index of '$'. Returns (decoded, next_index)."""
    n = len(cmd)
    j = start + 2  # skip "$'"
    out: list[str] = []
    while j < n:
        ch = cmd[j]
        if ch == "'":
            return "".join(out), j + 1
        if ch == "\\" and j + 1 < n:
            nxt = cmd[j + 1]
            if nxt in _ANSI_C_SIMPLE:
                out.append(_ANSI_C_SIMPLE[nxt])
                j += 2
                continue
            if nxt == "x":
                k = j + 2
                while k < n and k < j + 4 and cmd[k] in _HEX_DIGITS:
                    k += 1
                if k > j + 2:
                    out.append(chr(int(cmd[j + 2:k], 16)))
                    j = k
                    continue
            if nxt in _OCT_DIGITS:
                k = j + 1
                while k < n and k < j + 4 and cmd[k] in _OCT_DIGITS:
                    k += 1
                out.append(chr(int(cmd[j + 1:k], 8) & 0xFF))
                j = k
                continue
            if nxt in ("u", "U"):
                max_d = 4 if nxt == "u" else 8
                k = j + 2
                while k < n and k < j + 2 + max_d and cmd[k] in _HEX_DIGITS:
                    k += 1
                if k > j + 2:
                    cp = int(cmd[j + 2:k], 16)
                    if 0 <= cp <= 0x10FFFF and not (0xD800 <= cp <= 0xDFFF):
                        out.append(chr(cp))
                    j = k
                    continue
            out.append("\\")
            out.append(nxt)
            j += 2
            continue
        out.append(ch)
        j += 1
    return "".join(out), j


def _canonicalize_shell_command(cmd: str) -> str:
    """Single-pass O(N) monotonic shell canonicalizer:
    - strips \\\\r?\\n continuations outside single quotes
    - unfolds inline quote splits (r'm', g\"i\"t)
    - unescapes \\c word escapes outside single quotes (preserving \\n/\\r/\\t in double quotes)
    - decodes $'...' ANSI-C hex/octal/unicode escapes
    - normalizes ${IFS}/$IFS outside single quotes to space
    - NEVER strips # comments (preserves intentional comment exemptions).
    """
    if "\\" not in cmd and "'" not in cmd and '"' not in cmd and "$" not in cmd:
        return cmd
    n = len(cmd)
    out: list[str] = []
    in_sq = False
    in_dq = False
    i = 0
    while i < n:
        ch = cmd[i]
        if in_sq:
            if ch == "'":
                in_sq = False
            else:
                out.append(ch)
            i += 1
            continue
        if in_dq:
            if ch == '"':
                in_dq = False
                i += 1
                continue
            if ch == "\\" and i + 1 < n:
                nxt = cmd[i + 1]
                if nxt == "\n":
                    i += 2
                    continue
                if nxt == "\r" and i + 2 < n and cmd[i + 2] == "\n":
                    i += 3
                    continue
                if nxt in ('"', "\\", "$", "`"):
                    out.append(nxt)
                    i += 2
                    continue
                out.append(ch)
                out.append(nxt)
                i += 2
                continue
            if ch == "$":
                if cmd.startswith("${IFS}", i):
                    out.append(" ")
                    i += 6
                    continue
                if cmd.startswith("$IFS", i) and (i + 4 >= n or cmd[i + 4] not in _IDENT_CHARS):
                    out.append(" ")
                    i += 4
                    continue
            out.append(ch)
            i += 1
            continue
        # Unquoted context
        if ch == "\\":
            if i + 1 < n:
                nxt = cmd[i + 1]
                if nxt == "\n":
                    i += 2
                    continue
                if nxt == "\r" and i + 2 < n and cmd[i + 2] == "\n":
                    i += 3
                    continue
                out.append(nxt)
                i += 2
                continue
            out.append(ch)
            i += 1
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "'":
            decoded, i = _decode_ansi_c_quote(cmd, i)
            out.append(decoded)
            continue
        if ch == "$":
            if cmd.startswith("${IFS}", i):
                out.append(" ")
                i += 6
                continue
            if cmd.startswith("$IFS", i) and (i + 4 >= n or cmd[i + 4] not in _IDENT_CHARS):
                out.append(" ")
                i += 4
                continue
        if ch == "'":
            in_sq = True
            i += 1
            continue
        if ch == '"':
            in_dq = True
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _command_variants(command: str) -> list[str]:
    variants = [command]
    base = command
    if not command.isascii():
        stripped = _CMD_INVISIBLE_RE.sub("", command)
        if stripped != command:
            variants.append(stripped)
        import unicodedata
        norm = unicodedata.normalize("NFKC", stripped)
        if norm not in variants:
            variants.append(norm)
        base = norm
    canon = _canonicalize_shell_command(base)
    if canon not in variants:
        variants.append(canon)
    return variants


def _load_json(path: str | os.PathLike[str]):
    try:
        p = os.fspath(path)
        if not isinstance(p, str) or not p or "\0" in p:
            return None
        with open(p, "rb") as f:
            raw = f.read(MAX_RULES_FILE_BYTES + 1)
        if len(raw) > MAX_RULES_FILE_BYTES:
            return None
        return _loads_strict_json(raw)
    except (OSError, ValueError, RecursionError, UnicodeDecodeError, TypeError):
        return None


def _res(decision: str, reason: str = "", **extra) -> dict:
    payload = {"decision": decision, "reason": reason}
    payload.update(extra)
    return payload


def handle_security_shell(req: dict) -> dict:
    rules_data = _load_json(req["rules_file"])
    if not isinstance(rules_data, dict) or not rules_data:
        return _res("allow", "rules file missing/invalid (fail-open)")
    command = req.get("command", "")
    if not isinstance(command, str) or _has_forbidden_chars(command):
        reason = "command contains NUL, bidi override, or Unicode tag characters"
        m = {"id": "command_hygiene_forbidden_chars", "tier": "block", "description": reason}
        return _res("block", reason, matched_rule_id=m["id"], all_matches=[m])
    cwd = req.get("cwd", ".")
    if not isinstance(cwd, str) or _has_forbidden_chars(cwd):
        reason = "command cwd invalid or contains NUL, bidi override, or Unicode tag characters"
        m = {"id": "command_hygiene_forbidden_chars", "tier": "block", "description": reason}
        return _res("block", reason, matched_rule_id=m["id"], all_matches=[m])
    resolve_target = req.get("resolve_command_target", True)
    all_rules = rules_data.get("shell_command_rules", [])
    cmd_variants = _command_variants(command)

    # all_matches: JSON宣言順のまま全一致ルールを返す(pi実装が「宣言順に1パスで走査し、
    # hasUI時はマッチ毎にconfirmを出し承認後も走査継続する」挙動を再現するために必要
    # — claude/agyはこのフィールドを使わずtop-levelのdecision/reasonのみ参照する)。
    # tier/descriptionをここで直接埋め込む(呼び出し側にモジュールロード時キャッシュ等の
    # 別経路でルール定義を再取得させない設計 — security-audit指摘2026-09-03: 呼び出し側が
    # idだけを受け取り自前の陳腐化しうるキャッシュから逆引きすると、decide.pyがフレッシュに
    # 読んだルールファイルとキャッシュがズレた場合にマッチが未確認のまま握り潰される穴になる。
    # decide.py自身が"今読んだばかりの"rules_dataから直接tier/descriptionを渡すことで、
    # 呼び出し側がローカルキャッシュを持つ必要そのものを無くす)。
    all_matches = [
        {"id": r.get("id"), "tier": r.get("tier"), "description": r.get("description")}
        for r in all_rules
        if any(re_.evaluate_rule(r, cand, cwd, resolve_command_target=resolve_target) for cand in cmd_variants)
    ]

    # top-level decision: block優先→askの1パス集計(all_matches から導出、claude/agyの
    # historical な優先順位を保持しつつルールの二重評価を回避)。
    first_block = None
    first_ask = None
    for m in all_matches:
        tier = m.get("tier")
        if tier == "block" and first_block is None:
            first_block = m
            break
        if tier == "ask" and first_ask is None:
            first_ask = m
    chosen = first_block or first_ask
    if chosen is not None:
        decision = chosen["tier"]
        reason = chosen.get("description") or ""
        matched_rule_id = chosen.get("id")
    else:
        decision = "allow"
        reason = ""
        matched_rule_id = None

    extra = {"all_matches": all_matches}
    if matched_rule_id is not None:
        extra["matched_rule_id"] = matched_rule_id
    return _res(decision, reason, **extra)


def handle_security_write(req: dict) -> dict:
    rules_data = _load_json(req["rules_file"])
    if not isinstance(rules_data, dict) or not rules_data:
        return _res("allow", "rules file missing/invalid (fail-open)")
    fp = req.get("file_path", "")
    cwd = req.get("cwd", ".")
    home = req.get("home", "")
    if not isinstance(fp, str) or _has_forbidden_chars(fp):
        return _res("block", "write path contains NUL, bidi override, or Unicode tag characters")
    if (
        not isinstance(cwd, str)
        or _has_forbidden_chars(cwd)
        or not isinstance(home, str)
        or _has_forbidden_chars(home)
    ):
        return _res("block", "write path context invalid or contains NUL, bidi override, or Unicode tag characters")
    if re_.has_path_resolution_error(fp, cwd, home):
        return _res("block", "write path resolution error (symlink loop or path too long)")
    candidates = re_.resolve_write_path_candidates(fp, cwd, home)
    hit = re_.eval_sensitive_write_path(rules_data.get("sensitive_write_path_rules", []), candidates)
    if hit:
        rule_id, label = hit
        return _res("block", label, matched_rule_id=rule_id, resolved_path=candidates[2])
    return _res("allow")


def handle_write_scope(req: dict) -> dict:
    """Tier B 書込保護ゲート。他family(handle_security_write等)はrules_file欠落時
    "allow"(fail-open)を返すが、write_scope は swarm-implement/hooks/skills/SWARM.md/
    settings.json等の自己言及的な保護対象(swarmの行動規範そのもの)を扱うため、判定不能な状態を
    安全側ではなく危険側の緩さとみなし、明示的にblockする(fail-closed)。これは意図的な非対称
    設計であり、他familyのfail-open方針とは異なる(agent/write-scope-rules.jsonが読めない/壊れて
    いる状態でTier B保護対象への書込を素通りさせないため)。"""
    rules_data = _load_json(req["rules_file"])
    # fail-closed: 欠落/構文エラー(None)だけでなく、構文的に有効でも期待する構造
    # (dict かつ suffix_patterns / fixed_absolute_path_patterns の両キーを持つ)を欠く場合も
    # blockする。これを怠ると rules_data が truthy な dict (例 {"unrelated_key":123}) や
    # list ([1,2,3]) の場合に eval_write_scope が空リストへフォールバックして常にallowを返し、
    # Tier B保護対象書込がfail-openですり抜ける(かつ write-scope-rules.json 自身は保護対象外
    # なので、これを壊れた有効JSONへ書き換えると以降全ての保護がすり抜ける連鎖が成立する)。
    # また list型を eval_write_scope の rules.get に渡すと AttributeError で非ゼロ終了し decide.py の
    # 「exit code は常に0」契約にも違反するため、ここで型・構造を先に検証する。
    suffix_pats = rules_data.get("suffix_patterns") if isinstance(rules_data, dict) else None
    fixed_pats = rules_data.get("fixed_absolute_path_patterns") if isinstance(rules_data, dict) else None
    if (
        not isinstance(rules_data, dict)
        or not isinstance(suffix_pats, list)
        or not isinstance(fixed_pats, list)
        or (not suffix_pats and not fixed_pats)
        or any(not isinstance(p, str) or not p for p in suffix_pats)
        or any(not isinstance(p, str) or not p for p in fixed_pats)
    ):
        # キー存在だけでなく値が非空・全要素非空strのlistであることまで検証する:
        # 例 {"suffix_patterns":"x", ...} や [123] / []+[] 等でパターンが実質失効して
        # fail-openになるのを防ぐ。write_scope は Tier B で fail-open 禁止のため、
        # 型・要素・空配列も malformed とみなし block へ倒す。
        return _res("block", "write-scope rules malformed; failing closed")
    fp = req.get("file_path", "")
    cwd = req.get("cwd", ".")
    home = req.get("home", "")
    if not isinstance(fp, str) or _has_forbidden_chars(fp):
        return _res("block", "write-scope path invalid/forbidden chars; failing closed")
    if (
        not isinstance(cwd, str)
        or _has_forbidden_chars(cwd)
        or not isinstance(home, str)
        or _has_forbidden_chars(home)
    ):
        return _res("block", "write-scope path context invalid/forbidden chars; failing closed")
    if re_.has_path_resolution_error(fp, cwd, home):
        return _res("block", "write-scope path resolution error; failing closed")
    candidates = re_.resolve_write_path_candidates(fp, cwd, home)
    canonical, normalized = candidates[4], candidates[3]
    for cand in (canonical, normalized) if canonical != normalized else (canonical,):
        if re_.eval_write_scope(rules_data, cand, home):
            return _res("block", "Tier B protected path (write-scope)", resolved_path=canonical)
    return _res("allow")


def handle_vald_law1(req: dict) -> dict:
    vald_rules = _load_json(req["vald_rules_file"])
    if not isinstance(vald_rules, dict) or not vald_rules:
        return _res("allow", "vald rules file missing/invalid (fail-open)")
    fp = req.get("file_path", "")
    cwd = req.get("cwd", ".")
    home = req.get("home", "")
    if not isinstance(fp, str) or _has_forbidden_chars(fp):
        return _res("block", "Vald Law 1 path contains NUL, bidi override, or Unicode tag characters", matched_rule_id="law1_hygiene")
    if (
        not isinstance(cwd, str)
        or _has_forbidden_chars(cwd)
        or not isinstance(home, str)
        or _has_forbidden_chars(home)
    ):
        return _res("block", "Vald Law 1 path context invalid or contains forbidden characters", matched_rule_id="law1_hygiene")
    if re_.has_path_resolution_error(fp, cwd, home):
        return _res("block", "Vald Law 1 path resolution error (symlink loop or path too long)", matched_rule_id="law1_path_error")
    candidates = re_.resolve_write_path_candidates(fp, cwd, home)
    canonical = candidates[4]
    for cand in (fp, canonical) if canonical != fp else (fp,):
        msg = re_.eval_vald_law1(vald_rules, cand)
        if msg:
            return _res("block", msg, matched_rule_id="law1")
    return _res("allow")


def handle_vald_law2(req: dict) -> dict:
    vald_rules = _load_json(req["vald_rules_file"])
    if not isinstance(vald_rules, dict) or not vald_rules:
        return _res("allow", "vald rules file missing/invalid (fail-open)")
    command = req.get("command", "")
    if not isinstance(command, str) or _has_forbidden_chars(command):
        return _res("block", "Vald Law 2: command contains NUL, bidi override, or Unicode tag characters", matched_rule_id="law2_hygiene")
    cwd = req.get("cwd", ".")
    if not isinstance(cwd, str) or _has_forbidden_chars(cwd):
        return _res("block", "Vald Law 2: cwd invalid or contains forbidden characters", matched_rule_id="law2_hygiene")
    scope_mode = req.get("scope_mode", "none")
    if not isinstance(scope_mode, str):
        return _res("block", "Vald Law 2: scope_mode must be a string", matched_rule_id="law2_hygiene")
    workspaces = req.get("workspaces")
    if workspaces is not None:
        if not isinstance(workspaces, list) or any(not isinstance(ws, str) or _has_forbidden_chars(ws) for ws in workspaces):
            return _res("block", "Vald Law 2: workspaces invalid or contains forbidden characters", matched_rule_id="law2_hygiene")
    hit = None
    for cand in _command_variants(command):
        hit = re_.eval_vald_law2(
            vald_rules,
            cand,
            cwd,
            scope_mode,
            workspaces=workspaces,
        )
        if hit:
            break
    if hit:
        rule_id, remediation = hit
        return _res("block", f"Vald Law 2 violation: {remediation}", matched_rule_id=rule_id)
    return _res("allow")


def handle_vald_law345(req: dict) -> dict:
    vald_rules = _load_json(req["vald_rules_file"])
    if not isinstance(vald_rules, dict) or not vald_rules:
        return _res("allow", "vald rules file missing/invalid (fail-open)")
    fp = req.get("file_path", "")
    content = req.get("content", "")
    cwd = req.get("cwd", "")
    home = req.get("home", "")
    workspaces = req.get("workspaces")
    if not isinstance(fp, str) or _has_forbidden_chars(fp):
        return _res("block", "Vald Law 3/4/5: file_path invalid or contains forbidden characters", matched_rule_id="law345_hygiene")
    if not isinstance(cwd, str) or _has_forbidden_chars(cwd):
        return _res("block", "Vald Law 3/4/5: cwd invalid or contains forbidden characters", matched_rule_id="law345_hygiene")
    if not isinstance(content, str):
        return _res("block", "Vald Law 3/4/5: content must be a string", matched_rule_id="law345_hygiene")
    if not isinstance(home, str) or _has_forbidden_chars(home):
        return _res("block", "Vald Law 3/4/5: home invalid or contains forbidden characters", matched_rule_id="law345_hygiene")
    if workspaces is not None:
        if not isinstance(workspaces, list) or any(not isinstance(ws, str) or _has_forbidden_chars(ws) for ws in workspaces):
            return _res("block", "Vald Law 3/4/5: workspaces invalid or contains forbidden characters", matched_rule_id="law345_hygiene")
    resolve_cwd = cwd or "."
    if fp and re_.has_path_resolution_error(fp, resolve_cwd, home):
        return _res("block", "Vald Law 3/4/5: path resolution error (symlink loop or path too long)", matched_rule_id="law345_path_error")
    canonical = re_.resolve_write_path_candidates(fp, resolve_cwd, home)[4] if fp else ""
    canonical_cwd = ""
    if cwd:
        try:
            canonical_cwd = os.path.realpath(cwd)
        except Exception:
            canonical_cwd = cwd
    scope_mode = req.get("scope_mode", "none")
    if scope_mode == "none":
        is_vald_scope = True
    else:
        pattern = vald_rules.get("vald_repo_pattern", "")
        compiled = re_._compile_re(pattern, _re_mod.IGNORECASE)
        scope_candidates = [cwd, canonical_cwd, fp, canonical] + list(workspaces or [])
        is_vald_scope = any(compiled.search(c) for c in scope_candidates if c)
    is_go_file = fp.endswith(".go") or canonical.endswith(".go")
    if is_vald_scope and is_go_file and _has_forbidden_chars(content):
        return _res("block", "Vald Law 3/4/5: Go content contains NUL, bidi override, or Unicode tag characters", matched_rule_id="law345_hygiene")
    violations = re_.eval_vald_law345(vald_rules, fp, content, is_vald_scope)
    if not violations and canonical and canonical != fp:
        violations = re_.eval_vald_law345(vald_rules, canonical, content, is_vald_scope)
    if violations:
        return _res("ask", "", violations=violations)
    return _res("allow")


HANDLERS = {
    "security_shell": handle_security_shell,
    "security_write": handle_security_write,
    "write_scope": handle_write_scope,
    "vald_law1": handle_vald_law1,
    "vald_law2": handle_vald_law2,
    "vald_law345": handle_vald_law345,
}


def dispatch(req: dict) -> dict:
    if not isinstance(req, dict):
        return _res("allow", "invalid input JSON (fail-open)")
    family = req.get("family")
    handler = HANDLERS.get(family)
    if not handler:
        return _res("allow", f"unknown family: {family} (fail-open)")
    return handler(req)


def dispatch_fast(req) -> dict:
    """デーモン経由 → 不可ならインプロセス dispatch()。結果は同一入力に対し同一。"""
    if isinstance(req, dict) and os.environ.get("AGENT_DECIDE_DAEMON") == "1" and not os.environ.get("AGENT_DECIDE_NO_DAEMON"):
        res = query_daemon(req)
        if res is not None:
            return res
    return dispatch(req)


def main():
    req = None
    oversized = False
    try:
        if hasattr(sys.stdin, "buffer") and sys.stdin.buffer is not None:
            raw = sys.stdin.buffer.read(MAX_REQ_BYTES + 1)
        else:
            raw = sys.stdin.read(MAX_REQ_BYTES + 1).encode("utf-8")
        if len(raw) > MAX_REQ_BYTES:
            oversized = True
        elif raw.strip():
            parsed = _loads_strict_json(raw)
            if isinstance(parsed, dict):
                req = parsed
    except (OSError, ValueError, RecursionError, UnicodeDecodeError):
        req = None
    if oversized:
        res = _res("block", "input JSON exceeds size limit (fail-closed)")
    elif req is None:
        res = _res("block", "invalid input JSON (fail-closed)")
    else:
        res = dispatch_fast(req)
    print(json.dumps(res))
    sys.exit(0)


if __name__ == "__main__":
    main()
