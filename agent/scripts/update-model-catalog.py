#!/usr/bin/env python3
"""
update-model-catalog.py — Daily SSoT Model Catalog Updater & Multi-Objective Pareto Optimizer.

Fetches model metadata (pricing, context windows, availability) from public catalogs
(LiteLLM, OpenRouter) and local endpoints (OpenCode Go, Ollama, antigravity-model-catalog.json),
computes tier-specific Pareto-optimal model rankings across (quality, cost_efficiency, speed,
context_window) with cross-family independence between High (Maker) and XHigh (Checker), and
deterministically syncs derived configs across all 4 harnesses (pi, claude, agy, hermes).

Usage:
  update-model-catalog.py --check
  update-model-catalog.py --sync-only [--dry-run]
  update-model-catalog.py [--fetch] [--optimize] [--dry-run] [--report]
"""

import argparse
import contextlib
import copy
import datetime as dt
import errno
import fcntl
import hashlib
import http.client
import ipaddress
import json
import math
import os
import re
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path

_STDLIB_URLOPEN = urllib.request.urlopen

DERIVED_HARNESSES = ("pi", "claude", "agy", "hermes")
REQUIRED_TIERS = ("Low", "Medium", "High", "XHigh", "Max")
BARE_MODEL_HARNESSES = {"claude", "agy"}

# Harnesses that can actually host each provider's models. Feed-discovered models may never be granted
# harness_support outside this table (e.g. OpenAI models are not served by the Antigravity CLI).
PROVIDER_HARNESS_HOSTING = {
    "anthropic": {"pi", "claude", "agy", "hermes"},
    "openai": {"pi", "hermes"},
    "antigravity-cli": {"pi", "agy", "hermes"},
    "opencode-go": {"pi", "hermes"},
    "ollama": {"pi", "hermes"},
    "typesafe": {"pi"},
    "local": {"pi"},
}
# Harnesses whose model list is a closed set verified out-of-band (`agy models`): feeds never extend it.
CLOSED_HARNESSES = ("agy",)

MAX_FEED_BYTES = 16 * 1024 * 1024
MAX_JSON_DEPTH = 64
MAX_SANE_CONTEXT_WINDOW = 10_000_000
MAX_SANE_PRICE_PER_1M = 10000.0
GEMINI_ARGON_COMPACTION_THRESHOLD = 180000

INACTIVE_MODEL_STATUSES = frozenset({"deprecated", "retired"})
LIFECYCLE_DATE_FIELDS = ("sunset_at", "expiration_date", "deprecation_date", "retired_at")
LITELLM_RESERVED_KEYS = frozenset({"sample_spec", "fallback_generalizations"})
OPENROUTER_VENDOR_MAP = {
    "anthropic": "anthropic",
    "openai": "openai",
    "google": "antigravity-cli",
}
_LONE_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_EPOCH_STR_RE = re.compile(r"^\d{9,13}(?:\.\d+)?$")

_IGNORABLE_FSYNC_ERRNOS = frozenset(
    e
    for e in (
        getattr(errno, "EINVAL", None),
        getattr(errno, "EROFS", None),
        getattr(errno, "EBADF", None),
        getattr(errno, "ENOTSUP", None),
        getattr(errno, "EOPNOTSUPP", None),
    )
    if e is not None
)

_DENIED_IPV4_NETS = (
    ipaddress.IPv4Network("100.64.0.0/10"),   # RFC 6598 CGNAT / Tailscale
    ipaddress.IPv4Network("192.0.0.0/24"),    # RFC 6890 IETF Protocol Assignments
    ipaddress.IPv4Network("198.18.0.0/15"),   # RFC 2544 Benchmarking
)
_NAT64_WELL_KNOWN_NET = ipaddress.IPv6Network("64:ff9b::/96")
_NAT64_LOCAL_NET = ipaddress.IPv6Network("64:ff9b:1::/48")
_SIIT_6TO4_NET = ipaddress.IPv6Network("2002::/16")
_TEREDO_NET = ipaddress.IPv6Network("2001::/32")

_RFC9110_ETAG_RE = re.compile(r'^(?:W/)?"[\x21\x23-\x7e\x80-\xff]*"$')
_HEADER_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
_CROSS_ORIGIN_STRIP_HEADERS = frozenset({
    "authorization",
    "cookie",
    "if-none-match",
    "if-modified-since",
})

# LiteLLM keys that are not chat/coding models (video, image, audio, embeddings, containers, ...).
NON_CHAT_ID_RE = re.compile(
    r"sora|dall-e|gpt-image|image|tts|whisper|transcribe|audio|realtime|embed|moderation|"
    r"container|search|computer-use|davinci|babbage|^ft:",
    re.IGNORECASE,
)


def _is_chat_litellm_entry(model_id: str, entry: dict) -> bool:
    mode = entry.get("mode")
    if mode is not None and mode not in ("chat", "responses"):
        return False
    return NON_CHAT_ID_RE.search(model_id) is None


def find_repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def canonical_catalog_path(root: Path) -> Path:
    return root / "agent" / "models" / "catalog.json"


def _reject_json_constant(token: str) -> None:
    raise ValueError(f"non-standard JSON constant not allowed: {token!r}")


def _reject_duplicate_keys(pairs: list[tuple[str, object]]) -> dict:
    out: dict = {}
    for k, v in pairs:
        if k in out:
            raise ValueError(f"duplicate JSON object key: {k!r}")
        out[k] = v
    return out


def _check_no_surrogates(s: str) -> None:
    if _LONE_SURROGATE_RE.search(s) is not None:
        raise ValueError("lone UTF-16 surrogate not allowed in JSON string")


def _check_json_depth(obj: object, max_depth: int = MAX_JSON_DEPTH) -> None:
    stack: list[tuple[object, int]] = [(obj, 0)]
    while stack:
        cur, depth = stack.pop()
        if depth > max_depth:
            raise ValueError(f"JSON nesting depth exceeds {max_depth}")
        if isinstance(cur, str):
            _check_no_surrogates(cur)
        elif isinstance(cur, dict):
            for k, v in cur.items():
                if isinstance(k, str):
                    _check_no_surrogates(k)
                if isinstance(v, (dict, list)):
                    stack.append((v, depth + 1))
                elif isinstance(v, str):
                    _check_no_surrogates(v)
        elif isinstance(cur, list):
            for v in cur:
                if isinstance(v, (dict, list)):
                    stack.append((v, depth + 1))
                elif isinstance(v, str):
                    _check_no_surrogates(v)


def _strict_json_loads(raw: str, *, max_depth: int = MAX_JSON_DEPTH):
    try:
        data = json.loads(
            raw,
            parse_constant=_reject_json_constant,
            object_pairs_hook=_reject_duplicate_keys,
        )
    except RecursionError as exc:
        raise ValueError(f"JSON nesting depth exceeds {max_depth}") from exc
    _check_json_depth(data, max_depth=max_depth)
    return data


def _read_bounded_text(path: Path, max_bytes: int = MAX_FEED_BYTES, *, follow_symlinks: bool = False) -> str:
    flags = (
        os.O_RDONLY
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    if not follow_symlinks and hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(path, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"refusing non-regular file: {path}")
        if st.st_size > max_bytes:
            raise ValueError(f"file exceeds {max_bytes} bytes: {path}")
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, min(65536, max_bytes - total + 1))
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f"file exceeds {max_bytes} bytes: {path}")
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8")
    finally:
        os.close(fd)


def _load_json(path: Path, *, follow_symlinks: bool = False) -> dict:
    return _strict_json_loads(_read_bounded_text(path, MAX_FEED_BYTES, follow_symlinks=follow_symlinks))


def _dump_json(data: dict) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False) + "\n"


def _expand_path(p: str) -> Path:
    return Path(os.path.expanduser(p))


class SSRFBlockedError(ValueError):
    """Raised when a feed URL or its resolved/redirected address fails SSRF policy."""


def _fsync_fd(dfd: int) -> None:
    try:
        os.fsync(dfd)
    except OSError as exc:
        if exc.errno not in _IGNORABLE_FSYNC_ERRNOS:
            raise


def _fsync_dir(dir_path: Path) -> None:
    flags = (
        os.O_RDONLY
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    dfd = os.open(dir_path, flags)
    try:
        _fsync_fd(dfd)
    finally:
        os.close(dfd)


def _atomic_write_text(target: Path, content: str, mode: int | None = None) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    dir_flags = (
        os.O_RDONLY
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    dfd = os.open(target.parent, dir_flags)
    fd = -1
    tmp_name: str | None = None
    try:
        try:
            st = os.lstat(target.name, dir_fd=dfd)
            if stat.S_ISLNK(st.st_mode):
                raise OSError(errno.ELOOP, f"refusing to overwrite symlink: {target}")
            if not stat.S_ISREG(st.st_mode):
                raise OSError(errno.EINVAL, f"refusing to overwrite non-regular file: {target}")
            if mode is None:
                mode = stat.S_IMODE(st.st_mode)
        except FileNotFoundError:
            if mode is None:
                mode = 0o644
        fd, tmp_full = tempfile.mkstemp(
            prefix=f".{target.name}.",
            suffix=".tmp",
            dir=target.parent,
        )
        tmp_name = Path(tmp_full).name
        os.fchmod(fd, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
            fd = -1
            tmp_file.write(content)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        os.replace(tmp_name, target.name, src_dir_fd=dfd, dst_dir_fd=dfd)
        tmp_name = None
        _fsync_fd(dfd)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        if tmp_name is not None:
            try:
                os.unlink(tmp_name, dir_fd=dfd)
            except FileNotFoundError:
                pass
        raise
    finally:
        os.close(dfd)


def _to_decimal(val) -> Decimal | None:
    if isinstance(val, bool) or val is None:
        return None
    try:
        d = Decimal(str(val).strip())
    except (InvalidOperation, ValueError):
        return None
    if not d.is_finite() or d < 0:
        return None
    return d


def _price_per_token_to_per_1m(val) -> float | None:
    d = _to_decimal(val)
    if d is None:
        return None
    scaled = (d * Decimal("1000000")).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)
    return float(scaled)


def _price_per_1m(val, default: float = 0.0) -> float:
    d = _to_decimal(val)
    if d is None:
        return default
    return float(d.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP))


def _extract_embedded_ipv4s(ip_obj: ipaddress.IPv6Address) -> list[ipaddress.IPv4Address]:
    embedded: list[ipaddress.IPv4Address] = []
    if ip_obj.ipv4_mapped is not None:
        embedded.append(ip_obj.ipv4_mapped)
    if ip_obj in _NAT64_WELL_KNOWN_NET:
        embedded.append(ipaddress.IPv4Address(ip_obj.packed[12:16]))
    if ip_obj in _NAT64_LOCAL_NET:
        embedded.append(ipaddress.IPv4Address(ip_obj.packed[12:16]))
        embedded.append(ipaddress.IPv4Address(ip_obj.packed[6:8] + ip_obj.packed[9:11]))
    if ip_obj in _SIIT_6TO4_NET:
        embedded.append(ipaddress.IPv4Address(ip_obj.packed[2:6]))
    if ip_obj in _TEREDO_NET:
        embedded.append(ipaddress.IPv4Address(ip_obj.packed[4:8]))
        embedded.append(ipaddress.IPv4Address(bytes(b ^ 0xFF for b in ip_obj.packed[12:16])))
    return embedded


def _is_allowed_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address, *, allow_loopback: bool) -> bool:
    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj.ipv4_mapped is not None:
            return _is_allowed_ip(ip_obj.ipv4_mapped, allow_loopback=allow_loopback)
        if (
            ip_obj in _NAT64_WELL_KNOWN_NET
            or ip_obj in _NAT64_LOCAL_NET
            or ip_obj in _SIIT_6TO4_NET
            or ip_obj in _TEREDO_NET
        ):
            for v4 in _extract_embedded_ipv4s(ip_obj):
                if not _is_allowed_ip(v4, allow_loopback=False):
                    return False
            if ip_obj in _NAT64_LOCAL_NET:
                return False
    if isinstance(ip_obj, ipaddress.IPv4Address):
        if any(ip_obj in net for net in _DENIED_IPV4_NETS):
            return False
    if ip_obj.is_loopback:
        return allow_loopback
    if (
        ip_obj.is_private
        or ip_obj.is_link_local
        or ip_obj.is_reserved
        or ip_obj.is_multicast
        or ip_obj.is_unspecified
    ):
        return False
    return ip_obj.is_global


def _is_loopback_hostname(hostname: str) -> bool:
    if hostname.lower() == "localhost":
        return True
    try:
        ip_obj = ipaddress.ip_address(hostname)
    except ValueError:
        return False
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        return ip_obj.ipv4_mapped.is_loopback
    return ip_obj.is_loopback


