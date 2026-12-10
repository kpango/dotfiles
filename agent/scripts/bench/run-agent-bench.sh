#!/usr/bin/env bash
# agent/ 基盤の再現可能ベンチマーク。計測値は全て実測(期待値のハードコードなし)。
#
#   --hooks            agent/hooks/{claude,agy} の合成 stdin で実行可能な hook shim、decide.py(デーモンなし)、
#                      decide.dispatch(ベンチプロセス内)、decide_daemon.py 経由(fast path / --query)の
#                      p50/p95/p99/IQR/MAD/CV/outlier レイテンシ(ms)を測る。デーモンは一時ディレクトリのソケット +
#                      AGENT_DECIDE_ALLOW_UNMANAGED=1 で起動し、終了時に必ず止める(実 $XDG_RUNTIME_DIR 不使用)。
#                      副作用のある hook(session-*, post-write, swarm-* 等)は計測対象外(出力に理由を載せる)。
#   --suite            agent/benchmarks/vald-suite.yaml の W1..W10 決定論 check を実行し PASS/FAIL/SKIP を報告。
#                      前提(needs)欠落は SKIP(理由付き)であり PASS ではない。
#   --suite-file FILE  --suite で読む定義ファイルを差し替える(テスト用)
#   --quick            hooks: 反復回数を削減 / suite: quick: true の workload のみ
#   --interleave       hooks: 反復ごとにターゲット実行順をシード付きでシャッフル
#   --seed N           シャッフル用シード整数 (既定: 0)
#   --cooldown-ms N    計測間の待機時間 (ms, 既定: 0)
#   --json             --format json の短縮形 (stdout へ機械可読 JSON のみを出力)
#   --tsv              --format tsv の短縮形 (タブ区切り出力)
#   --format FMT       出力形式: json | tsv | text (既定: text)
#   --out FILE         出力を FILE へ原子的に書き込む (mkstemp + fsync + os.replace)
# どちらも未指定なら --hooks --suite。exit: FAIL(計測不能・check 失敗・suite 定義不正)があれば非0、SKIP のみなら 0。
# YAML は PyYAML 非依存の厳格な最小リーダー(対応構文は vald-suite.yaml 冒頭に記載)。
set -euo pipefail

ROOT="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../../.." && pwd)"
export BENCH_ROOT="$ROOT"
command -v python3 >/dev/null 2>&1 || { echo "python3 not found" >&2; exit 2; }

PY=$(cat <<'PYEOF'
import atexit, errno, json, math, os, platform, random, re, shutil, signal, stat, statistics, subprocess, sys, tempfile, time

ROOT = os.environ["BENCH_ROOT"]
HOOKS = os.path.join(ROOT, "agent", "scripts", "hooks")
DECIDE = os.path.join(HOOKS, "decide.py")
DAEMON = os.path.join(HOOKS, "decide_daemon.py")
PYB = ["python3", "-I", "-B"]
MAX_SUITE_BYTES = 1 << 20

_ACTIVE_PROCS = []
_TEMP_DIRS = []
_TEMP_FILES = []


def _kill_proc_group(p):
    if p is None:
        return
    if p.poll() is None:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
        try:
            p.wait(timeout=2)
        except (subprocess.TimeoutExpired, OSError):
            pass


def _cleanup_all():
    for p in list(_ACTIVE_PROCS):
        _kill_proc_group(p)
    _ACTIVE_PROCS.clear()
    for fpath in list(_TEMP_FILES):
        try:
            os.unlink(fpath)
        except OSError:
            pass
    _TEMP_FILES.clear()
    for dpath in list(_TEMP_DIRS):
        shutil.rmtree(dpath, ignore_errors=True)
    _TEMP_DIRS.clear()


def _signal_handler(signum, _frame):
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    _cleanup_all()
    os._exit(128 + signum)


atexit.register(_cleanup_all)
signal.signal(signal.SIGTERM, _signal_handler)
signal.signal(signal.SIGINT, _signal_handler)


def run(cmd, timeout, env=None, cwd=None, stdin=None):
    """子を新セッションで起動し、タイムアウト時はプロセスグループごと kill する。"""
    p = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env,
        cwd=cwd,
        start_new_session=True,
    )
    _ACTIVE_PROCS.append(p)
    try:
        out, _ = p.communicate(None if stdin is None else stdin.encode(), timeout=timeout)
        return p.returncode, out.decode(errors="replace"), False
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        out, _ = p.communicate()
        return -9, out.decode(errors="replace"), True
    finally:
        if p in _ACTIVE_PROCS:
            _ACTIVE_PROCS.remove(p)


