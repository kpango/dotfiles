#!/usr/bin/env python3
"""Check or refresh harness settings in this checkout, not in HOME."""

import argparse
import copy
import difflib
import errno
import json
import os
import secrets
import stat
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
AGY = ROOT / "agent/harnesses/agy"
PI = ROOT / "agent/harnesses/pi"
CLAUDE_PROJECT = ROOT / "agent/project/claude"

REMOTE_TRANSPORT_KEYS = ("url", "httpUrl", "serverUrl", "sseUrl", "endpoint", "headers")
MAX_JSON_BYTES = 4 * 1024 * 1024
MAX_JSON_DEPTH = 64


def is_strict_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _has_surrogate(value):
    return any(0xD800 <= ord(ch) <= 0xDFFF for ch in value)


def _has_control_char(value):
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def exact_json_equal(left, right):
    """Compare decoded JSON values without conflating bool with int."""
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        if left.keys() != right.keys():
            return False
        return all(exact_json_equal(left[k], right[k]) for k in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(
            exact_json_equal(a, b) for a, b in zip(left, right)
        )
    return left == right


def strict_json_loads(data, location=None):
    """Parse JSON strictly, enforcing size/depth bounds, UTF-8 hygiene, and unique keys."""
    suffix = f" in {location}" if location else ""
    if isinstance(data, (bytes, bytearray)):
        if len(data) > MAX_JSON_BYTES:
            raise ValueError(f"JSON exceeds {MAX_JSON_BYTES} bytes{suffix}")
        if data.startswith(b"\xef\xbb\xbf"):
            raise ValueError(f"unexpected UTF-8 BOM{suffix}")
        text = data.decode("utf-8")
    elif isinstance(data, str):
        text = data
        if text.startswith("\ufeff"):
            raise ValueError(f"unexpected UTF-8 BOM{suffix}")
        if _has_surrogate(text):
            raise ValueError(f"unpaired Unicode surrogate in JSON{suffix}")
        if len(text.encode("utf-8")) > MAX_JSON_BYTES:
            raise ValueError(f"JSON exceeds {MAX_JSON_BYTES} bytes{suffix}")
    else:
        raise TypeError(f"expected bytes or str JSON input{suffix}")

    if text.startswith("\ufeff"):
        raise ValueError(f"unexpected UTF-8 BOM{suffix}")
    if _has_surrogate(text):
        raise ValueError(f"unpaired Unicode surrogate in JSON{suffix}")

    def reject_duplicate_keys(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                raise ValueError(f"duplicate JSON key {key!r}{suffix}")
            obj[key] = value
        return obj

    def reject_constant(token):
        raise ValueError(f"non-standard JSON constant {token!r}{suffix}")

    try:
        parsed = json.loads(
            text,
            object_pairs_hook=reject_duplicate_keys,
            parse_constant=reject_constant,
        )
    except RecursionError:
        raise ValueError(f"JSON nesting depth exceeds {MAX_JSON_DEPTH}{suffix}") from None

    stack = [(parsed, 0)]
    while stack:
        node, depth = stack.pop()
        if isinstance(node, dict):
            next_depth = depth + 1
            if next_depth > MAX_JSON_DEPTH:
                raise ValueError(f"JSON nesting depth exceeds {MAX_JSON_DEPTH}{suffix}")
            for key, value in node.items():
                if _has_surrogate(key):
                    raise ValueError(f"unpaired Unicode surrogate in JSON{suffix}")
                stack.append((value, next_depth))
        elif isinstance(node, list):
            next_depth = depth + 1
            if next_depth > MAX_JSON_DEPTH:
                raise ValueError(f"JSON nesting depth exceeds {MAX_JSON_DEPTH}{suffix}")
            for item in node:
                stack.append((item, next_depth))
        elif isinstance(node, str):
            if _has_surrogate(node):
                raise ValueError(f"unpaired Unicode surrogate in JSON{suffix}")

    return parsed


def json_bytes(value):
    return (
        json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    ).encode("utf-8")


def display(path):
    try:
        return str(path.relative_to(ROOT))
    except ValueError:
        return str(path)


def _relative_parts(path):
    try:
        parts = path.relative_to(ROOT).parts
    except ValueError:
        raise ValueError(f"path outside repository root: {path}") from None
    if not all(p not in ("", ".", "..") for p in parts):
        raise ValueError(f"invalid relative path component in {path}")
    return parts


def _open_dir_below_root(directory, *, missing_msg=None):
    """Open directory relative to ROOT refusing symlinks on every component."""
    parts = _relative_parts(directory)
    dir_fd = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY)
    cur = ROOT
    try:
        for part in parts:
            cur = cur / part
            try:
                next_fd = os.open(
                    part,
                    os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                    dir_fd=dir_fd,
                )
            except OSError as exc:
                if exc.errno == errno.ELOOP:
                    raise ValueError(f"refusing symlink at {display(cur)}") from None
                if exc.errno == errno.ENOTDIR:
                    try:
                        st = os.lstat(part, dir_fd=dir_fd)
                    except OSError:
                        st = None
                    if st is not None and stat.S_ISLNK(st.st_mode):
                        raise ValueError(f"refusing symlink at {display(cur)}") from None
                if exc.errno in (errno.ENOENT, errno.ENOTDIR) and missing_msg:
                    raise ValueError(f"{missing_msg}: {display(directory)}") from None
                raise
            os.close(dir_fd)
            dir_fd = next_fd
        return dir_fd
    except BaseException:
        os.close(dir_fd)
        raise


def read_regular_bytes(path, *, allow_missing=False, missing_dir_msg=None):
    """Read a regular file below ROOT using O_NOFOLLOW + fstat(S_ISREG)."""
    _relative_parts(path)
    dir_fd = _open_dir_below_root(path.parent, missing_msg=missing_dir_msg)
    fd = -1
    try:
        try:
            fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise ValueError(f"refusing symlink at {display(path)}") from None
            if exc.errno == errno.ENOENT:
                if allow_missing:
                    return None
                raise FileNotFoundError(
                    errno.ENOENT, os.strerror(errno.ENOENT), display(path)
                ) from None
            raise
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"not a regular file: {display(path)}")
        if st.st_nlink != 1:
            raise ValueError(f"refusing hardlink at {display(path)}")
        if st.st_size > MAX_JSON_BYTES:
            raise ValueError(f"JSON file exceeds {MAX_JSON_BYTES} bytes: {display(path)}")
        with os.fdopen(fd, "rb") as stream:
            fd = -1
            data = stream.read(MAX_JSON_BYTES + 1)
        if len(data) > MAX_JSON_BYTES:
            raise ValueError(f"JSON file exceeds {MAX_JSON_BYTES} bytes: {display(path)}")
        return data
    finally:
        if fd >= 0:
            os.close(fd)
        os.close(dir_fd)