def _validate_feed_url(url: str, *, allow_loopback_http: bool = False) -> tuple[urllib.parse.SplitResult, str, int]:
    parsed = urllib.parse.urlsplit(url if isinstance(url, str) else "")
    scheme = parsed.scheme.lower()
    if parsed.username is not None or parsed.password is not None:
        raise SSRFBlockedError(f"feed URL must not contain userinfo credentials: {url!r}")
    hostname = parsed.hostname
    if not parsed.netloc or not hostname:
        raise SSRFBlockedError(f"unsupported feed URL (must have host): {url!r}")
    try:
        port = parsed.port
    except ValueError as exc:
        raise SSRFBlockedError(f"invalid port in feed URL {url!r}: {exc}") from exc

    if scheme == "https":
        effective_port = port or 443
    elif scheme == "http":
        if not (allow_loopback_http and _is_loopback_hostname(hostname)):
            raise SSRFBlockedError(f"unsupported/insecure feed URL (https required): {url!r}")
        effective_port = port or 80
    else:
        raise SSRFBlockedError(f"unsupported feed URL scheme {scheme!r}: {url!r}")

    try:
        ip_obj = ipaddress.ip_address(hostname)
    except ValueError:
        ip_obj = None
    if ip_obj is not None and not _is_allowed_ip(ip_obj, allow_loopback=allow_loopback_http):
        raise SSRFBlockedError(f"blocked non-public IP literal in feed URL: {url!r}")
    return parsed, hostname, effective_port


def _resolve_and_validate_host(hostname: str, port: int, *, allow_loopback: bool = False) -> list[tuple]:
    infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    if not infos:
        raise OSError(f"no address info for {hostname}:{port}")
    for info in infos:
        raw_addr = info[4][0].split("%", 1)[0]
        ip_obj = ipaddress.ip_address(raw_addr)
        if not _is_allowed_ip(ip_obj, allow_loopback=allow_loopback):
            raise SSRFBlockedError(f"blocked non-public IP {raw_addr} resolved for host {hostname}")
    return infos


class _PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, host, port=None, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, *, allow_loopback: bool = False):
        super().__init__(host, port=port, timeout=timeout, source_address=source_address)
        self._allow_loopback = allow_loopback

    def connect(self):
        infos = _resolve_and_validate_host(self.host, self.port, allow_loopback=self._allow_loopback)
        last_exc: OSError | None = None
        sock = None
        for af, socktype, proto, _, sockaddr in infos:
            try:
                sock = socket.socket(af, socktype, proto)
                if self.timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                    sock.settimeout(self.timeout)
                if self.source_address:
                    sock.bind(self.source_address)
                sock.connect(sockaddr)
                break
            except OSError as exc:
                last_exc = exc
                if sock is not None:
                    sock.close()
                    sock = None
        if sock is None:
            raise last_exc or OSError(f"unable to connect to {self.host}:{self.port}")
        if self._tunnel_host:
            sock.close()
            raise SSRFBlockedError("HTTP proxy tunneling is disabled")
        self.sock = sock


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, port=None, *, context=None, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, allow_loopback: bool = False):
        super().__init__(host, port=port, context=context, timeout=timeout, source_address=source_address)
        self._allow_loopback = allow_loopback

    def connect(self):
        infos = _resolve_and_validate_host(self.host, self.port, allow_loopback=self._allow_loopback)
        last_exc: OSError | None = None
        sock = None
        for af, socktype, proto, _, sockaddr in infos:
            try:
                sock = socket.socket(af, socktype, proto)
                if self.timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                    sock.settimeout(self.timeout)
                if self.source_address:
                    sock.bind(self.source_address)
                sock.connect(sockaddr)
                break
            except OSError as exc:
                last_exc = exc
                if sock is not None:
                    sock.close()
                    sock = None
        if sock is None:
            raise last_exc or OSError(f"unable to connect to {self.host}:{self.port}")
        if self._tunnel_host:
            sock.close()
            raise SSRFBlockedError("HTTPS proxy tunneling is disabled")
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class _PinnedHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, *, allow_loopback: bool = False):
        super().__init__()
        self._allow_loopback = allow_loopback

    def http_open(self, req):
        return self.do_open(
            lambda host, **kw: _PinnedHTTPConnection(host, allow_loopback=self._allow_loopback, **kw),
            req,
        )


class _PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, context=None, *, allow_loopback: bool = False):
        ctx = context or ssl.create_default_context()
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        super().__init__(context=ctx)
        self._allow_loopback = allow_loopback

    def https_open(self, req):
        return self.do_open(
            lambda host, **kw: _PinnedHTTPSConnection(host, allow_loopback=self._allow_loopback, **kw),
            req,
            context=self._context,
        )


def _url_origin(parsed: urllib.parse.SplitResult) -> tuple[str, str, int]:
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower()
    port = parsed.port or (443 if scheme == "https" else 80)
    return scheme, host, port


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, *, allow_loopback_http: bool = False, max_hops: int = 3):
        super().__init__()
        self._allow_loopback_http = allow_loopback_http
        self._max_hops = max_hops
        self.max_redirections = max_hops

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        hops = int(getattr(req, "_safe_redirect_hops", 0)) + 1
        if hops > self._max_hops:
            raise SSRFBlockedError(f"blocked redirect exceeding max_hops={self._max_hops}: {newurl!r}")
        src_parsed = urllib.parse.urlsplit(req.full_url)
        abs_url = urllib.parse.urljoin(req.full_url, newurl)
        src_scheme = src_parsed.scheme.lower()
        dst_parsed, hostname, port = _validate_feed_url(abs_url, allow_loopback_http=self._allow_loopback_http)
        if src_scheme == "https" and dst_parsed.scheme.lower() != "https":
            raise SSRFBlockedError(f"blocked HTTPS->HTTP downgrade redirect to {abs_url!r}")
        _resolve_and_validate_host(hostname, port, allow_loopback=self._allow_loopback_http)
        new_req = super().redirect_request(req, fp, code, msg, headers, abs_url)
        if new_req is not None:
            new_req._safe_redirect_hops = hops
            if _url_origin(src_parsed) != _url_origin(dst_parsed):
                for hdr_dict in (new_req.headers, new_req.unredirected_hdrs):
                    for k in [k for k in hdr_dict if k.lower() in _CROSS_ORIGIN_STRIP_HEADERS]:
                        hdr_dict.pop(k, None)
        return new_req


def _build_safe_opener(*, allow_loopback_http: bool = False) -> urllib.request.OpenerDirector:
    opener = urllib.request.OpenerDirector()
    opener.add_handler(urllib.request.ProxyHandler({}))
    opener.add_handler(_SafeRedirectHandler(allow_loopback_http=allow_loopback_http, max_hops=3))
    opener.add_handler(_PinnedHTTPSHandler(allow_loopback=allow_loopback_http))
    if allow_loopback_http:
        opener.add_handler(_PinnedHTTPHandler(allow_loopback=True))
    opener.add_handler(urllib.request.HTTPDefaultErrorHandler())
    opener.add_handler(urllib.request.HTTPErrorProcessor())
    return opener


def _is_valid_etag(etag: object) -> bool:
    return isinstance(etag, str) and bool(_RFC9110_ETAG_RE.fullmatch(etag))


def _is_safe_header_value(val: object) -> bool:
    return isinstance(val, str) and bool(val) and _HEADER_CTRL_RE.search(val) is None


def _tighten_resp_socket_timeout(resp, remaining: float) -> None:
    fp = getattr(resp, "fp", None)
    raw_sock = getattr(fp, "raw", None)
    sock = getattr(raw_sock, "_sock", None) or getattr(fp, "_sock", None)
    if sock is not None and hasattr(sock, "settimeout"):
        try:
            sock.settimeout(max(0.001, remaining))
        except OSError:
            pass


def _read_cache_meta(meta_path: Path) -> dict:
    if not meta_path.is_file():
        return {}
    try:
        data = _strict_json_loads(_read_bounded_text(meta_path, MAX_FEED_BYTES))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _parse_lifecycle_date(val) -> dt.date | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, dt.datetime):
        if val.tzinfo is not None:
            return val.astimezone(dt.timezone.utc).date()
        return val.date()
    if isinstance(val, dt.date):
        return val
    if isinstance(val, (int, float)):
        fval = float(val)
        if not math.isfinite(fval) or fval <= 0:
            return None
        if fval > 1e11:
            fval /= 1000.0
        try:
            return dt.datetime.fromtimestamp(fval, tz=dt.timezone.utc).date()
        except (OverflowError, OSError, ValueError):
            return None
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        if _ISO_DATE_RE.fullmatch(s):
            try:
                return dt.date.fromisoformat(s)
            except ValueError:
                return None
        iso_s = s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s
        try:
            parsed = dt.datetime.fromisoformat(iso_s)
            if parsed.tzinfo is not None:
                return parsed.astimezone(dt.timezone.utc).date()
            return parsed.date()
        except ValueError:
            pass
        if _EPOCH_STR_RE.fullmatch(s):
            return _parse_lifecycle_date(float(s))
    return None


def _is_model_retired_or_sunset(
    meta: dict,
    *,
    today: dt.date | None = None,
) -> tuple[bool, str | None]:
    if not isinstance(meta, dict):
        return False, None
    ref_today = today if today is not None else dt.datetime.now(dt.timezone.utc).date()
    status = str(meta.get("status") or "").strip().lower()
    if status in INACTIVE_MODEL_STATUSES:
        return True, f"status={status}"
    if meta.get("deprecated") is True:
        return True, "deprecated=true"
    for field in LIFECYCLE_DATE_FIELDS:
        parsed = _parse_lifecycle_date(meta.get(field))
        if parsed is not None and parsed <= ref_today:
            return True, f"{field}={parsed.isoformat()}"
    return False, None


def _ingest_lifecycle_metadata(
    target: dict,
    src_entry: dict,
    *,
    source_name: str,
    model_key: str,
    notes: list[str],
    today: dt.date | None = None,
) -> bool:
    if not isinstance(target, dict) or not isinstance(src_entry, dict):
        return False
    ref_today = today if today is not None else dt.datetime.now(dt.timezone.utc).date()
    changed = False

    for field in ("deprecation_date", "expiration_date", "sunset_at", "retired_at"):
        parsed = _parse_lifecycle_date(src_entry.get(field))
        if parsed is not None:
            iso = parsed.isoformat()
            if target.get(field) != iso:
                target[field] = iso
                notes.append(f"{source_name}: lifecycle {model_key} {field}={iso}")
                changed = True

    succ = src_entry.get("successor_model")
    if not (isinstance(succ, str) and succ.strip()):
        succ = src_entry.get("replacement_model")
    if isinstance(succ, str) and succ.strip():
        succ_clean = succ.strip()
        if target.get("successor_model") != succ_clean:
            target["successor_model"] = succ_clean
            notes.append(f"{source_name}: lifecycle {model_key} successor_model={succ_clean}")
            changed = True

    src_status = str(src_entry.get("status") or "").strip().lower()
    src_deprecated = src_entry.get("deprecated") is True

    past_retired_date = False
    for field in ("retired_at", "sunset_at", "expiration_date"):
        d = _parse_lifecycle_date(src_entry.get(field)) or _parse_lifecycle_date(target.get(field))
        if d is not None and d <= ref_today:
            past_retired_date = True
            break

    dep_date = _parse_lifecycle_date(src_entry.get("deprecation_date")) or _parse_lifecycle_date(
        target.get("deprecation_date")
    )
    past_dep_date = dep_date is not None and dep_date <= ref_today

    desired_status: str | None = None
    if src_status == "retired" or past_retired_date:
        desired_status = "retired"
    elif src_status == "deprecated" or src_deprecated or past_dep_date:
        desired_status = "deprecated"

    if desired_status is not None:
        cur_status = str(target.get("status") or "").strip().lower()
        if cur_status != "retired" and cur_status != desired_status:
            target["status"] = desired_status
            notes.append(f"{source_name}: lifecycle {model_key} status={cur_status or 'unknown'}->{desired_status}")
            changed = True

    return changed


def _safe_merge_context_window(
    existing: int,
    incoming: object,
    *,
    max_sane: int = MAX_SANE_CONTEXT_WINDOW,
    max_jump_factor: float = 10.0,
) -> tuple[int, str | None]:
    cur = existing if (isinstance(existing, int) and not isinstance(existing, bool) and existing > 0) else 0
    if isinstance(incoming, bool) or not isinstance(incoming, int):
        return cur, f"context-guard: non-integer incoming context_window {incoming!r}"
    if incoming <= 0:
        return cur, f"context-guard: non-positive context_window {incoming}"
    if incoming > max_sane:
        return cur, f"context-guard: context_window {incoming} exceeds max_sane {max_sane}"
    if cur > 0 and incoming > cur * max_jump_factor:
        return cur, f"context-guard: context_window jump {cur} -> {incoming} exceeds {max_jump_factor}x"
    return max(cur, incoming), None