def pct(vals, q):
    s = sorted(vals)
    return s[min(len(s) - 1, max(0, -(-q * len(s) // 100) - 1))]


def summarize_latencies(times, ndigits=2):
    s = sorted(times)
    p50 = pct(s, 50)
    p95 = pct(s, 95)
    p99 = pct(s, 99)
    q1 = pct(s, 25)
    q3 = pct(s, 75)
    iqr = max(0.0, q3 - q1)
    med = statistics.median(s)
    mad = statistics.median([abs(x - med) for x in s])
    fence = q3 + 1.5 * max(iqr, 0.01 * q3)
    outlier_count = sum(1 for x in s if x > fence)
    mean = statistics.fmean(s)
    cv_pct = (statistics.stdev(s) / mean * 100.0) if len(s) >= 2 and mean > 0.0 else 0.0
    return {
        "p50_ms": round(p50, ndigits),
        "p95_ms": round(p95, ndigits),
        "p99_ms": round(p99, ndigits),
        "min_ms": round(s[0], ndigits),
        "max_ms": round(s[-1], ndigits),
        "iqr_ms": round(iqr, ndigits),
        "mad_ms": round(mad, ndigits),
        "outlier_count": outlier_count,
        "cv_pct": round(cv_pct, 2),
    }


def get_git_head(repo_root):
    try:
        rc, out, to = run(["git", "-C", repo_root, "rev-parse", "HEAD"], 5)
        if not to and rc == 0:
            head = out.strip()
            if head:
                return head
    except OSError:
        pass
    return None


def collect_provenance(o):
    u = os.uname()
    try:
        loadavg = [round(x, 4) for x in os.getloadavg()]
    except (AttributeError, OSError):
        loadavg = None
    return {
        "schema_version": 2,
        "seed": o["seed"],
        "interleave": o["interleave"],
        "cooldown_ms": o["cooldown_ms"],
        "python_version": platform.python_version(),
        "uname": {
            "sysname": u.sysname,
            "nodename": u.nodename,
            "release": u.release,
            "version": u.version,
            "machine": u.machine,
        },
        "loadavg": loadavg,
        "git_head": get_git_head(ROOT),
    }


def usage_exit(msg=None):
    if msg:
        print(f"error: {msg}", file=sys.stderr)
    print(
        "usage: run-agent-bench.sh [--hooks] [--suite] [--quick] [--interleave] "
        "[--seed N] [--cooldown-ms N] [--json | --tsv | --format json|tsv|text] "
        "[--out FILE] [--suite-file FILE]",
        file=sys.stderr,
    )
    sys.exit(2)


def parse_args(argv):
    o = {
        "hooks": False,
        "suite": False,
        "quick": False,
        "interleave": False,
        "seed": 0,
        "cooldown_ms": 0.0,
        "format": None,
        "out": None,
        "suite_file": None,
    }

    def set_fmt(fmt):
        if o["format"] is not None and o["format"] != fmt:
            usage_exit(f"conflicting output formats: {o['format']} vs {fmt}")
        o["format"] = fmt

    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--hooks", "--suite", "--quick", "--interleave"):
            o[a[2:]] = True
        elif a == "--json":
            set_fmt("json")
        elif a == "--tsv":
            set_fmt("tsv")
        elif a == "--format" and i + 1 < len(argv):
            i += 1
            fmt = argv[i]
            if fmt not in ("json", "tsv", "text"):
                usage_exit(f"unsupported --format {fmt!r} (expected json|tsv|text)")
            set_fmt(fmt)
        elif a == "--seed" and i + 1 < len(argv):
            i += 1
            try:
                o["seed"] = int(argv[i])
            except ValueError:
                usage_exit(f"invalid --seed {argv[i]!r} (expected integer)")
        elif a == "--cooldown-ms" and i + 1 < len(argv):
            i += 1
            try:
                cd = float(argv[i])
            except ValueError:
                usage_exit(f"invalid --cooldown-ms {argv[i]!r} (expected non-negative number)")
            if not math.isfinite(cd) or cd < 0.0:
                usage_exit(f"invalid --cooldown-ms {argv[i]!r} (must be >= 0)")
            o["cooldown_ms"] = cd
        elif a == "--out" and i + 1 < len(argv):
            i += 1
            if not argv[i]:
                usage_exit("--out path must not be empty")
            o["out"] = argv[i]
        elif a == "--suite-file" and i + 1 < len(argv):
            i += 1
            if not argv[i]:
                usage_exit("--suite-file path must not be empty")
            o["suite_file"] = argv[i]
        else:
            usage_exit(f"unknown or incomplete argument: {a!r}")
        i += 1
    if o["format"] is None:
        o["format"] = "text"
    if not o["hooks"] and not o["suite"]:
        o["hooks"] = o["suite"] = True
    return o


def write_atomic(path, text):
    target = os.path.abspath(path)
    parent = os.path.dirname(target)
    if not os.path.isdir(parent):
        raise OSError(errno.ENOENT, f"parent directory does not exist: {parent}")
    fd, tmp_path = tempfile.mkstemp(prefix=".agent-bench-", dir=parent)
    _TEMP_FILES.append(tmp_path)
    try:
        data = text.encode("utf-8")
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, target)
        if tmp_path in _TEMP_FILES:
            _TEMP_FILES.remove(tmp_path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        if tmp_path in _TEMP_FILES:
            _TEMP_FILES.remove(tmp_path)
        raise
    try:
        dfd = os.open(parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError as e:
        if e.errno not in (errno.EINVAL, errno.ENOTSUP, errno.EBADF, errno.EPERM):
            raise


# ---------------------------------------------------------------- hooks
def bench_hooks(quick, interleave=False, seed=0, cooldown_ms=0.0):
    tmp = tempfile.mkdtemp(prefix="agent-bench-")
    os.chmod(tmp, 0o700)
    _TEMP_DIRS.append(tmp)
    home_dir = os.path.join(tmp, "home")
    os.makedirs(home_dir, mode=0o700, exist_ok=True)
    state = {"daemon": None}

    def cleanup_local():
        d = state["daemon"]
        if d is not None:
            _kill_proc_group(d)
            if d in _ACTIVE_PROCS:
                _ACTIVE_PROCS.remove(d)
            state["daemon"] = None
        if tmp in _TEMP_DIRS:
            _TEMP_DIRS.remove(tmp)
        shutil.rmtree(tmp, ignore_errors=True)

    iters, warm = (5, 1) if quick else (30, 3)
    cooldown_s = cooldown_ms / 1000.0
    rng = random.Random(seed)
    sock = os.path.join(tmp, "d.sock")
    base = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    base.update(
        {
            "LC_ALL": "C",
            "LANG": "C",
            "TZ": "UTC",
            "PYTHONHASHSEED": "0",
            "NO_COLOR": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "TMPDIR": tmp,
            "HOME": home_dir,
            "AGENT_DECIDE_SOCK": sock,
            "AGENT_DECIDE_NO_DAEMON": "1",
        }
    )
    req = {
        "family": "security_shell",
        "command": "ls -la",
        "cwd": tmp,
        "rules_file": os.path.join(ROOT, "agent", "security-rules.json"),
        "resolve_command_target": False,
        "harness": "claude",
    }
    reqj = json.dumps(req)
    claude_bash = json.dumps({"tool_name": "Bash", "tool_input": {"command": "ls -la"}})
    claude_write = json.dumps(
        {"tool_name": "Write", "tool_input": {"file_path": os.path.join(tmp, "x.txt"), "content": "x"}}
    )
    agy_bash = json.dumps({"toolCall": {"name": "run_command", "args": {"CommandLine": "ls -la"}}})
    hk = os.path.join(ROOT, "agent", "hooks")
    targets = [
        ("claude/security-gate.sh", ["bash", f"{hk}/claude/security-gate.sh"], claude_bash, base),
        ("claude/write-security-gate.sh", ["bash", f"{hk}/claude/write-security-gate.sh"], claude_write, base),
        ("claude/vald-law-gate.sh", ["bash", f"{hk}/claude/vald-law-gate.sh"], claude_bash, base),
        ("claude/rtk-rewrite.sh", ["bash", f"{hk}/claude/rtk-rewrite.sh"], claude_bash, base),
        ("agy/security-gate.sh", ["bash", f"{hk}/agy/security-gate.sh"], agy_bash, base),
        ("agy/vald-law-gate.sh", ["bash", f"{hk}/agy/vald-law-gate.sh"], agy_bash, base),
        ("agy/rtk-rewrite.sh", ["bash", f"{hk}/agy/rtk-rewrite.sh"], agy_bash, base),
        ("decide.py (no daemon, cold process)", PYB + [DECIDE], reqj, base),
    ]

    def run_one(name, cmd, stdin, env, expected_rc=0):
        t0 = time.perf_counter()
        rc, out, to = run(cmd, 15, env=env, cwd=tmp, stdin=stdin)
        dt = (time.perf_counter() - t0) * 1000.0
        if to:
            return None, {"name": name, "status": "FAIL", "reason": "timeout (15s)", "exit_codes": [-9]}
        if rc != expected_rc:
            return None, {
                "name": name,
                "status": "FAIL",
                "reason": f"unexpected exit code {rc} (expected {expected_rc})",
                "exit_codes": [rc],
                "output_tail": out[-400:],
            }
        return (dt, rc), None

    def measure(name, cmd, stdin, env, expected_rc=0):
        times, rcs = [], set()
        for n in range(warm + iters):
            if n > 0 and cooldown_s > 0.0:
                time.sleep(cooldown_s)
            res_one, err = run_one(name, cmd, stdin, env, expected_rc=expected_rc)
            if err is not None:
                err["exit_codes"] = sorted(rcs | set(err["exit_codes"]))
                return err
            dt, rc = res_one
            if n >= warm:
                times.append(dt)
                rcs.add(rc)
        return {
            "name": name,
            "status": "OK",
            "iterations": len(times),
            "exit_codes": sorted(rcs),
            **summarize_latencies(times, 2),
        }

    def measure_group(specs, expected_rc=0):
        if not interleave:
            return [measure(name, cmd, stdin, env, expected_rc=expected_rc) for name, cmd, stdin, env in specs]
        n_specs = len(specs)
        times_by = [[] for _ in range(n_specs)]
        rcs_by = [set() for _ in range(n_specs)]
        failed_by = [None] * n_specs
        # Warmup pass
        for idx, (name, cmd, stdin, env) in enumerate(specs):
            for w in range(warm):
                if w > 0 and cooldown_s > 0.0:
                    time.sleep(cooldown_s)
                _, err = run_one(name, cmd, stdin, env, expected_rc=expected_rc)
                if err is not None:
                    failed_by[idx] = err
                    break
        # Interleaved measured rounds
        for r_idx in range(iters):
            order = [idx for idx in range(n_specs) if failed_by[idx] is None]
            rng.shuffle(order)
            for pos, idx in enumerate(order):
                if (r_idx > 0 or pos > 0) and cooldown_s > 0.0:
                    time.sleep(cooldown_s)
                name, cmd, stdin, env = specs[idx]
                res_one, err = run_one(name, cmd, stdin, env, expected_rc=expected_rc)
                if err is not None:
                    err["exit_codes"] = sorted(rcs_by[idx] | set(err["exit_codes"]))
                    failed_by[idx] = err
                else:
                    dt, rc = res_one
                    times_by[idx].append(dt)
                    rcs_by[idx].add(rc)
        out_res = []
        for idx, (name, _, _, _) in enumerate(specs):
            if failed_by[idx] is not None:
                out_res.append(failed_by[idx])
            else:
                out_res.append(
                    {
                        "name": name,
                        "status": "OK",
                        "iterations": len(times_by[idx]),
                        "exit_codes": sorted(rcs_by[idx]),
                        **summarize_latencies(times_by[idx], 2),
                    }
                )
        return out_res

    try:
        results = measure_group(targets, expected_rc=0)

        # ベンチプロセス内の decide.dispatch(プロセス起動コストを含まない純粋な判定時間)
        if HOOKS not in sys.path:
            sys.path.insert(0, HOOKS)
        try:
            import decide

            times = []
            for n in range(warm + iters * 10):
                t0 = time.perf_counter()
                decide.dispatch(dict(req))
                if n >= warm:
                    times.append((time.perf_counter() - t0) * 1000.0)
            results.append(
                {
                    "name": "decide.dispatch (in-bench-process)",
                    "status": "OK",
                    "iterations": len(times),
                    "exit_codes": [],
                    **summarize_latencies(times, 3),
                }
            )
        except Exception as e:  # noqa: BLE001 — 計測不能は FAIL として報告する
            results.append({"name": "decide.dispatch (in-bench-process)", "status": "FAIL", "reason": repr(e)})

        # デーモン(一時ソケット・管理外許可)。必ず cleanup で止める。
        # decide.py rejects a daemon whose environ has PYTHON*/LD_* (-B is already on its argv)
        denv = {k: v for k, v in base.items() if not (k.startswith("PYTHON") or k.startswith("LD_"))}
        denv.pop("AGENT_DECIDE_NO_DAEMON", None)
        denv["AGENT_DECIDE_DAEMON"] = "1"  # the daemon fast path is opt-in
        denv["AGENT_DECIDE_ALLOW_UNMANAGED"] = "1"
        daemon_proc = subprocess.Popen(
            PYB + [DAEMON, "--daemon"],
            env=denv,
            cwd=tmp,
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        state["daemon"] = daemon_proc
        _ACTIVE_PROCS.append(daemon_proc)
        up = False
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if daemon_proc.poll() is not None:
                break
            rem = max(0.1, min(2.0, deadline - time.monotonic()))
            rc, _, _ = run(PYB + [DAEMON, "--ping"], rem, env=denv, cwd=tmp)
            if rc == 0:
                up = True
                break
            sleep_s = min(0.05, max(0.0, deadline - time.monotonic()))
            if sleep_s > 0.0:
                time.sleep(sleep_s)
        if up:
            daemon_targets = [
                ("decide.py via daemon (fast path)", PYB + [DECIDE], reqj, denv),
                ("decide_daemon.py --query", PYB + [DAEMON, "--query"], reqj, denv),
            ]
            results.extend(measure_group(daemon_targets, expected_rc=0))
        else:
            for n in ("decide.py via daemon (fast path)", "decide_daemon.py --query"):
                results.append({"name": n, "status": "SKIP", "reason": "decide_daemon.py did not start within 5s"})
        run(PYB + [DAEMON, "--stop"], 5, env=denv, cwd=tmp)
        stop_deadline = time.monotonic() + 2.0
        while daemon_proc.poll() is None and time.monotonic() < stop_deadline:
            time.sleep(0.02)
    finally:
        cleanup_local()

    skipped = [
        {
            "name": "claude/{session-start,session-end,post-write,pre-compact,stop-failure,post-tool-failure,"
            "permission-request,user-prompt-submit,swarm-*}.sh, agy/session-start.sh",
            "reason": "side effects (state/log writes, git, network) - not safe to run with synthetic stdin",
        }
    ]
    return {
        "quick": quick,
        "iterations": iters,
        "warmup": warm,
        "interleave": interleave,
        "seed": seed,
        "cooldown_ms": cooldown_ms,
        "results": results,
        "not_benchmarked": skipped,
    }


# ---------------------------------------------------------------- suite
def _read_regular_text(path):
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(path, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"suite file {path!r} is not a regular file")
        if st.st_size > MAX_SUITE_BYTES:
            raise ValueError(f"suite file {path!r} exceeds {MAX_SUITE_BYTES} bytes")
        with os.fdopen(fd, "rb") as f:
            fd = -1
            raw = f.read(MAX_SUITE_BYTES + 1)
    finally:
        if fd >= 0:
            os.close(fd)
    if len(raw) > MAX_SUITE_BYTES:
        raise ValueError(f"suite file {path!r} exceeds {MAX_SUITE_BYTES} bytes")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError as e:
        raise ValueError(f"suite file {path!r} is not valid UTF-8") from e


def parse_suite(path):
    """vald-suite.yaml の厳格サブセットリーダー。逸脱は ValueError。"""

    def val(s, ln):
        s = s.strip()
        if s.startswith('"'):
            try:
                v = json.loads(s)
            except ValueError:
                raise ValueError(f"line {ln}: bad quoted string")
            if not isinstance(v, str):
                raise ValueError(f"line {ln}: bad quoted string")
            return v
        if s.startswith("'"):  # prettier prefers 'single' quotes when the text holds "double" ones
            if len(s) < 2 or not s.endswith("'") or re.search(r"(?<!')'(?!')", s[1:-1]):
                raise ValueError(f"line {ln}: bad single-quoted string")
            return s[1:-1].replace("''", "'")
        if s.startswith("["):
            if not s.endswith("]"):
                raise ValueError(f"line {ln}: unterminated list")
            inner = s[1:-1].strip()
            return [x.strip() for x in inner.split(",") if x.strip()]
        if s in ("true", "false"):
            return s == "true"
        if s.isdigit():
            return int(s)
        if re.fullmatch(r"-[0-9]+", s):
            return int(s)
        if re.fullmatch(r"[A-Za-z0-9_.-]+", s):
            return s
        raise ValueError(f"line {ln}: unsupported value {s!r}")

    # prettier (make format) wraps a long `needs: [...]` onto `needs:` + `[` ... `]` lines: join it back.
    src, rows, i = _read_regular_text(path).splitlines(), [], 0
    while i < len(src):
        ln, raw = i + 1, src[i]
        if raw.strip() == "needs:" and i + 1 < len(src) and src[i + 1].strip().startswith("["):
            parts = [raw.rstrip()]
            while True:
                i += 1
                parts.append(src[i].strip())
                if src[i].strip().endswith("]") or i + 1 >= len(src):
                    break
            raw = " ".join(parts)
        rows.append((ln, raw))
        i += 1

    version, wls, cur, chk, in_checks = None, None, None, None, False
    for ln, raw in rows:
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        ind = len(raw) - len(raw.lstrip(" "))
        s = raw.strip()
        if ind == 0:
            if s == "workloads:":
                wls = []
            elif s.startswith("version:"):
                version = val(s[8:], ln)
            else:
                raise ValueError(f"line {ln}: unexpected top-level {s!r}")
        elif ind == 2 and s.startswith("- ") and wls is not None:
            cur = {"checks": []}
            wls.append(cur)
            in_checks = False
            k, _, v = s[2:].partition(":")
            cur[k.strip()] = val(v, ln)
        elif ind == 4 and cur is not None and not s.startswith("- "):
            k, _, v = s.partition(":")
            k = k.strip()
            if k == "checks":
                if v.strip():
                    raise ValueError(f"line {ln}: checks takes a block list")
                in_checks = True
            else:
                in_checks = False
                cur[k] = val(v, ln)
        elif ind == 6 and in_checks and s.startswith("- "):
            chk = {}
            cur["checks"].append(chk)
            k, _, v = s[2:].partition(":")
            chk[k.strip()] = val(v, ln)
        elif ind == 8 and chk is not None and in_checks:
            k, _, v = s.partition(":")
            chk[k.strip()] = val(v, ln)
        else:
            raise ValueError(f"line {ln}: unexpected structure {s!r}")
    if version != 1 or not wls:
        raise ValueError("version: 1 and a non-empty workloads: list are required")
    seen_ids = set()
    for w in wls:
        wid = w.get("id")
        if (
            not isinstance(wid, str)
            or not wid
            or not isinstance(w.get("title"), str)
            or not isinstance(w.get("quick"), bool)
            or not isinstance(w.get("needs"), list)
            or not w["checks"]
        ):
            raise ValueError(f"workload {wid!r}: id/title/quick/needs/checks required")
        if wid in seen_ids:
            raise ValueError(f"duplicate workload id {wid!r}")
        seen_ids.add(wid)
        if "timeout" in w:
            t = w["timeout"]
            if isinstance(t, bool) or not isinstance(t, int) or t <= 0:
                raise ValueError(f"workload {wid!r}: timeout must be > 0 (got {t!r})")
        for c in w["checks"]:
            if not isinstance(c.get("name"), str) or not isinstance(c.get("cmd"), str):
                raise ValueError(f"workload {wid}: check needs name and cmd")
    return wls


def bench_suite(path, quick):
    # Preserve HOME, VALD_DIR, GOPATH, GOMODCACHE from the caller environment
    env = dict(os.environ)
    env["ROOT"] = ROOT
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env.setdefault("VALD_DIR", os.path.expanduser("~/go/src/github.com/vdaas/vald"))
    wls = parse_suite(path)
    out, omitted = [], 0
    for w in wls:
        if quick and not w["quick"]:
            omitted += 1
            continue
        missing = []
        for n in w["needs"]:
            kind, _, arg = n.partition(":")
            p = arg
            for k in ("ROOT", "VALD_DIR"):
                p = p.replace("$" + k, env[k])
            if kind == "bin" and not shutil.which(arg):
                missing.append(f"command not found: {arg}")
            elif kind == "dir" and not os.path.isdir(p):
                missing.append(f"directory not found: {p}")
            elif kind == "file" and not os.path.isfile(p):
                missing.append(f"file not found: {p}")
            elif kind == "gopkg":
                d, _, pkg = p.partition("|")
                genv = dict(env, GOFLAGS="-mod=mod", GOPROXY="off")
                rc, o, to = run(
                    ["go", "-C", d, "list", "-deps", "-e", "-f", "{{if .Error}}{{.ImportPath}}{{end}}", pkg],
                    120,
                    env=genv,
                    cwd=ROOT,
                )
                if rc != 0 or o.strip():
                    missing.append(f"go deps of {pkg} not resolvable offline (module cache incomplete)")
            elif kind not in ("bin", "dir", "file"):
                raise ValueError(f"workload {w['id']}: unknown needs kind {n!r}")
        r = {"id": w["id"], "title": w["title"], "quick": w["quick"], "checks": []}
        if missing:
            r.update(status="SKIP", reason="; ".join(missing))
            out.append(r)
            continue
        status = "PASS"
        for c in w["checks"]:
            t0 = time.perf_counter()
            rc, o, to = run(["bash", "-c", c["cmd"]], w.get("timeout", 300), env=env, cwd=ROOT)
            cr = {
                "name": c["name"],
                "status": "PASS" if rc == 0 else "FAIL",
                "rc": rc,
                "seconds": round(time.perf_counter() - t0, 2),
            }
            if rc != 0:
                cr["output_tail"] = ("TIMEOUT\n" if to else "") + o[-400:]
                status = "FAIL"
            r["checks"].append(cr)
        r["status"] = status
        out.append(r)
    summ = {s: sum(1 for x in out if x["status"] == s) for s in ("PASS", "FAIL", "SKIP")}
    summ["omitted_non_quick"] = omitted
    return {"suite_file": path, "quick": quick, "workloads": out, "summary": summ}


def _tsv_cell(v):
    if v is None:
        return ""
    return str(v).replace("\t", " ").replace("\r", " ").replace("\n", " ")


def render_tsv(res):
    cols = [
        "kind",
        "name",
        "status",
        "iterations",
        "p50_ms",
        "p95_ms",
        "p99_ms",
        "min_ms",
        "max_ms",
        "iqr_ms",
        "mad_ms",
        "outlier_count",
        "cv_pct",
        "exit_codes",
        "reason",
    ]
    lines = ["\t".join(cols)]
    if "hooks" in res:
        for r in res["hooks"]:
            ecs = ",".join(str(x) for x in r.get("exit_codes", []))
            row = [
                "hook",
                r.get("name", ""),
                r.get("status", ""),
                r.get("iterations", ""),
                r.get("p50_ms", ""),
                r.get("p95_ms", ""),
                r.get("p99_ms", ""),
                r.get("min_ms", ""),
                r.get("max_ms", ""),
                r.get("iqr_ms", ""),
                r.get("mad_ms", ""),
                r.get("outlier_count", ""),
                r.get("cv_pct", ""),
                ecs,
                r.get("reason", ""),
            ]
            lines.append("\t".join(_tsv_cell(x) for x in row))
    if "suite" in res:
        for w in res["suite"]["workloads"]:
            row = [
                "suite",
                w.get("id", ""),
                w.get("status", ""),
                len(w.get("checks", [])),
                "",
                "",
                "",
                "",
                "",
                "",
                "",
                "",
                "",
                "",
                w.get("reason", w.get("title", "")),
            ]
            lines.append("\t".join(_tsv_cell(x) for x in row))
    return "\n".join(lines) + "\n"


def render_text(res):
    lines = []
    if "hooks" in res:
        m = res["hooks_meta"]
        lines.append(
            f"== hooks latency (ms), iterations={m['iterations']} warmup={m['warmup']} "
            f"interleave={m['interleave']} seed={m['seed']} cooldown_ms={m['cooldown_ms']} =="
        )
        for r in res["hooks"]:
            if r["status"] == "OK":
                lines.append(
                    f"{r['name']:<42} p50={r['p50_ms']:>8} p95={r['p95_ms']:>8} p99={r['p99_ms']:>8} "
                    f"iqr={r['iqr_ms']:>7} mad={r['mad_ms']:>7} cv={r['cv_pct']:>5}% out={r['outlier_count']} "
                    f"min={r['min_ms']:>8} max={r['max_ms']:>8} rc={r['exit_codes']}"
                )
            else:
                lines.append(f"{r['name']:<42} {r['status']}: {r.get('reason', '')}")
        for s in m["not_benchmarked"]:
            lines.append(f"not benchmarked: {s['name']} ({s['reason']})")
    if "suite" in res:
        lines.append("== suite ==")
        for w in res["suite"]["workloads"]:
            extra = f" ({w['reason']})" if w["status"] == "SKIP" else ""
            lines.append(f"{w['status']:<5} {w['id']:<4} {w['title']}{extra}")
            for c in w["checks"]:
                if c["status"] == "FAIL":
                    lines.append(f"      FAIL {c['name']} rc={c['rc']}\n{c['output_tail']}")
        lines.append(f"summary: {res['suite']['summary']}")
    return "\n".join(lines) + "\n"


def main():
    o = parse_args(sys.argv[1:])
    res, failed = {"provenance": collect_provenance(o)}, False
    if o["hooks"]:
        res["hooks_meta"] = bench_hooks(
            o["quick"],
            interleave=o["interleave"],
            seed=o["seed"],
            cooldown_ms=o["cooldown_ms"],
        )
        res["hooks"] = res["hooks_meta"]["results"]
        failed |= any(r["status"] == "FAIL" for r in res["hooks"])
    if o["suite"]:
        sf = o["suite_file"] or os.path.join(ROOT, "agent", "benchmarks", "vald-suite.yaml")
        try:
            res["suite"] = bench_suite(sf, o["quick"])
            failed |= res["suite"]["summary"]["FAIL"] > 0
        except (ValueError, OSError) as e:
            print(f"suite error: {e}", file=sys.stderr)
            sys.exit(2)

    if o["format"] == "json":
        payload = json.dumps(res, indent=2) + "\n"
    elif o["format"] == "tsv":
        payload = render_tsv(res)
    else:
        payload = render_text(res)

    if o["out"] is not None:
        try:
            write_atomic(o["out"], payload)
        except OSError as e:
            print(f"output error: {e}", file=sys.stderr)
            sys.exit(2)
    else:
        sys.stdout.write(payload)
    sys.exit(1 if failed else 0)


main()
PYEOF
)
exec python3 -I -B -c "$PY" "$@"