def update_json(path, update):
    current = read_regular_bytes(
        path, allow_missing=False, missing_dir_msg="missing output directory"
    )
    settings = strict_json_loads(current, display(path))
    if not isinstance(settings, dict):
        raise ValueError(f"expected a JSON object in {display(path)}")
    before = copy.deepcopy(settings)
    updated = update(settings)
    desired = current if exact_json_equal(updated, before) else json_bytes(updated)
    return current, desired


def replace(path, data):
    dir_fd = _open_dir_below_root(path.parent, missing_msg="missing output directory")
    tmp_name = None
    stream = None
    try:
        try:
            st = os.lstat(path.name, dir_fd=dir_fd)
        except FileNotFoundError:
            mode = 0o644
        else:
            if stat.S_ISLNK(st.st_mode):
                raise ValueError(f"refusing symlink at {display(path)}")
            if not stat.S_ISREG(st.st_mode):
                raise ValueError(f"not a regular file: {display(path)}")
            if st.st_nlink != 1:
                raise ValueError(f"refusing hardlink at {display(path)}")
            mode = stat.S_IMODE(st.st_mode) & 0o666

        candidate = f"tmp-parity-{os.getpid()}-{secrets.token_hex(8)}"
        tmp_fd = os.open(
            candidate,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            mode,
            dir_fd=dir_fd,
        )
        tmp_name = candidate
        try:
            stream = os.fdopen(tmp_fd, "wb")
        except BaseException:
            os.close(tmp_fd)
            raise
        fd = stream.fileno()
        stream.write(data)
        stream.flush()
        os.fchmod(fd, mode)
        os.fsync(fd)
        stream.close()
        stream = None

        # Re-verify destination is not a symlink or hardlink right before atomic replace.
        try:
            dst_st = os.lstat(path.name, dir_fd=dir_fd)
        except FileNotFoundError:
            pass
        else:
            if stat.S_ISLNK(dst_st.st_mode):
                raise ValueError(f"refusing symlink at {display(path)}")
            if not stat.S_ISREG(dst_st.st_mode):
                raise ValueError(f"not a regular file: {display(path)}")
            if dst_st.st_nlink != 1:
                raise ValueError(f"refusing hardlink at {display(path)}")

        os.replace(tmp_name, path.name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        tmp_name = None
        try:
            os.fsync(dir_fd)
        except OSError as exc:
            if exc.errno not in (errno.EINVAL, errno.EBADF, errno.EPERM, errno.EROFS):
                raise
    except BaseException:
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass
        if tmp_name is not None:
            try:
                os.unlink(tmp_name, dir_fd=dir_fd)
            except FileNotFoundError:
                pass
        raise
    finally:
        os.close(dir_fd)


def validate_mcp_server(name, entry, location):
    if not isinstance(entry, dict):
        raise ValueError(f"MCP server {name!r} in {location} must be a JSON object")
    if "command" in entry:
        cmd = entry["command"]
        if not isinstance(cmd, str) or not cmd:
            raise ValueError(f"MCP server {name!r} command in {location} must be a non-empty string")
        if _has_control_char(cmd):
            raise ValueError(f"MCP server {name!r} command in {location} contains control characters")
    if "args" in entry:
        args = entry["args"]
        if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
            raise ValueError(f"MCP server {name!r} args in {location} must be a list of strings")
        if any(_has_control_char(a) for a in args):
            raise ValueError(f"MCP server {name!r} args in {location} contain control characters")
    if "env" in entry:
        env = entry["env"]
        if not isinstance(env, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in env.items()
        ):
            raise ValueError(f"MCP server {name!r} env in {location} must be a string map")
    if "timeout" in entry:
        timeout = entry["timeout"]
        if not is_strict_int(timeout) or timeout <= 0:
            raise ValueError(f"MCP server {name!r} timeout in {location} must be a positive integer")
    if "enabled" in entry and not isinstance(entry["enabled"], bool):
        raise ValueError(f"MCP server {name!r} enabled in {location} must be a boolean")
    for key in REMOTE_TRANSPORT_KEYS:
        if key in entry:
            val = entry[key]
            if key == "headers":
                if not isinstance(val, dict) or not all(
                    isinstance(k, str) and isinstance(v, str) for k, v in val.items()
                ):
                    raise ValueError(f"MCP server {name!r} headers in {location} must be a string map")
            elif not isinstance(val, str) or not val:
                raise ValueError(f"MCP server {name!r} {key} in {location} must be a non-empty string")


def projections():
    root_mcp = ROOT / ".mcp.json"
    if os.path.lexists(root_mcp):
        raise ValueError("root .mcp.json conflicts with explicit Claude MCP opt-in")

    agy_config_path = AGY / "mcp_config.json"
    agy_config = strict_json_loads(
        read_regular_bytes(agy_config_path), display(agy_config_path)
    )
    if not isinstance(agy_config, dict) or not isinstance(agy_config.get("mcpServers"), dict):
        raise ValueError("Agy mcp_config.json must contain an mcpServers object")
    agy_servers = agy_config["mcpServers"]
    if "trail" not in agy_servers:
        raise ValueError("Agy mcp_config.json is missing Trail MCP definition")
    trail = agy_servers.pop("trail")
    validate_mcp_server("trail", trail, display(agy_config_path))
    if not exact_json_equal(trail, {"command": "trail", "args": ["mcp"]}):
        raise ValueError("refusing to propagate an unreviewed Trail MCP command")
    for name, server in agy_servers.items():
        validate_mcp_server(name, server, display(agy_config_path))

    def require_object(container, key, location):
        val = container.setdefault(key, {})
        if not isinstance(val, dict):
            raise ValueError(f"expected {key!r} to be a JSON object in {location}")
        return val

    def fill_trail(entry, expected, location):
        if (
            not isinstance(entry, dict)
            or any(
                key in entry and not exact_json_equal(entry[key], value)
                for key, value in expected.items()
            )
            or any(key in entry for key in REMOTE_TRANSPORT_KEYS)
        ):
            raise ValueError(f"conflicting Trail MCP definition in {location}")
        if "timeout" in entry and (not is_strict_int(entry["timeout"]) or entry["timeout"] <= 0):
            raise ValueError(f"Trail MCP timeout in {location} must be a positive integer")
        entry.update(expected)

    def gemini(settings):
        servers = require_object(settings, "mcpServers", ".gemini/settings.json")
        entry = require_object(servers, "trail", ".gemini/settings.json")
        fill_trail(entry, trail, ".gemini/settings.json")
        return settings

    def opencode(settings):
        settings.setdefault("$schema", "https://opencode.ai/config.json")
        mcp = require_object(settings, "mcp", "opencode.json")
        entry = require_object(mcp, "trail", "opencode.json")
        fill_trail(
            entry,
            {"type": "local", "command": [trail["command"], *trail["args"]]},
            "opencode.json",
        )
        if not isinstance(entry.setdefault("enabled", True), bool):
            raise ValueError("OpenCode Trail enabled must be a boolean")
        return settings

    def agy(settings):
        # Agy CLI reads mcp_config.json. Legacy settings mirror only non-Trail servers.
        settings["mcpServers"] = agy_servers
        return settings

    def pi_mcp(settings):
        servers = require_object(settings, "mcpServers", "agent/harnesses/pi/mcp.json")
        entry = require_object(servers, "trail", "agent/harnesses/pi/mcp.json")
        fill_trail(entry, trail, "agent/harnesses/pi/mcp.json")
        for name, server in servers.items():
            validate_mcp_server(name, server, "agent/harnesses/pi/mcp.json")
        return settings

    project_path = CLAUDE_PROJECT / "settings.json"
    project = read_regular_bytes(project_path)
    if not isinstance(strict_json_loads(project, display(project_path)), dict):
        raise ValueError("Claude project settings must be a JSON object")

    claude_dest = ROOT / ".claude/settings.json"
    trail_mcp_dest = CLAUDE_PROJECT / "trail-mcp.json"
    return {
        claude_dest: (
            read_regular_bytes(
                claude_dest, allow_missing=True, missing_dir_msg="missing output directory"
            ),
            project,
        ),
        # A local opt-in file, not root .mcp.json (some user policies auto-approve it).
        trail_mcp_dest: (
            read_regular_bytes(
                trail_mcp_dest, allow_missing=True, missing_dir_msg="missing output directory"
            ),
            json_bytes({"type": "stdio", **trail}),
        ),
        ROOT / ".gemini/settings.json": update_json(ROOT / ".gemini/settings.json", gemini),
        # Keep OpenCode's native entrypoint intact.
        ROOT / "opencode.json": update_json(ROOT / "opencode.json", opencode),
        AGY / "settings.json": update_json(AGY / "settings.json", agy),
        PI / "mcp.json": update_json(PI / "mcp.json", pi_mcp),
    }


def print_diff(path, current, desired):
    rel = display(path)
    old_lines = (
        current.decode("utf-8", errors="replace").splitlines(keepends=True)
        if current is not None
        else []
    )
    new_lines = desired.decode("utf-8").splitlines(keepends=True)
    sys.stdout.writelines(
        difflib.unified_diff(old_lines, new_lines, fromfile=f"a/{rel}", tofile=f"b/{rel}")
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--write", action="store_true")
    parser.add_argument(
        "--diff",
        action="store_true",
        help="show unified diff for stale files (only with --check)",
    )
    args = parser.parse_args()
    if args.diff and not args.check:
        parser.error("--diff requires --check")

    try:
        outputs = projections()
        stale = [
            path for path, (current, desired) in outputs.items() if current != desired
        ]
        for path in stale:
            current, desired = outputs[path]
            if args.write:
                replace(path, desired)
            print(f"{'updated' if args.write else 'stale'}: {display(path)}")
            if args.diff:
                print_diff(path, current, desired)
        if stale and args.check:
            print("Run: python3 -I agent/scripts/gen-harness-parity.py --write", file=sys.stderr)
            return 1
    except (OSError, AttributeError, KeyError, TypeError, ValueError) as exc:
        print(f"gen-harness-parity: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