def _clamp_candidate_context(
    raw_ctx: object,
    raw_max_out: object,
    *,
    default_ctx: int,
    default_out: int,
    max_sane: int = MAX_SANE_CONTEXT_WINDOW,
) -> tuple[int, int]:
    if isinstance(raw_ctx, int) and not isinstance(raw_ctx, bool) and raw_ctx > 0:
        ctx = min(raw_ctx, max_sane)
    else:
        ctx = min(default_ctx, max_sane)
    if isinstance(raw_max_out, int) and not isinstance(raw_max_out, bool) and raw_max_out > 0:
        max_out = min(raw_max_out, ctx)
    else:
        max_out = min(default_out, ctx)
    return ctx, max_out


def _is_feed_truncated(
    count: int,
    *,
    min_count: int = 0,
    prev_count: int | None = None,
    max_shrink_ratio: float = 0.5,
) -> tuple[bool, str | None]:
    if isinstance(count, bool) or not isinstance(count, int) or count < 0:
        return True, f"invalid feed entry count: {count!r}"
    if min_count > 0 and count < min_count:
        return True, f"feed truncated: {count} entries < min_count {min_count}"
    if (
        prev_count is not None
        and not isinstance(prev_count, bool)
        and isinstance(prev_count, int)
        and prev_count > 0
        and max_shrink_ratio > 0
        and count < prev_count * max_shrink_ratio
    ):
        return True, f"feed truncated: {count} entries < {max_shrink_ratio:.2f} * prev_count {prev_count}"
    return False, None


def _default_feed_entry_count(data: object) -> int:
    if isinstance(data, dict):
        if isinstance(data.get("data"), list):
            return len(data["data"])
        if isinstance(data.get("models"), list):
            return len(data["models"])
        return len(data)
    if isinstance(data, list):
        return len(data)
    return 0


def _fetch_json_source(
    url: str,
    fixture_env: str,
    cache_path: Path,
    timeout: float = 5.0,
    *,
    allow_loopback_http: bool = False,
    total_timeout: float | None = None,
    min_entries: int = 0,
    entry_counter=None,
    max_shrink_ratio: float = 0.5,
):
    fixture = os.environ.get(fixture_env, "").strip()
    if fixture:
        fp = _expand_path(fixture)
        if fp.is_file():
            return _load_json(fp), f"fixture:{fp}"
        raise FileNotFoundError(f"{fixture_env} points to missing file: {fp}")

    if os.environ.get("MODEL_CATALOG_OFFLINE", "").strip() in ("1", "true", "yes"):
        return None, "offline-skipped"

    _, hostname, port = _validate_feed_url(url, allow_loopback_http=allow_loopback_http)
    meta_path = cache_path.with_name(cache_path.name + ".meta.json")
    headers = {
        "User-Agent": "dotfiles-model-catalog-updater/1.0",
        "Accept": "application/json",
        "Accept-Encoding": "identity",
    }
    if cache_path.is_file():
        meta = _read_cache_meta(meta_path)
        if _is_valid_etag(meta.get("etag")):
            headers["If-None-Match"] = meta["etag"]
        if _is_safe_header_value(meta.get("last_modified")):
            headers["If-Modified-Since"] = meta["last_modified"]

    eff_total_timeout = float(total_timeout) if total_timeout is not None else max(float(timeout) * 3.0, 15.0)
    deadline = time.monotonic() + eff_total_timeout
    req = urllib.request.Request(url, headers=headers)
    try:
        _resolve_and_validate_host(hostname, port, allow_loopback=allow_loopback_http)
        if urllib.request.urlopen is not _STDLIB_URLOPEN:
            ctx_mgr = urllib.request.urlopen(req, timeout=timeout)
        else:
            opener = _build_safe_opener(allow_loopback_http=allow_loopback_http)
            ctx_mgr = opener.open(req, timeout=timeout)

        with ctx_mgr as resp:
            if getattr(resp, "status", None) == 304 and cache_path.is_file():
                return _load_json(cache_path), f"not-modified:{url}"
            resp_headers = getattr(resp, "headers", None)
            if resp_headers is not None:
                content_enc = str(resp_headers.get("Content-Encoding") or "").strip().lower()
                if content_enc and content_enc != "identity":
                    raise ValueError(f"unsupported Content-Encoding: {content_enc!r}")
                cl_raw = resp_headers.get("Content-Length")
                if cl_raw is not None:
                    try:
                        cl_val = int(str(cl_raw).strip())
                    except ValueError as exc:
                        raise ValueError(f"invalid Content-Length: {cl_raw!r}") from exc
                    if cl_val < 0 or cl_val > MAX_FEED_BYTES:
                        raise ValueError(f"feed Content-Length {cl_val} exceeds {MAX_FEED_BYTES} bytes")

            chunks: list[bytes] = []
            total = 0
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"feed fetch exceeded total deadline ({eff_total_timeout:.1f}s)")
                _tighten_resp_socket_timeout(resp, remaining)
                chunk = resp.read(min(65536, MAX_FEED_BYTES - total + 1))
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_FEED_BYTES:
                    raise ValueError(f"feed response exceeds {MAX_FEED_BYTES} bytes")
                chunks.append(chunk)
            raw_bytes = b"".join(chunks)
            raw = raw_bytes.decode("utf-8")
            data = _strict_json_loads(raw)
            if min_entries > 0 or entry_counter is not None:
                counter = entry_counter or _default_feed_entry_count
                entry_count = counter(data)
                prev_count: int | None = None
                if cache_path.is_file():
                    try:
                        prev_count = counter(_load_json(cache_path))
                    except Exception:
                        prev_count = None
                truncated, trunc_reason = _is_feed_truncated(
                    entry_count,
                    min_count=min_entries,
                    prev_count=prev_count,
                    max_shrink_ratio=max_shrink_ratio,
                )
                if truncated:
                    raise ValueError(trunc_reason or "feed truncated")
            _atomic_write_text(cache_path, raw)
            if resp_headers is not None:
                etag = resp_headers.get("ETag")
                last_mod = resp_headers.get("Last-Modified")
                meta_out: dict[str, str] = {}
                if _is_valid_etag(etag):
                    meta_out["etag"] = etag
                if _is_safe_header_value(last_mod):
                    meta_out["last_modified"] = last_mod
                if meta_out:
                    meta_out["fetched_at"] = (
                        dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
                    )
                    meta_out["sha256"] = hashlib.sha256(raw_bytes).hexdigest()
                    _atomic_write_text(meta_path, _dump_json(meta_out))
            return data, f"live:{url}"
    except SSRFBlockedError:
        raise
    except urllib.error.HTTPError as exc:
        if exc.code == 304 and cache_path.is_file():
            try:
                return _load_json(cache_path), f"not-modified:{url}"
            except Exception:
                pass
        if cache_path.is_file():
            try:
                return _load_json(cache_path), f"cache:{cache_path} ({exc})"
            except Exception:
                pass
        return None, f"unavailable:{exc}"
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, UnicodeDecodeError, ValueError, OSError) as exc:
        if cache_path.is_file():
            try:
                return _load_json(cache_path), f"cache:{cache_path} ({exc})"
            except Exception:
                pass
        return None, f"unavailable:{exc}"


def _infer_family(model_key: str) -> str:
    low = model_key.lower()
    if "claude" in low or low.startswith("anthropic/"):
        return "anthropic"
    if "gemini" in low or "google/" in low:
        return "google"
    if "gpt-" in low or low.startswith("openai/") or "/o3" in low or "/o4" in low:
        return "openai"
    if "deepseek" in low:
        return "deepseek"
    if "qwen" in low:
        return "qwen"
    if "kimi" in low or "moonshot" in low:
        return "moonshot"
    if low.startswith("ollama/") or low.startswith("local/"):
        return "local"
    return model_key.split("/", 1)[0] if "/" in model_key else "unknown"


def _heuristic_scores_from_metadata(model_id: str, ctx: int, inp_1m: float, out_1m: float, reasoning: bool) -> dict:
    low = model_id.lower()
    if any(k in low for k in ("fable", "opus", "astra", "pro", "o3", "o1")):
        base_coding, base_reason, base_speed = 93.0, 95.0, 58.0
    elif any(k in low for k in ("sonnet", "sol", "argon", "max", "coder")):
        base_coding, base_reason, base_speed = 91.0, 89.0, 75.0
    elif any(k in low for k in ("flash", "haiku", "hydrogen", "mini", "nano", "lite")):
        base_coding, base_reason, base_speed = 82.0, 80.0, 93.0
    else:
        base_coding, base_reason, base_speed = 78.0, 76.0, 75.0

    if reasoning:
        base_reason = min(99.0, base_reason + 2.0)
    if out_1m > 20.0:
        base_speed = max(35.0, base_speed - 10.0)
    if ctx >= 1000000:
        base_coding = min(98.0, base_coding + 1.0)
    return {
        "coding": round(base_coding, 2),
        "reasoning": round(base_reason, 2),
        "speed": round(base_speed, 2),
    }


# Providers whose models LiteLLM/OpenRouter list under their own (direct) vendor id. Subscription/local
# providers (opencode-go, ollama, ...) re-host models with their own limits and pricing, so matching them
# by bare model id would import another vendor's context window and price.
DIRECT_FEED_PROVIDERS = ("anthropic", "openai", "antigravity-cli")


def _match_litellm_entry(model_key: str, meta: dict, litellm_data: dict):
    mid = meta.get("model_id", "")
    prov = meta.get("provider", "")
    if prov not in DIRECT_FEED_PROVIDERS:
        return None
    candidates = [model_key, mid, f"{prov}/{mid}"]
    if prov == "antigravity-cli":
        candidates.append(f"gemini/{mid}")
    for key in candidates:
        if key in LITELLM_RESERVED_KEYS:
            continue
        if key in litellm_data and isinstance(litellm_data[key], dict):
            return litellm_data[key]
    return None


def _candidate_eligible_tiers(feed_entry: dict, heuristic_tiers: list[str]) -> list[str]:
    """Heuristic-only scores are guesses: such candidates are recorded but stay out of every tier pool
    until a curator (or a feed carrying explicit `scores`) promotes them."""
    if not isinstance(feed_entry.get("scores"), dict):
        return []
    tiers = feed_entry.get("eligible_tiers")
    return list(tiers) if isinstance(tiers, list) else heuristic_tiers


def _discovered_harness_support(provider: str, requested) -> list[str]:
    hosted = PROVIDER_HARNESS_HOSTING.get(provider, set())
    default = sorted(hosted - set(CLOSED_HARNESSES), key=DERIVED_HARNESSES.index)
    if isinstance(requested, list) and requested:
        default = [h for h in requested if h in hosted and h not in CLOSED_HARNESSES]
    return default


# Built-in opencode-go models in @earendil-works/pi-ai already carry verified api,
# contextWindow, maxTokens, thinkingLevelMap, and cost. Re-defining them under
# models.json `models[]` replaces and downgrades the built-in definitions.
_BUILTIN_OPENCODE_GO_FALLBACK_IDS = frozenset({
    "beam-free", "claude-haiku-5-5", "deepseek-v4-pro", "deepseek-v4.1-flash",
    "gemini-4-argon", "gemini-decision-1", "gemini-embedding-2", "glm-5.3",
    "glm-5.3-flash", "gpt-5.6-luna", "gpt-6-luna", "gpt-6-luna-decision",
    "grok-4.7", "hungerg-free", "hy3", "hy4", "hy4-flash-free", "hy4-preview",
    "iceman-contributor-free", "jev-1.14", "kimi-k2.7-code", "kimi-k3",
    "kimi-k3.1-pro", "longcat-2.0", "longcat-2.5", "longcat-2.5-free",
    "mimo-v2.6-flash", "mimo-v2.6-pro", "minimax-m3", "minimax-m3.1-flash",
    "muse-spark-1.2-contributor", "muse-spark-1.3-contributor",
    "qwen3-embedding-8b", "qwen3.7-plus", "qwen3.8-flash", "qwen3.8-max",
    "qwen4-max", "step-5-preview", "text-embedding-3-small",
})


def _builtin_pi_opencode_go_ids() -> frozenset[str]:
    candidates = [
        Path.home() / ".bun/install/global/node_modules/@earendil-works/pi-ai/dist/providers/data/opencode-go.json",
    ]
    for p in candidates:
        if p.is_file():
            try:
                data = _strict_json_loads(_read_bounded_text(p, MAX_FEED_BYTES, follow_symlinks=True))
                ids = set(_BUILTIN_OPENCODE_GO_FALLBACK_IDS)
                for items in data.values():
                    if isinstance(items, dict):
                        for m in items.values():
                            if isinstance(m, dict) and isinstance(m.get("id"), str):
                                ids.add(m["id"])
                return frozenset(ids)
            except Exception:
                pass
    return _BUILTIN_OPENCODE_GO_FALLBACK_IDS


def _ensure_pi_provider_model(catalog: dict, provider: str, model_id: str, name: str, ctx: int, max_out: int, reasoning: bool):
    pi_providers = catalog.setdefault("pi_providers", {})
    if provider not in pi_providers:
        return
    if provider == "opencode-go" and model_id in _builtin_pi_opencode_go_ids():
        return
    models = pi_providers[provider].setdefault("models", [])
    existing = next((m for m in models if m.get("id") == model_id), None)
    safe_ctx = min(max(int(ctx or 65536), 4096), MAX_SANE_CONTEXT_WINDOW)
    safe_out = min(max(int(max_out or 8192), 1), safe_ctx)
    if existing is None:
        entry = {
            "id": model_id,
            "name": name,
            "contextWindow": safe_ctx,
            "maxTokens": safe_out,
        }
        if reasoning:
            entry["reasoning"] = True
        models.append(entry)
    else:
        existing["contextWindow"] = max(int(existing.get("contextWindow", 0)), safe_ctx)
        existing["maxTokens"] = min(max(int(existing.get("maxTokens", 0)), safe_out), existing["contextWindow"])


def fetch_and_merge(catalog: dict, timeout: float = 5.0, *, today: dt.date | None = None) -> list[str]:
    notes = []
    ref_today = today if today is not None else dt.datetime.now(dt.timezone.utc).date()
    sources = catalog.get("update_sources") or {}
    cache_dir = _expand_path(sources.get("cache_dir", "~/.cache/pi/model-catalog"))
    models = catalog.setdefault("models", {})
    litellm_priced: set[str] = set()

    # 1. LiteLLM model prices and context windows
    litellm_data, litellm_src = _fetch_json_source(
        sources.get("litellm_url", ""),
        "MODEL_CATALOG_LITELLM_FIXTURE",
        cache_dir / "litellm_prices.json",
        timeout=timeout,
        min_entries=20,
        entry_counter=lambda d: sum(
            1 for k, v in d.items() if k not in LITELLM_RESERVED_KEYS and isinstance(v, dict)
        )
        if isinstance(d, dict)
        else 0,
    )
    notes.append(f"litellm: {litellm_src}")
    if isinstance(litellm_data, dict):
        for full_id, meta in models.items():
            entry = _match_litellm_entry(full_id, meta, litellm_data)
            if not entry:
                continue
            _ingest_lifecycle_metadata(
                meta,
                entry,
                source_name="litellm",
                model_key=full_id,
                notes=notes,
                today=ref_today,
            )
            inp_tok = entry.get("input_cost_per_token")
            out_tok = entry.get("output_cost_per_token")
            inp_1m_upd = _price_per_token_to_per_1m(inp_tok)
            out_1m_upd = _price_per_token_to_per_1m(out_tok)
            if (inp_1m_upd is not None and inp_1m_upd > MAX_SANE_PRICE_PER_1M) or (
                out_1m_upd is not None and out_1m_upd > MAX_SANE_PRICE_PER_1M
            ):
                notes.append(
                    f"litellm: price-guard rejected {full_id} ({inp_1m_upd}/{out_1m_upd} > {MAX_SANE_PRICE_PER_1M})"
                )
            elif inp_1m_upd is not None and out_1m_upd is not None:
                meta.setdefault("pricing", {})
                meta["pricing"]["input_per_1m"] = inp_1m_upd
                meta["pricing"]["output_per_1m"] = out_1m_upd
                cr_1m = _price_per_token_to_per_1m(entry.get("cache_read_input_token_cost"))
                cw_1m = _price_per_token_to_per_1m(entry.get("cache_creation_input_token_cost"))
                if cr_1m is not None and cr_1m <= MAX_SANE_PRICE_PER_1M:
                    meta["pricing"]["cache_read_per_1m"] = cr_1m
                if cw_1m is not None and cw_1m <= MAX_SANE_PRICE_PER_1M:
                    meta["pricing"]["cache_write_per_1m"] = cw_1m
                litellm_priced.add(full_id)
            max_in = entry.get("max_input_tokens") if entry.get("max_input_tokens") is not None else entry.get("max_tokens")
            if max_in is not None:
                new_ctx, ctx_note = _safe_merge_context_window(int(meta.get("context_window") or 0), max_in)
                meta["context_window"] = new_ctx
                if ctx_note:
                    notes.append(f"litellm: {full_id} {ctx_note}")

        # Ingest explicit catalog candidate additions from LiteLLM (direct Anthropic/OpenAI candidates)
        for key, entry in litellm_data.items():
            if not isinstance(entry, dict) or key in LITELLM_RESERVED_KEYS:
                continue
            prov = key.split("/", 1)[0] if "/" in key else ""
            if prov not in ("anthropic", "openai") or "/" not in key:
                continue
            if key in models:
                continue
            mid = key.split("/", 1)[1]
            if not _is_chat_litellm_entry(mid, entry):
                continue
            is_inactive, inactive_reason = _is_model_retired_or_sunset(entry, today=ref_today)
            if is_inactive:
                notes.append(f"litellm: skipped inactive candidate {key} ({inactive_reason})")
                continue
            inp_1m = _price_per_token_to_per_1m(entry.get("input_cost_per_token")) or 0.0
            out_1m = _price_per_token_to_per_1m(entry.get("output_cost_per_token")) or 0.0
            if inp_1m > MAX_SANE_PRICE_PER_1M or out_1m > MAX_SANE_PRICE_PER_1M:
                notes.append(f"litellm: price-guard skipped candidate {key} ({inp_1m}/{out_1m} > {MAX_SANE_PRICE_PER_1M})")
                continue
            cr_1m = _price_per_token_to_per_1m(entry.get("cache_read_input_token_cost")) or 0.0
            cw_1m = _price_per_token_to_per_1m(entry.get("cache_creation_input_token_cost")) or 0.0
            if cr_1m > MAX_SANE_PRICE_PER_1M:
                cr_1m = 0.0
            if cw_1m > MAX_SANE_PRICE_PER_1M:
                cw_1m = 0.0
            ctx, max_out = _clamp_candidate_context(
                entry.get("max_input_tokens") or entry.get("max_tokens"),
                entry.get("max_output_tokens"),
                default_ctx=200000,
                default_out=32768,
            )
            scores = (
                _sanitize_scores(entry.get("scores"))
                if isinstance(entry.get("scores"), dict)
                else _heuristic_scores_from_metadata(mid, ctx, inp_1m, out_1m, bool(entry.get("supports_reasoning", True)))
            )
            elig = _candidate_eligible_tiers(entry, ["Low", "Medium"] if out_1m <= 5.5 else ["High", "XHigh"] if out_1m <= 20.0 else ["XHigh", "Max"])
            models[key] = {
                "provider": prov,
                "model_id": mid,
                "family": _infer_family(key),
                "display_name": entry.get("display_name") or mid,
                "harness_support": _discovered_harness_support(prov, entry.get("harness_support")),
                "eligible_tiers": elig,
                "reasoning": bool(entry.get("supports_reasoning", True)),
                "context_window": ctx,
                "max_output_tokens": min(max_out, ctx),
                "compaction_threshold": 250000 if prov == "openai" else (90000 if "haiku" in mid else None),
                "pricing": {
                    "input_per_1m": inp_1m,
                    "output_per_1m": out_1m,
                    "cache_read_per_1m": cr_1m,
                    "cache_write_per_1m": cw_1m,
                    "subscription_included": False,
                },
                "scores": scores,
                "status": "candidate",
                "source": "litellm",
            }
            _ingest_lifecycle_metadata(
                models[key],
                entry,
                source_name="litellm",
                model_key=key,
                notes=notes,
                today=ref_today,
            )
            if inp_1m > 0 or out_1m > 0:
                litellm_priced.add(key)
            notes.append(f"litellm: discovered candidate {key}")

    # 2. OpenRouter /api/v1/models
    or_data, or_src = _fetch_json_source(
        sources.get("openrouter_url", ""),
        "MODEL_CATALOG_OPENROUTER_FIXTURE",
        cache_dir / "openrouter_models.json",
        timeout=timeout,
        min_entries=20,
        entry_counter=lambda d: sum(1 for item in d["data"] if isinstance(item, dict))
        if isinstance(d, dict) and isinstance(d.get("data"), list)
        else 0,
    )
    notes.append(f"openrouter: {or_src}")
    if isinstance(or_data, dict) and isinstance(or_data.get("data"), list):
        # Build tail index ONLY over DIRECT_FEED_PROVIDERS with explicit precedence
        # ("anthropic", "openai", "antigravity-cli") so mirror/subscription entries never shadow direct ones.
        by_tail: dict[str, tuple[str, dict]] = {}
        for prov in DIRECT_FEED_PROVIDERS:
            for k, v in models.items():
                if not isinstance(v, dict) or v.get("provider") != prov:
                    continue
                t = k.split("/", 1)[-1]
                if t not in by_tail:
                    by_tail[t] = (k, v)
        for item in or_data["data"]:
            if not isinstance(item, dict):
                continue
            oid = str(item.get("id", "")).strip()
            if not oid:
                continue
            target_key: str | None = None
            target: dict | None = None
            if "/" in oid:
                or_vendor, tail = oid.split("/", 1)
                or_vendor_low = or_vendor.lower()
                mapped_prov = OPENROUTER_VENDOR_MAP.get(or_vendor_low)
                if mapped_prov is not None:
                    mapped_key = f"{mapped_prov}/{tail}"
                    cand = models.get(mapped_key)
                    if isinstance(cand, dict) and cand.get("provider") == mapped_prov:
                        if or_vendor_low == "google" and (cand.get("family") or _infer_family(mapped_key)) != "google":
                            continue
                        target_key, target = mapped_key, cand
                    elif tail in by_tail:
                        bt_key, bt_meta = by_tail[tail]
                        if bt_meta.get("provider") == mapped_prov:
                            if or_vendor_low == "google" and (bt_meta.get("family") or _infer_family(bt_key)) != "google":
                                continue
                            target_key, target = bt_key, bt_meta
                elif (
                    oid in models
                    and isinstance(models[oid], dict)
                    and models[oid].get("provider") in DIRECT_FEED_PROVIDERS
                ):
                    target_key, target = oid, models[oid]
            elif oid in by_tail:
                target_key, target = by_tail[oid]

            if not target or not target_key or target.get("provider") not in DIRECT_FEED_PROVIDERS:
                continue

            _ingest_lifecycle_metadata(
                target,
                item,
                source_name="openrouter",
                model_key=target_key,
                notes=notes,
                today=ref_today,
            )
            if item.get("context_length") is not None:
                new_ctx, ctx_note = _safe_merge_context_window(
                    int(target.get("context_window") or 0),
                    item.get("context_length"),
                )
                target["context_window"] = new_ctx
                if ctx_note:
                    notes.append(f"openrouter: {target_key} {ctx_note}")
            pricing = item.get("pricing") or {}
            p_in = _price_per_token_to_per_1m(pricing.get("prompt"))
            p_out = _price_per_token_to_per_1m(pricing.get("completion"))
            if (p_in is not None and p_in > MAX_SANE_PRICE_PER_1M) or (
                p_out is not None and p_out > MAX_SANE_PRICE_PER_1M
            ):
                notes.append(
                    f"openrouter: price-guard rejected {target_key} ({p_in}/{p_out} > {MAX_SANE_PRICE_PER_1M})"
                )
            elif p_in is not None and p_out is not None and (p_in > 0 or p_out > 0):
                existing_pricing = target.setdefault("pricing", {})
                p_cr = _price_per_token_to_per_1m(pricing.get("input_cache_read"))
                p_cw = _price_per_token_to_per_1m(pricing.get("input_cache_write"))
                if p_cr is not None and p_cr > MAX_SANE_PRICE_PER_1M:
                    p_cr = None
                if p_cw is not None and p_cw > MAX_SANE_PRICE_PER_1M:
                    p_cw = None
                old_in = float(existing_pricing.get("input_per_1m") or 0.0)
                old_out = float(existing_pricing.get("output_per_1m") or 0.0)
                if old_in > 0 and p_in > 0 and abs(p_in - old_in) / old_in > 0.2:
                    notes.append(f"openrouter: price-drift {target_key} input {old_in} vs {p_in}")
                if old_out > 0 and p_out > 0 and abs(p_out - old_out) / old_out > 0.2:
                    notes.append(f"openrouter: price-drift {target_key} output {old_out} vs {p_out}")
                if target_key in litellm_priced:
                    if existing_pricing.get("input_per_1m") in (None, 0, 0.0) and p_in > 0:
                        existing_pricing["input_per_1m"] = p_in
                    if existing_pricing.get("output_per_1m") in (None, 0, 0.0) and p_out > 0:
                        existing_pricing["output_per_1m"] = p_out
                    if p_cr is not None and existing_pricing.get("cache_read_per_1m") in (None, 0, 0.0):
                        existing_pricing["cache_read_per_1m"] = p_cr
                    if p_cw is not None and existing_pricing.get("cache_write_per_1m") in (None, 0, 0.0):
                        existing_pricing["cache_write_per_1m"] = p_cw
                else:
                    existing_pricing["input_per_1m"] = p_in
                    existing_pricing["output_per_1m"] = p_out
                    if p_cr is not None:
                        existing_pricing["cache_read_per_1m"] = p_cr
                    if p_cw is not None:
                        existing_pricing["cache_write_per_1m"] = p_cw
            if isinstance(item.get("scores"), dict):
                target["scores"] = _sanitize_scores(item["scores"], target.get("scores"))

    # 3. OpenCode Go /v1/models (OpenAI-compatible endpoint)
    og_data, og_src = _fetch_json_source(
        sources.get("opencode_go_models_url", ""),
        "MODEL_CATALOG_OPENCODE_GO_FIXTURE",
        cache_dir / "opencode_go_models.json",
        timeout=timeout,
    )
    notes.append(f"opencode-go: {og_src}")
    if isinstance(og_data, dict) and isinstance(og_data.get("data"), list):
        for item in og_data["data"]:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            mid = str(item["id"])
            full_id = mid if mid.startswith("opencode-go/") else f"opencode-go/{mid}"
            raw_mid = full_id.split("/", 1)[1]
            ctx, max_out = _clamp_candidate_context(
                item.get("context_length") or item.get("contextWindow"),
                item.get("max_output_tokens") or item.get("maxTokens"),
                default_ctx=131072,
                default_out=16384,
            )
            reasoning = bool(item.get("reasoning", True))
            if full_id not in models:
                scores = (
                    _sanitize_scores(item.get("scores"))
                    if isinstance(item.get("scores"), dict)
                    else _heuristic_scores_from_metadata(raw_mid, ctx, 0.0, 0.0, reasoning)
                )
                elig = _candidate_eligible_tiers(item, ["Low", "Medium"] if "flash" in raw_mid else ["Medium", "High", "XHigh"])
                models[full_id] = {
                    "provider": "opencode-go",
                    "model_id": raw_mid,
                    "family": _infer_family(full_id),
                    "display_name": item.get("name") or f"{raw_mid} (OpenCode Go)",
                    "harness_support": ["pi", "hermes"],
                    "eligible_tiers": elig,
                    "reasoning": reasoning,
                    "context_window": ctx,
                    "max_output_tokens": min(max_out, ctx),
                    "compaction_threshold": None,
                    "pricing": {
                        "input_per_1m": _price_per_1m((item.get("pricing") or {}).get("input_per_1m"), 0.0),
                        "output_per_1m": _price_per_1m((item.get("pricing") or {}).get("output_per_1m"), 0.0),
                        "cache_read_per_1m": 0.0,
                        "cache_write_per_1m": 0.0,
                        "subscription_included": True,
                    },
                    "scores": scores,
                    "status": "candidate",
                    "source": "opencode-go",
                }
                notes.append(f"opencode-go: discovered candidate {full_id}")
            else:
                if isinstance(item.get("scores"), dict):
                    models[full_id]["scores"] = _sanitize_scores(item["scores"], models[full_id].get("scores"))
            _ensure_pi_provider_model(catalog, "opencode-go", raw_mid, models[full_id]["display_name"], ctx, max_out, reasoning)

    # 4. Local Ollama /api/tags (loopback HTTP explicitly allowlisted ONLY for ollama_tags_url)
    ol_data, ol_src = _fetch_json_source(
        sources.get("ollama_tags_url", ""),
        "MODEL_CATALOG_OLLAMA_FIXTURE",
        cache_dir / "ollama_tags.json",
        timeout=min(timeout, 2.0),
        allow_loopback_http=True,
    )
    notes.append(f"ollama: {ol_src}")
    if isinstance(ol_data, dict) and isinstance(ol_data.get("models"), list):
        for item in ol_data["models"]:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            mid = str(item["name"])
            full_id = f"ollama/{mid}"
            ctx, max_out = _clamp_candidate_context(
                item.get("contextWindow"),
                item.get("maxTokens"),
                default_ctx=65536,
                default_out=8192,
            )
            if full_id not in models:
                models[full_id] = {
                    "provider": "ollama",
                    "model_id": mid,
                    "family": "local",
                    "display_name": f"{mid} (Local Ollama)",
                    "harness_support": ["pi", "hermes"],
                    "eligible_tiers": ["Low", "Medium"] if "coder" in mid else ["Low"],
                    "local_fallback_only": True,
                    "reasoning": False,
                    "context_window": ctx,
                    "max_output_tokens": min(max_out, ctx),
                    "compaction_threshold": None,
                    "pricing": {
                        "input_per_1m": 0.0,
                        "output_per_1m": 0.0,
                        "cache_read_per_1m": 0.0,
                        "cache_write_per_1m": 0.0,
                        "subscription_included": True,
                    },
                    "scores": _heuristic_scores_from_metadata(mid, ctx, 0.0, 0.0, False),
                    "status": "candidate",
                    "source": "ollama",
                }
                notes.append(f"ollama: discovered local {full_id}")
            _ensure_pi_provider_model(catalog, "ollama", mid, models[full_id]["display_name"], ctx, max_out, False)

    # 5. Local antigravity-model-catalog.json
    ag_fixture = os.environ.get("MODEL_CATALOG_ANTIGRAVITY_FIXTURE", "").strip()
    ag_candidates = [_expand_path(ag_fixture)] if ag_fixture else [
        _expand_path(p) for p in sources.get("local_catalog_paths", [])
    ]
    ag_loaded = None
    for agp in ag_candidates:
        if agp.is_file():
            try:
                ag_loaded = (_load_json(agp), agp)
                break
            except Exception as exc:
                notes.append(f"antigravity-local: error reading {agp}: {exc}")
    if ag_loaded:
        ag_data, agp = ag_loaded
        notes.append(f"antigravity-local: {agp}")
        for item in ag_data.get("models") or []:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            mid = str(item["id"])
            full_id = f"antigravity-cli/{mid}"
            cost = item.get("cost") or {}
            ctx, max_out = _clamp_candidate_context(
                item.get("contextWindow"),
                item.get("maxTokens"),
                default_ctx=1048576,
                default_out=65536,
            )
            inp_1m = _price_per_1m(cost.get("input"), 0.0)
            out_1m = _price_per_1m(cost.get("output"), 0.0)
            cr_1m = _price_per_1m(cost.get("cacheRead"), 0.0)
            cw_1m = _price_per_1m(cost.get("cacheWrite"), 0.0)
            if full_id in models:
                if item.get("contextWindow") is not None:
                    new_ctx, ctx_note = _safe_merge_context_window(
                        int(models[full_id].get("context_window") or 0),
                        item.get("contextWindow"),
                    )
                    models[full_id]["context_window"] = new_ctx
                    if ctx_note:
                        notes.append(f"antigravity-local: {full_id} {ctx_note}")
                cur_ctx = int(models[full_id].get("context_window") or 0)
                if item.get("maxTokens") is not None:
                    new_out, out_note = _safe_merge_context_window(
                        int(models[full_id].get("max_output_tokens") or 0),
                        item.get("maxTokens"),
                        max_sane=cur_ctx or MAX_SANE_CONTEXT_WINDOW,
                    )
                    models[full_id]["max_output_tokens"] = min(new_out, cur_ctx) if cur_ctx > 0 else new_out
                    if out_note:
                        notes.append(f"antigravity-local: {full_id} max_output_tokens {out_note}")
                if inp_1m <= MAX_SANE_PRICE_PER_1M and out_1m <= MAX_SANE_PRICE_PER_1M:
                    models[full_id].setdefault("pricing", {}).update({
                        "input_per_1m": inp_1m,
                        "output_per_1m": out_1m,
                        "cache_read_per_1m": cr_1m if cr_1m <= MAX_SANE_PRICE_PER_1M else 0.0,
                        "cache_write_per_1m": cw_1m if cw_1m <= MAX_SANE_PRICE_PER_1M else 0.0,
                    })
            elif isinstance(item.get("scores"), dict):
                models[full_id] = {
                    "provider": "antigravity-cli",
                    "model_id": mid,
                    "family": _infer_family(full_id),
                    "display_name": item.get("name") or mid,
                    "harness_support": ["pi", "agy", "hermes"],
                    "eligible_tiers": item.get("eligible_tiers") or (["Low", "Medium"] if out_1m <= 1.0 else ["High", "XHigh", "Max"]),
                    "reasoning": bool(item.get("reasoning", True)),
                    "context_window": ctx,
                    "max_output_tokens": min(max_out, ctx),
                    "compaction_threshold": None,
                    "pricing": {
                        "input_per_1m": inp_1m,
                        "output_per_1m": out_1m,
                        "cache_read_per_1m": cr_1m,
                        "cache_write_per_1m": cw_1m,
                        "subscription_included": True,
                    },
                    "scores": _sanitize_scores(item["scores"]),
                    "status": "candidate",
                    "source": "antigravity-local",
                }
                notes.append(f"antigravity-local: discovered {full_id}")
    else:
        notes.append("antigravity-local: not found")

    # 6. Optional models.dev feed (ONLY when explicitly configured in update_sources or fixture env)
    md_url = str(sources.get("models_dev_url", "") or "").strip()
    md_fixture = os.environ.get("MODEL_CATALOG_MODELS_DEV_FIXTURE", "").strip()
    if md_url or md_fixture:
        md_data, md_src = _fetch_json_source(
            md_url,
            "MODEL_CATALOG_MODELS_DEV_FIXTURE",
            cache_dir / "models_dev.json",
            timeout=timeout,
        )
        notes.append(f"models.dev: {md_src}")
        if isinstance(md_data, dict):
            for prov_key, prov_val in md_data.items():
                if not isinstance(prov_val, dict):
                    continue
                if isinstance(prov_val.get("models"), dict):
                    entries_iter = ((f"{prov_key}/{m_id}", m_obj) for m_id, m_obj in prov_val["models"].items())
                else:
                    entries_iter = ((prov_key, prov_val),)
                for full_id, m_obj in entries_iter:
                    if not isinstance(m_obj, dict) or full_id not in models:
                        continue
                    target = models[full_id]
                    if target.get("provider") not in DIRECT_FEED_PROVIDERS:
                        continue
                    _ingest_lifecycle_metadata(
                        target,
                        m_obj,
                        source_name="models.dev",
                        model_key=full_id,
                        notes=notes,
                        today=ref_today,
                    )
                    limit = m_obj.get("limit") if isinstance(m_obj.get("limit"), dict) else {}
                    if limit.get("context") is not None:
                        new_ctx, ctx_note = _safe_merge_context_window(
                            int(target.get("context_window") or 0),
                            limit.get("context"),
                        )
                        target["context_window"] = new_ctx
                        if ctx_note:
                            notes.append(f"models.dev: {full_id} {ctx_note}")
                    cost = m_obj.get("cost") if isinstance(m_obj.get("cost"), dict) else {}
                    md_in = _price_per_1m(cost.get("input"), -1.0)
                    md_out = _price_per_1m(cost.get("output"), -1.0)
                    existing_pricing = target.setdefault("pricing", {})
                    if md_in > MAX_SANE_PRICE_PER_1M or md_out > MAX_SANE_PRICE_PER_1M:
                        notes.append(
                            f"models.dev: price-guard rejected {full_id} ({md_in}/{md_out} > {MAX_SANE_PRICE_PER_1M})"
                        )
                    elif md_in >= 0 and md_out >= 0:
                        old_in = float(existing_pricing.get("input_per_1m") or 0.0)
                        if old_in > 0 and md_in > 0 and abs(md_in - old_in) / old_in > 0.2:
                            notes.append(f"models.dev: price-drift {full_id} input {old_in} vs {md_in}")
                        if existing_pricing.get("input_per_1m") in (None, 0, 0.0) and md_in > 0:
                            existing_pricing["input_per_1m"] = md_in
                        if existing_pricing.get("output_per_1m") in (None, 0, 0.0) and md_out > 0:
                            existing_pricing["output_per_1m"] = md_out
                        md_cr = _price_per_1m(cost.get("cache_read"), -1.0)
                        md_cw = _price_per_1m(cost.get("cache_write"), -1.0)
                        if 0 <= md_cr <= MAX_SANE_PRICE_PER_1M and existing_pricing.get("cache_read_per_1m") in (None, 0, 0.0):
                            existing_pricing["cache_read_per_1m"] = md_cr
                        if 0 <= md_cw <= MAX_SANE_PRICE_PER_1M and existing_pricing.get("cache_write_per_1m") in (None, 0, 0.0):
                            existing_pricing["cache_write_per_1m"] = md_cw

    return notes


def _finite_float(val, default: float) -> float:
    if isinstance(val, bool) or val is None:
        return default
    try:
        f = float(val)
    except (TypeError, ValueError):
        return default
    return f if math.isfinite(f) else default


def _sanitize_scores(raw_scores, fallback: dict | None = None) -> dict:
    fb = fallback if isinstance(fallback, dict) else {"coding": 50.0, "reasoning": 50.0, "speed": 50.0}
    out = {}
    for k in ("coding", "reasoning", "speed"):
        default_v = _finite_float(fb.get(k), 50.0)
        val = _finite_float(raw_scores.get(k), default_v) if isinstance(raw_scores, dict) else default_v
        out[k] = round(max(0.0, min(100.0, val)), 2)
    return out


def _compute_metrics(meta: dict) -> dict:
    scores = meta.get("scores") or {}
    coding = max(0.0, min(100.0, _finite_float(scores.get("coding"), 50.0))) / 100.0
    reasoning = max(0.0, min(100.0, _finite_float(scores.get("reasoning"), 50.0))) / 100.0
    speed = max(0.0, min(100.0, _finite_float(scores.get("speed"), 50.0))) / 100.0
    ctx_raw = meta.get("context_window")
    try:
        ctx_int = int(ctx_raw) if (ctx_raw is not None and not isinstance(ctx_raw, bool)) else 32768
    except (TypeError, ValueError, OverflowError):
        ctx_int = 32768
    ctx = max(32768, ctx_int)
    ctx_norm = (math.log2(min(ctx, 1048576)) - math.log2(32768)) / (math.log2(1048576) - math.log2(32768))
    ctx_norm = max(0.0, min(1.0, ctx_norm))

    pricing = meta.get("pricing") or {}
    p_in = max(0.0, _finite_float(pricing.get("input_per_1m"), 1.0))
    p_out = max(0.0, _finite_float(pricing.get("output_per_1m"), 3.0))
    blended = (p_in + 3.0 * p_out) / 4.0
    if meta.get("provider") == "opencode-go":
        eff_cost = 0.0
    else:
        eff_cost = max(0.0, blended)
    cost_eff = 1.0 / (1.0 + eff_cost)

    return {
        "quality_coding": coding,
        "quality_reasoning": reasoning,
        "cost_efficiency": cost_eff,
        "speed": speed,
        "context_score": ctx_norm,
    }


def _pareto_nondominated(scored_items: list[dict], eps: float = 1e-6) -> set[str]:
    objs = ("quality_coding", "quality_reasoning", "cost_efficiency", "speed", "context_score")
    quantized = [
        (item["full_id"], {k: round(_finite_float(item["metrics"].get(k), 0.0), 6) for k in objs})
        for item in scored_items
    ]
    nondom = set()
    for id_a, ma in quantized:
        dominated = False
        for id_b, mb in quantized:
            if id_a == id_b:
                continue
            if all(mb[k] >= ma[k] for k in objs) and any((mb[k] - ma[k]) > eps for k in objs):
                dominated = True
                break
        if not dominated:
            nondom.add(id_a)
    return nondom


def _resolve_model_meta_key(models: dict, ref: str, harness: str) -> str | None:
    if not ref:
        return None
    if ref in models:
        return ref
    for full_id, meta in models.items():
        if meta.get("model_id") == ref and harness in (meta.get("harness_support") or []):
            # Prefer direct provider match for bare claude/agy model refs
            if harness == "claude" and meta.get("provider") == "anthropic":
                return full_id
            if harness == "agy" and meta.get("provider") in ("antigravity-cli", "anthropic", "openai"):
                return full_id
    for full_id, meta in models.items():
        if meta.get("model_id") == ref:
            return full_id
    return None


def _hosted_matches_for_ref(models: dict, ref: str, harness: str) -> list[str]:
    if not ref:
        return []
    if ref in models and harness in (models[ref].get("harness_support") or []):
        return [ref]
    return [
        k
        for k, m in models.items()
        if (k == ref or m.get("model_id") == ref)
        and harness in (m.get("harness_support") or [])
    ]


def _is_routed_ref_inactive(
    models: dict,
    ref: object,
    harness: str,
    *,
    today: dt.date,
) -> bool:
    if not isinstance(ref, str) or not ref:
        return False
    stripped = _strip_effort(ref)
    hosted = _hosted_matches_for_ref(models, stripped, harness)
    if hosted:
        return all(_is_model_retired_or_sunset(models[k], today=today)[0] for k in hosted)
    key = _resolve_model_meta_key(models, stripped, harness)
    if key and key in models:
        return _is_model_retired_or_sunset(models[key], today=today)[0]
    return False


def optimize_catalog(catalog: dict, *, today: dt.date | None = None) -> list[dict]:
    ref_today = today if today is not None else dt.datetime.now(dt.timezone.utc).date()
    profiles = catalog.get("tier_optimization_profiles") or {}
    models = catalog.get("models") or {}
    native_bonuses = catalog.get("harness_native_bonuses") or {}
    hysteresis = float((catalog.get("update_sources") or {}).get("hysteresis_margin", 0.02))
    report_rows = []

    for harness in DERIVED_HARNESSES:
        hcfg = catalog["harnesses"][harness]
        tiers = hcfg["tiers"]
        selected_families = {}
        h_bonuses = native_bonuses.get(harness) or {}

        for tier in REQUIRED_TIERS:
            tcfg = tiers[tier]
            prof = profiles.get(tier) or {}
            weights = prof.get("weights") or {}
            min_ctx = int(prof.get("min_context_tokens") or 0)
            cross_from = prof.get("cross_family_from_tier")
            blocked_family = selected_families.get(cross_from) if cross_from else None

            current_ref = tcfg.get("model", "")
            current_key = _resolve_model_meta_key(models, current_ref, harness)
            current_meta = models.get(current_key) if current_key else None
            current_inactive, _ = (
                _is_model_retired_or_sunset(current_meta, today=ref_today)
                if current_meta is not None
                else (False, None)
            )

            # Collect pre-cross-family eligible pool to verify multiple families exist
            pre_pool = []
            for full_id, meta in models.items():
                is_inactive, _ = _is_model_retired_or_sunset(meta, today=ref_today)
                if is_inactive:
                    continue
                if meta.get("auxiliary_role_only") or meta.get("local_fallback_only"):
                    continue
                if harness not in (meta.get("harness_support") or []):
                    continue
                if tier not in (meta.get("eligible_tiers") or []):
                    continue
                if int(meta.get("context_window") or 0) < min_ctx:
                    continue
                # For harnesses with multiple mirrors of identical model_id (e.g., antigravity-cli/claude-sonnet-5-5),
                # prefer direct provider unless direct isn't listed.
                if harness == "pi" and meta.get("provider") == "antigravity-cli" and f"anthropic/{meta.get('model_id')}" in models:
                    continue
                pre_pool.append((full_id, meta))

            non_blocked_families = {m.get("family") for _, m in pre_pool if m.get("family") != blocked_family}
            enforce_cross = bool(blocked_family and non_blocked_families)

            # Build final eligible pool for this harness + tier
            min_coding = _finite_float(prof.get("min_coding"), 0.0)
            if min_coding > 1.0:
                min_coding /= 100.0
            min_reasoning = _finite_float(prof.get("min_reasoning"), 0.0)
            if min_reasoning > 1.0:
                min_reasoning /= 100.0
            scalarizer = str(prof.get("scalarizer") or "weighted_sum").lower()

            eligible = []
            for full_id, meta in pre_pool:
                if enforce_cross and meta.get("family") == blocked_family:
                    continue
                metrics = _compute_metrics(meta)
                if min_coding > 0.0 and metrics["quality_coding"] < min_coding:
                    continue
                if min_reasoning > 0.0 and metrics["quality_reasoning"] < min_reasoning:
                    continue
                bonus = _finite_float(h_bonuses.get(meta.get("provider")), 0.0)
                score = sum(_finite_float(weights.get(k), 0.0) * metrics[k] for k in metrics) + bonus
                eligible.append({
                    "full_id": full_id,
                    "meta": meta,
                    "metrics": metrics,
                    "bonus": bonus,
                    "score": round(score, 6),
                })

            if not eligible:
                if isinstance(tcfg.get("fallbacks"), list):
                    tcfg["fallbacks"] = [
                        fb
                        for fb in tcfg["fallbacks"]
                        if not (
                            isinstance(fb, dict)
                            and _is_routed_ref_inactive(models, fb.get("model"), harness, today=ref_today)
                        )
                    ]
                if current_key and current_key in models:
                    selected_families[tier] = models[current_key].get("family")
                report_rows.append({
                    "harness": harness,
                    "tier": tier,
                    "current": current_ref,
                    "winner": current_ref,
                    "action": "keep-no-candidates",
                    "current_score": None,
                    "winner_score": None,
                    "pareto_frontier": [],
                })
                continue

            if scalarizer == "tchebycheff":
                metric_keys = tuple(eligible[0]["metrics"].keys())
                z_star = {k: max(x["metrics"][k] for x in eligible) for k in metric_keys}
                rho = 0.05
                for item in eligible:
                    gaps = [
                        _finite_float(weights.get(k), 0.0) * max(0.0, z_star[k] - item["metrics"][k])
                        for k in metric_keys
                    ]
                    d_tch = max(gaps, default=0.0) + rho * sum(gaps)
                    item["score"] = round(1.0 - d_tch + item["bonus"], 6)

            frontier_ids = _pareto_nondominated(eligible)
            for item in eligible:
                item["pareto"] = item["full_id"] in frontier_ids

            # Prefer Pareto frontier candidates, sorted descending by composite score with deterministic tie-breaker
            ranked = sorted(
                eligible,
                key=lambda x: (0 if x["pareto"] else 1, -x["score"], x["full_id"]),
            )
            winner = ranked[0]

            current_entry = None if current_inactive else next((x for x in eligible if x["full_id"] == current_key), None)
            if current_entry is None and current_meta is not None and not current_inactive:
                # Baseline model outside normalized pool (e.g. opusplan hybrid): score it directly
                cur_meta = current_meta
                cur_m = _compute_metrics(cur_meta)
                cur_bonus = _finite_float(h_bonuses.get(cur_meta.get("provider")), 0.0)
                if scalarizer == "tchebycheff":
                    metric_keys = tuple(cur_m.keys())
                    z_star = {k: max(cur_m[k], max(x["metrics"][k] for x in eligible)) for k in metric_keys}
                    rho = 0.05
                    gaps = [_finite_float(weights.get(k), 0.0) * max(0.0, z_star[k] - cur_m[k]) for k in metric_keys]
                    cur_score = round(1.0 - (max(gaps, default=0.0) + rho * sum(gaps)) + cur_bonus, 6)
                else:
                    cur_score = round(sum(_finite_float(weights.get(k), 0.0) * cur_m[k] for k in cur_m) + cur_bonus, 6)
            else:
                cur_score = current_entry["score"] if current_entry else 0.0

            current_is_hybrid_claude = (
                harness == "claude"
                and tier == "Medium"
                and current_ref == "opusplan"
                and not current_inactive
            )
            should_switch = (
                not current_is_hybrid_claude
                and winner["full_id"] != current_key
                and (current_entry is None or winner["score"] >= cur_score + hysteresis)
            )

            if should_switch:
                wmeta = winner["meta"]
                new_model_ref = wmeta["model_id"] if harness in BARE_MODEL_HARNESSES else winner["full_id"]
                old_model_ref = tcfg["model"]

                # Demote previous primary to top fallback if active, not already present, and valid
                fbs = list(tcfg.get("fallbacks") or [])
                if (
                    not current_inactive
                    and old_model_ref
                    and old_model_ref != new_model_ref
                    and not any(fb.get("model") == old_model_ref for fb in fbs)
                ):
                    prev_fb = {
                        "model": old_model_ref,
                        "effort": tcfg.get("effort", prof.get("effort", "high")),
                        "trigger": "rate_limit",
                        "description": f"Previous baseline {old_model_ref} fallback after catalog upgrade to {new_model_ref}",
                    }
                    if harness not in BARE_MODEL_HARNESSES and "/" in old_model_ref:
                        prev_fb["provider"] = old_model_ref.split("/", 1)[0]
                    if current_key and models.get(current_key, {}).get("compaction_threshold"):
                        prev_fb["compaction_threshold"] = models[current_key]["compaction_threshold"]
                    fbs.insert(0, prev_fb)
                # Ensure winner is not duplicated in its own fallbacks and prune retired/sunset fallbacks
                tcfg["fallbacks"] = [
                    fb
                    for fb in fbs
                    if isinstance(fb, dict)
                    and fb.get("model") != new_model_ref
                    and not _is_routed_ref_inactive(models, fb.get("model"), harness, today=ref_today)
                ]

                tcfg["model"] = new_model_ref
                if harness not in BARE_MODEL_HARNESSES:
                    tcfg["provider"] = wmeta["provider"]
                if wmeta.get("compaction_threshold"):
                    tcfg["compaction_threshold"] = wmeta["compaction_threshold"]
                else:
                    tcfg.pop("compaction_threshold", None)
                if wmeta.get("provider") == "opencode-go" and wmeta.get("context_window"):
                    tcfg["max_context_tokens"] = wmeta["context_window"]
                tcfg["description"] = f"{wmeta.get('display_name', new_model_ref)} ({tier}) — Pareto-selected (score={winner['score']:.3f})"
                if harness in ("pi", "hermes") and tier == "Low" and isinstance(tcfg.get("sub_routes"), dict):
                    cr = tcfg["sub_routes"].get("code_research")
                    if isinstance(cr, dict):
                        cr["provider"] = wmeta["provider"]
                        cr["model"] = new_model_ref
                        cr["max_context_tokens"] = wmeta.get("context_window", 131072)

                wmeta["status"] = "active"
                selected_families[tier] = wmeta.get("family")
                action = "switch"
                chosen_ref = new_model_ref
                chosen_score = winner["score"]
            else:
                if isinstance(tcfg.get("fallbacks"), list):
                    tcfg["fallbacks"] = [
                        fb
                        for fb in tcfg["fallbacks"]
                        if not (
                            isinstance(fb, dict)
                            and _is_routed_ref_inactive(models, fb.get("model"), harness, today=ref_today)
                        )
                    ]
                if current_key and current_key in models:
                    selected_families[tier] = models[current_key].get("family")
                elif blocked_family and current_key and models.get(current_key, {}).get("family") == blocked_family:
                    selected_families[tier] = blocked_family
                action = "keep"
                chosen_ref = current_ref
                chosen_score = cur_score

            # Ensure provider models for pi are registered in pi_providers
            if harness == "pi":
                target_id = _resolve_model_meta_key(models, tcfg["model"], "pi")
                if target_id and target_id in models:
                    tm = models[target_id]
                    _ensure_pi_provider_model(
                        catalog,
                        tm["provider"],
                        tm["model_id"],
                        tm.get("display_name", tm["model_id"]),
                        int(tm.get("context_window", 131072)),
                        int(tm.get("max_output_tokens", 16384)),
                        bool(tm.get("reasoning", True)),
                    )

            report_rows.append({
                "harness": harness,
                "tier": tier,
                "current": current_ref,
                "winner": chosen_ref,
                "action": action,
                "current_score": cur_score,
                "winner_score": chosen_score,
                "pareto_frontier": [
                    {"model": x["full_id"], "score": x["score"], "family": x["meta"].get("family")}
                    for x in ranked if x["pareto"]
                ][:4],
            })

    # Sync Pi config roles & sol_pi from optimized pi tiers
    pi_tiers = catalog["harnesses"]["pi"]["tiers"]
    pi_cfg = catalog.setdefault("pi_config", {})
    roles = pi_cfg.setdefault("modelRoles", {})
    roles["fast"] = f"{pi_tiers['Low']['model']}:low"
    roles["smol"] = f"{pi_tiers['Low']['model']}:{pi_tiers['Low'].get('effort', 'low')}"
    roles["good"] = f"{pi_tiers['High']['model']}:{pi_tiers['High'].get('effort', 'high')}"
    roles["review"] = f"{pi_tiers['XHigh']['model']}:{pi_tiers['XHigh'].get('effort', 'xhigh')}"

    chains = pi_cfg.setdefault("retry_fallbackChains", {})
    if isinstance(chains.get("default"), list) and chains["default"]:
        chains["default"][0] = roles["good"]

    low_prov = pi_tiers["Low"].get("provider") or pi_tiers["Low"]["model"].split("/", 1)[0]
    low_mid = pi_tiers["Low"]["model"].split("/", 1)[-1]
    pi_cfg["sol_pi"] = {
        "evidencePreservingReducerProvider": low_prov,
        "evidencePreservingReducerModel": low_mid,
    }

    # Sync consensus_models cross-family picks from High / XHigh only if any picked ID changed
    pi_high = pi_tiers["High"]["model"]
    pi_xhigh = pi_tiers["XHigh"]["model"]
    agy_xhigh_mid = catalog["harnesses"]["agy"]["tiers"]["XHigh"]["model"]
    agy_xhigh = agy_xhigh_mid if "/" in agy_xhigh_mid else f"antigravity-cli/{agy_xhigh_mid}"
    desired_ids = [(pi_high, "High"), (agy_xhigh, "XHigh"), (pi_xhigh, "XHigh")]
    existing_consensus = catalog.get("consensus_models") or []
    existing_ids = [c.get("id") for c in existing_consensus if isinstance(c, dict)]
    target_ids = []
    seen_c = set()
    for mid, tier_tag in desired_ids:
        if mid not in seen_c:
            seen_c.add(mid)
            target_ids.append((mid, tier_tag))
    if existing_ids != [m for m, _ in target_ids]:
        existing_labels = {c.get("id"): c.get("label") for c in existing_consensus if isinstance(c, dict)}
        catalog["consensus_models"] = [
            {
                "id": mid,
                "label": existing_labels.get(mid) or (models.get(mid) or {}).get("display_name") or mid,
                "tier": tier_tag,
            }
            for mid, tier_tag in target_ids
        ]

    return report_rows


def _bare_model_id(ref: object) -> str:
    if not isinstance(ref, str) or not ref:
        return ""
    stripped = _strip_effort(ref)
    return stripped.split("/", 1)[-1]


def _with_compaction_threshold(entry: dict, threshold: int) -> dict:
    if entry.get("compaction_threshold") is not None:
        return entry
    out: dict = {}
    inserted = False
    for k, v in entry.items():
        out[k] = v
        if k == "effort" and not inserted:
            out["compaction_threshold"] = threshold
            inserted = True
    if not inserted:
        out["compaction_threshold"] = threshold
    return out


def render_model_routing(harness: str, catalog: dict) -> str:
    hcfg = catalog["harnesses"][harness]
    tiers = copy.deepcopy(hcfg["tiers"])
    for tname, tcfg in list(tiers.items()):
        if not isinstance(tcfg, dict):
            continue
        if _bare_model_id(tcfg.get("model")) == "gemini-4-argon" and tcfg.get("compaction_threshold") is None:
            tcfg = _with_compaction_threshold(tcfg, GEMINI_ARGON_COMPACTION_THRESHOLD)
            tiers[tname] = tcfg
        fbs = tcfg.get("fallbacks")
        if isinstance(fbs, list):
            new_fbs = []
            for fb in fbs:
                if (
                    isinstance(fb, dict)
                    and _bare_model_id(fb.get("model")) == "gemini-4-argon"
                    and fb.get("compaction_threshold") is None
                ):
                    fb = _with_compaction_threshold(fb, GEMINI_ARGON_COMPACTION_THRESHOLD)
                new_fbs.append(fb)
            tcfg["fallbacks"] = new_fbs
    if "Inherit" not in tiers:
        tiers["Inherit"] = {
            "inheritFromParent": True,
            "preservePromptCachePrefix": True,
            "fallback": hcfg["default_tier"],
            "description": "Inherit parent session model to preserve KV prompt-cache prefix across subagent fan-out",
        }
    payload = {
        "$schema": "../../models/schema.json",
        "harness": harness,
        "default_tier": hcfg["default_tier"],
        "tiers": tiers,
    }
    # Optional cross-tier policy (schema.json RoutingPolicy); passed through verbatim, advisory only.
    if catalog.get("routing_policy"):
        payload["routingPolicy"] = catalog["routing_policy"]
    return _dump_json(payload)


def render_pi_models_json(catalog: dict) -> str:
    raw_providers = catalog.get("pi_providers") or {}
    providers = {}
    for prov_id, cfg in raw_providers.items():
        if not isinstance(cfg, dict):
            continue
        if (
            prov_id == "opencode-go"
            and not cfg.get("models")
            and not cfg.get("modelOverrides")
            and not cfg.get("headers")
            and not cfg.get("compat")
        ):
            # Omit empty built-in opencode-go so provider-composer preserves built-in per-API baseUrls.
            continue
        providers[prov_id] = cfg
    payload = {
        "$schema": "https://pi.dev/schemas/models.schema.json",
        "providers": providers,
    }
    return _dump_json(payload)


def render_pi_settings_json(existing_text: str, catalog: dict) -> str:
    data = _strict_json_loads(existing_text) if existing_text.strip() else {}
    pi_cfg = catalog.get("pi_config") or {}
    default_role = (pi_cfg.get("modelRoles") or {}).get("default")
    if isinstance(default_role, str) and "/" in default_role:
        prov, _, rest = default_role.partition("/")
        model_id = _strip_effort(rest)
        data["defaultProvider"] = prov
        data["defaultModel"] = model_id
        if ":" in rest:
            _, _, eff = rest.rpartition(":")
            if eff in ("off", "minimal", "low", "medium", "high", "xhigh", "max"):
                data["defaultThinkingLevel"] = eff
    if pi_cfg.get("defaultThinkingLevel"):
        data["defaultThinkingLevel"] = pi_cfg["defaultThinkingLevel"]
    return _dump_json(data)


def render_sol_pi_json(existing_text: str, catalog: dict) -> str:
    data = _strict_json_loads(existing_text)
    sol_cfg = (catalog.get("pi_config") or {}).get("sol_pi") or {}
    if "evidencePreservingReducerProvider" in sol_cfg:
        data["evidencePreservingReducerProvider"] = sol_cfg["evidencePreservingReducerProvider"]
    if "evidencePreservingReducerModel" in sol_cfg:
        data["evidencePreservingReducerModel"] = sol_cfg["evidencePreservingReducerModel"]
    return _dump_json(data)


def build_derived_outputs(root: Path, catalog: dict) -> dict[Path, str]:
    outputs: dict[Path, str] = {}
    for h in DERIVED_HARNESSES:
        outputs[root / "agent" / "harnesses" / h / "model-routing.json"] = render_model_routing(h, catalog)
    models_json_path = root / "agent" / "harnesses" / "pi" / "models.json"
    outputs[models_json_path] = render_pi_models_json(catalog)
    settings_path = root / "agent" / "harnesses" / "pi" / "settings.json"
    settings_existing = _read_bounded_text(settings_path, MAX_FEED_BYTES) if settings_path.is_file() else "{}"
    outputs[settings_path] = render_pi_settings_json(settings_existing, catalog)
    sol_path = root / "agent" / "harnesses" / "pi" / "sol-pi.json"
    outputs[sol_path] = render_sol_pi_json(_read_bounded_text(sol_path, MAX_FEED_BYTES), catalog)
    return outputs


def _strip_effort(ref: str) -> str:
    base, sep, suffix = ref.rpartition(":")
    return base if sep and suffix.lower() in ("low", "medium", "high", "xhigh", "max", "minimal", "off") else ref


def validate_harness_models(catalog: dict, *, today: dt.date | None = None) -> list[str]:
    """Every model a harness is routed to must really be hostable by that harness and not retired/sunset."""
    ref_today = today if today is not None else dt.datetime.now(dt.timezone.utc).date()
    errors: list[str] = []
    models = catalog.get("models") or {}
    allowlist = catalog.get("harness_model_allowlist") or {}

    for key, meta in models.items():
        hosted = PROVIDER_HARNESS_HOSTING.get(meta.get("provider"))
        for h in meta.get("harness_support") or []:
            if hosted is not None and h not in hosted:
                errors.append(f"models.{key}: provider '{meta.get('provider')}' is not hosted by harness '{h}'")
            if h in allowlist and meta.get("model_id") not in allowlist[h]:
                errors.append(f"models.{key}: '{meta.get('model_id')}' is not in harness_model_allowlist.{h}")

    native_aliases = set(catalog.get("legacy_aliases") or {})

    def check(harness: str, ref: str, where: str) -> None:
        if not isinstance(ref, str) or not ref:
            return
        ref = _strip_effort(ref)
        matches = [k for k, m in models.items() if k == ref or m.get("model_id") == ref]
        if not matches:
            if harness == "claude" and ref in native_aliases:
                return
            errors.append(f"{where}: '{ref}' is not in the model catalog")
            return
        hosted_matches = _hosted_matches_for_ref(models, ref, harness)
        if not hosted_matches:
            errors.append(f"{where}: '{ref}' is not available in harness '{harness}'")
            return
        inactive_reasons: list[str] = []
        active_found = False
        for k in hosted_matches:
            is_inactive, reason = _is_model_retired_or_sunset(models[k], today=ref_today)
            if is_inactive:
                inactive_reasons.append(reason or "inactive")
            else:
                active_found = True
                break
        if not active_found:
            reason_str = ", ".join(dict.fromkeys(inactive_reasons))
            errors.append(f"{where}: '{ref}' is retired/sunset ({reason_str})")

    for harness, hcfg in (catalog.get("harnesses") or {}).items():
        for tname, t in (hcfg.get("tiers") or {}).items():
            if not isinstance(t, dict):
                continue
            check(harness, t.get("model"), f"harnesses.{harness}.{tname}")
            for fb in t.get("fallbacks") or []:
                if isinstance(fb, dict):
                    check(harness, fb.get("model"), f"harnesses.{harness}.{tname}.fallback")
            for cand in t.get("candidates") or []:
                if isinstance(cand, dict):
                    check(harness, cand.get("model"), f"harnesses.{harness}.{tname}.candidate")
            for sr, srd in (t.get("sub_routes") or {}).items():
                check(harness, (srd or {}).get("model"), f"harnesses.{harness}.{tname}.sub_route.{sr}")

    pi_cfg = catalog.get("pi_config") or {}
    for role, ref in (pi_cfg.get("modelRoles") or {}).items():
        check("pi", ref, f"pi_config.modelRoles.{role}")
    for cname, entries in (pi_cfg.get("retry_fallbackChains") or {}).items():
        for ref in entries or []:
            check("pi", ref, f"pi_config.retry_fallbackChains.{cname}")

    for idx, entry in enumerate(catalog.get("consensus_models") or []):
        if not isinstance(entry, dict):
            continue
        ref = entry.get("id")
        if not isinstance(ref, str) or not ref:
            continue
        where = f"consensus_models[{idx}]"
        stripped = _strip_effort(ref)
        matches = [stripped] if stripped in models else [k for k, m in models.items() if m.get("model_id") == stripped]
        if not matches:
            errors.append(f"{where}: '{stripped}' is not in the model catalog")
            continue
        inactive_reasons = []
        active_found = False
        for k in matches:
            is_inactive, reason = _is_model_retired_or_sunset(models[k], today=ref_today)
            if is_inactive:
                inactive_reasons.append(reason or "inactive")
            else:
                active_found = True
                break
        if not active_found:
            reason_str = ", ".join(dict.fromkeys(inactive_reasons))
            errors.append(f"{where}: '{stripped}' is retired/sunset ({reason_str})")

    return errors


def _resolve_schema_ref(ref: str, root_schema: dict) -> dict | None:
    if not isinstance(ref, str) or not ref.startswith("#/"):
        return None
    node: object = root_schema
    for part in ref[2:].split("/"):
        part = part.replace("~1", "/").replace("~0", "~")
        if isinstance(node, dict) and part in node:
            node = node[part]
        else:
            return None
    return node if isinstance(node, dict) else None


def _validate_json_schema(
    instance,
    schema_node: dict,
    root_schema: dict,
    where: str,
    errors: list[str],
    *,
    visited_refs: frozenset[str] = frozenset(),
    depth: int = 0,
    max_depth: int = 32,
) -> None:
    if depth > max_depth:
        errors.append(f"{where}: schema validation depth exceeds {max_depth}")
        return
    if "$ref" in schema_node:
        ref = schema_node["$ref"]
        if ref in visited_refs:
            errors.append(f"{where}: cyclic schema $ref {ref!r}")
            return
        resolved = _resolve_schema_ref(ref, root_schema)
        if resolved is None:
            errors.append(f"{where}: unresolvable schema $ref {ref!r}")
            return
        _validate_json_schema(
            instance,
            resolved,
            root_schema,
            where,
            errors,
            visited_refs=visited_refs | {ref},
            depth=depth + 1,
            max_depth=max_depth,
        )
        return

    expected_type = schema_node.get("type")
    if expected_type == "object":
        if not isinstance(instance, dict):
            errors.append(f"{where}: expected object, got {type(instance).__name__}")
            return
        for req_key in schema_node.get("required") or []:
            if req_key not in instance:
                errors.append(f"{where}: missing required property {req_key!r}")
        props = schema_node.get("properties") or {}
        addl = schema_node.get("additionalProperties", True)
        for k, v in instance.items():
            if k in props:
                _validate_json_schema(
                    v, props[k], root_schema, f"{where}.{k}", errors, depth=depth + 1, max_depth=max_depth
                )
            elif addl is False:
                errors.append(f"{where}: unexpected additional property {k!r}")
            elif isinstance(addl, dict):
                _validate_json_schema(
                    v, addl, root_schema, f"{where}.{k}", errors, depth=depth + 1, max_depth=max_depth
                )
    elif expected_type == "array":
        if not isinstance(instance, list):
            errors.append(f"{where}: expected array, got {type(instance).__name__}")
            return
        item_schema = schema_node.get("items")
        if isinstance(item_schema, dict):
            for idx, item in enumerate(instance):
                _validate_json_schema(
                    item, item_schema, root_schema, f"{where}[{idx}]", errors, depth=depth + 1, max_depth=max_depth
                )
    elif expected_type == "string":
        if not isinstance(instance, str):
            errors.append(f"{where}: expected string, got {type(instance).__name__}")
            return
    elif expected_type == "boolean":
        if not isinstance(instance, bool):
            errors.append(f"{where}: expected boolean, got {type(instance).__name__}")
            return
    elif expected_type == "integer":
        if isinstance(instance, bool) or not isinstance(instance, int):
            errors.append(f"{where}: expected integer, got {type(instance).__name__}")
            return
    elif expected_type == "number":
        if isinstance(instance, bool) or not isinstance(instance, (int, float)) or not math.isfinite(float(instance)):
            errors.append(f"{where}: expected finite number, got {instance!r}")
            return

    if "enum" in schema_node and instance not in schema_node["enum"]:
        errors.append(f"{where}: value {instance!r} not in enum {schema_node['enum']}")
    if isinstance(instance, (int, float)) and not isinstance(instance, bool):
        if "minimum" in schema_node and instance < schema_node["minimum"]:
            errors.append(f"{where}: {instance} < minimum {schema_node['minimum']}")
        if "exclusiveMinimum" in schema_node and instance <= schema_node["exclusiveMinimum"]:
            errors.append(f"{where}: {instance} <= exclusiveMinimum {schema_node['exclusiveMinimum']}")
        if "maximum" in schema_node and instance > schema_node["maximum"]:
            errors.append(f"{where}: {instance} > maximum {schema_node['maximum']}")


def validate_routing_against_schema(routing_data: dict, schema: dict, where: str) -> list[str]:
    errors: list[str] = []
    _validate_json_schema(routing_data, schema, schema, where, errors)
    return errors


def _validate_written_tree(root: Path) -> tuple[bool, str]:
    schema_path = root / "agent" / "models" / "schema.json"
    schema = _load_json(schema_path) if schema_path.is_file() else None
    schema_errors: list[str] = []
    for h in DERIVED_HARNESSES:
        routing_data = _load_json(root / "agent" / "harnesses" / h / "model-routing.json")
        if schema is not None:
            schema_errors.extend(validate_routing_against_schema(routing_data, schema, f"harnesses.{h}"))
    if schema_errors:
        return False, "schema.json validation:\n" + "\n".join(f"  {e}" for e in schema_errors)

    model_errors = validate_harness_models(_load_json(canonical_catalog_path(root)))
    if model_errors:
        return False, "harness model availability:\n" + "\n".join(f"  {e}" for e in model_errors)
    _load_json(root / "agent" / "harnesses" / "pi" / "sol-pi.json")
    _load_json(root / "agent" / "harnesses" / "pi" / "models.json")
    _load_json(root / "agent" / "harnesses" / "pi" / "settings.json")

    resolver = root / "agent" / "scripts" / "resolve-model-tier.py"
    proc = subprocess.run(
        [sys.executable, "-I", "-B", str(resolver), "--check", "all"],
        cwd=str(root),
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return False, proc.stdout + proc.stderr
    return True, proc.stdout.strip()


@contextlib.contextmanager
def _catalog_write_lock(root: Path):
    digest = hashlib.sha256(str(root.resolve()).encode("utf-8")).hexdigest()[:16]
    lock_path = Path(tempfile.gettempdir()) / f"dotfiles-model-catalog-{digest}.lock"
    flags = (
        os.O_CREAT
        | os.O_RDWR
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    fd = os.open(lock_path, flags, 0o600)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, f"lock path is not a regular file: {lock_path}")
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def _read_existing_target(path: Path) -> tuple[str | None, int | None]:
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return None, None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, f"refusing non-regular target: {path}")
        if st.st_size > MAX_FEED_BYTES:
            raise ValueError(f"target exceeds {MAX_FEED_BYTES} bytes: {path}")
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, min(65536, MAX_FEED_BYTES - total + 1))
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_FEED_BYTES:
                raise ValueError(f"target exceeds {MAX_FEED_BYTES} bytes: {path}")
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8"), stat.S_IMODE(st.st_mode)
    finally:
        os.close(fd)


def apply_with_rollback(root: Path, catalog_path: Path, catalog_text: str, outputs: dict[Path, str]) -> tuple[bool, str]:
    targets = {catalog_path: catalog_text, **outputs}
    with _catalog_write_lock(root):
        backups: dict[Path, tuple[str | None, int | None]] = {
            p: _read_existing_target(p)
            for p in targets
        }
        written: list[Path] = []
        try:
            for path, content in targets.items():
                _, orig_mode = backups[path]
                _atomic_write_text(path, content, mode=orig_mode)
                written.append(path)
            ok, msg = _validate_written_tree(root)
            if not ok:
                raise RuntimeError(f"Validation failed, rolled back all catalog updates:\n{msg}")
            return True, msg
        except Exception as exc:
            rollback_errors: list[str] = []
            for path in reversed(written):
                orig, orig_mode = backups[path]
                try:
                    if orig is None:
                        path.unlink(missing_ok=True)
                    else:
                        _atomic_write_text(path, orig, mode=orig_mode)
                except OSError as rb_exc:
                    rollback_errors.append(f"{path}: {rb_exc}")
            if rollback_errors:
                return False, f"{exc} (rollback errors: {'; '.join(rollback_errors)})"
            return False, str(exc)


def print_report(fetch_notes: list[str], opt_rows: list[dict]):
    if fetch_notes:
        print("=== Fetch Sources ===")
        for n in fetch_notes:
            print(f"  - {n}")
    if opt_rows:
        print("\n=== Multi-Objective Pareto Tier Evaluation ===")
        for r in opt_rows:
            cur_s = f"{r['current_score']:.3f}" if r["current_score"] is not None else "n/a"
            win_s = f"{r['winner_score']:.3f}" if r["winner_score"] is not None else "n/a"
            print(
                f"  [{r['harness']:6s}] {r['tier']:6s} | {r['action']:6s} | "
                f"{r['current']} ({cur_s}) -> {r['winner']} ({win_s})"
            )


def main() -> int:
    parser = argparse.ArgumentParser(description="Update and sync the multi-harness SSoT model catalog.")
    parser.add_argument("--check", action="store_true", help="Verify catalog.json and derived files are in sync and valid.")
    parser.add_argument("--sync-only", action="store_true", help="Sync derived files from catalog.json without fetching/optimizing.")
    parser.add_argument("--fetch", action="store_true", help="Fetch public/local catalogs and update model metadata.")
    parser.add_argument("--optimize", action="store_true", help="Run Pareto optimization across harness tiers.")
    parser.add_argument("--dry-run", action="store_true", help="Evaluate changes without modifying files.")
    parser.add_argument("--report", action="store_true", help="Print detailed fetch and Pareto scoring report.")
    parser.add_argument("--timeout", type=float, default=5.0, help="HTTP timeout per feed in seconds.")
    args = parser.parse_args()

    root = find_repo_root()
    cat_path = canonical_catalog_path(root)
    if not cat_path.is_file():
        print(f"FAIL: catalog not found: {cat_path}", file=sys.stderr)
        return 1

    original_catalog = _load_json(cat_path)
    working_catalog = copy.deepcopy(original_catalog)

    if args.check:
        expected = build_derived_outputs(root, working_catalog)
        drifted = []
        for path, want in expected.items():
            if not path.is_file():
                drifted.append(f"missing: {path}")
                continue
            actual = _read_bounded_text(path, MAX_FEED_BYTES)
            if path.suffix == ".json":
                if _strict_json_loads(actual) != _strict_json_loads(want):
                    drifted.append(f"drift: {path}")
            elif actual != want:
                drifted.append(f"drift: {path}")

        ok, msg = _validate_written_tree(root)
        if drifted or not ok:
            for d in drifted:
                print(f"FAIL: {d}", file=sys.stderr)
            if not ok:
                print(f"FAIL: validation error:\n{msg}", file=sys.stderr)
            return 1
        print(f"PASS: catalog.json and all {len(expected)} derived files are in sync and valid")
        return 0

    # Default pipeline when invoked without --sync-only/--check runs fetch + optimize
    do_fetch = args.fetch or (not args.sync_only and not args.optimize)
    do_optimize = args.optimize or (not args.sync_only and not args.fetch)

    fetch_notes: list[str] = []
    opt_rows: list[dict] = []

    if do_fetch and not args.sync_only:
        fetch_notes = fetch_and_merge(working_catalog, timeout=args.timeout)

    if do_optimize and not args.sync_only:
        opt_rows = optimize_catalog(working_catalog)

    if (do_fetch or do_optimize) and working_catalog != original_catalog:
        working_catalog["updated_at"] = (
            dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        )

    outputs = build_derived_outputs(root, working_catalog)

    if args.report or args.dry_run:
        print_report(fetch_notes, opt_rows)

    if args.dry_run:
        changed = [str(p.relative_to(root)) for p, content in outputs.items() if not p.exists() or _read_bounded_text(p, MAX_FEED_BYTES) != content]
        if working_catalog != original_catalog:
            changed.insert(0, str(cat_path.relative_to(root)))
        print(f"\nDRY-RUN: {len(changed)} file(s) would be updated: {changed}")
        return 0

    catalog_text = _dump_json(working_catalog) if working_catalog != original_catalog else _read_bounded_text(cat_path, MAX_FEED_BYTES)
    ok, msg = apply_with_rollback(root, cat_path, catalog_text, outputs)
    if not ok:
        print(f"FAIL: {msg}", file=sys.stderr)
        return 1

    print(f"PASS: catalog and {len(outputs)} derived file(s) synced and validated")
    return 0


if __name__ == "__main__":
    sys.exit(main())
