#!/usr/bin/env bash
# install.sh -- deploy Antigravity (AGY) configuration into ~/.agy, ~/.gemini, and XDG dirs
# (called by `make agy/install` and `devrun` initialization).
#
# Usage: ROOTDIR=<dotfiles checkout> HOME=<home> install.sh [--force-repo-defaults]
#
# Why settings.json is merged as a 0600 regular file (never a symlink):
#   1. Antigravity CLI (`cli_setting_manager.go`) writes ~/.gemini/antigravity-cli/settings.json
#      via temp-file + atomic rename (0600) whenever `/model`, `/config`, Shift+Tab mode, or
#      workspace trust (`trustedWorkspaces`) changes, destroying any symlink.
#   2. Conversely, deploying a plain symlink over settings.json wipes runtime state
#      (`trustedWorkspaces`, `model`, `permissions`, `agentMode`, `toolPermission`, etc.).
#   3. Following `agent/harnesses/primeagent/install.sh`, ~/.gemini/antigravity-cli/settings.json
#      is maintained as a 0600 regular file = live * repo-owned keys * preserved runtime keys,
#      rewritten atomically only when missing, a symlink, or JSON-inequal under jq `==`.
set -euo pipefail

die() { printf 'agy/install: error: %s\n' "$1" >&2; exit 1; }
note() { printf 'agy/install: %s\n' "$1"; }
warn() { printf 'agy/install: warning: %s\n' "$1" >&2; }

FORCE_REPO_DEFAULTS=0
for arg in "$@"; do
	case "$arg" in
	--force-repo-defaults) FORCE_REPO_DEFAULTS=1 ;;
	*) die "unknown argument '$arg' (usage: install.sh [--force-repo-defaults])" ;;
	esac
done

: "${ROOTDIR:?ROOTDIR unset}"
[[ "${HOME-}" == /* && -n "${HOME//\//}" && -d "$HOME" ]] ||
	die "HOME='${HOME-}' must be an existing absolute directory other than /"

ROOTDIR="${ROOTDIR%/}"
[[ -d "$ROOTDIR" ]] || die "ROOTDIR='$ROOTDIR' does not exist"
ROOT_REAL="$(cd -P "$ROOTDIR" && pwd)"
AGY_SRC="$ROOTDIR/agent/harnesses/agy"
[[ -f "$AGY_SRC/settings.json" ]] || die "missing $AGY_SRC/settings.json"

command -v jq >/dev/null 2>&1 || die "jq not found in PATH"
command -v python3 >/dev/null 2>&1 || die "python3 not found in PATH"

# Resolve canonical path of an existing file or directory portably (works on Linux and macOS).
canon_path() {
	local p="$1"
	if [[ -d "$p" ]]; then
		(cd -P "$p" 2>/dev/null && pwd)
	elif [[ -e "$p" ]]; then
		local d="${p%/*}" b="${p##*/}"
		[[ "$d" == "$p" ]] && d="."
		(cd -P "$d" 2>/dev/null && printf '%s/%s\n' "$(pwd)" "$b")
	else
		return 1
	fi
}

# A symlink whose target belongs to this dotfiles checkout (including host<->container $HOME aliases).
owned() {
	local t
	[[ -L "$1" ]] || return 1
	t="$(readlink "$1")"
	case "$t" in
	*/..|*/../*|..|../*) return 1 ;;
	esac
	[[ "$t" == "$ROOTDIR"/* || "$t" == "$ROOT_REAL"/* \
		|| "$t" =~ ^/(home|Users)/[^/]+/go/src/github\.com/kpango/dotfiles/agent/.+ ]]
}

# Atomically create or replace a symlink via temp-symlink + os.replace(2).
atomic_symlink() {
	python3 -I -B - "$1" "$2" <<'PY'
import errno
import os
import secrets
import sys

src, dest = sys.argv[1], sys.argv[2]
parent = os.path.dirname(dest) or "."
base = os.path.basename(dest)
tmp_path = None
try:
    for _ in range(32):
        cand = os.path.join(parent, f".{base}.tmp.{os.getpid()}.{secrets.token_hex(6)}")
        try:
            os.symlink(src, cand)
            tmp_path = cand
            break
        except FileExistsError:
            continue
    if tmp_path is None:
        raise OSError(errno.EEXIST, "could not allocate temp symlink", dest)
    os.replace(tmp_path, dest)
    tmp_path = None
finally:
    if tmp_path is not None:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
PY
}

# link <src> <dest>: create or retarget our symlink; preserve an already-resolving symlink to the
# same real target so macOS host (/Users/<user>/...) and devrun container (/home/kpango/...) do not churn.
link() {
	local src="$1" dest="$2"
	[[ -e "$src" ]] || die "missing symlink source: $src"
	if [[ -L "$dest" ]]; then
		local cur_target
		cur_target="$(readlink "$dest")"
		[[ "$cur_target" == "$src" ]] && return 0
		if [[ -e "$dest" ]] && owned "$dest"; then
			local c_src c_dest
			c_src="$(canon_path "$src" || true)"
			c_dest="$(canon_path "$dest" || true)"
			if [[ -n "$c_src" && "$c_src" == "$c_dest" ]]; then
				return 0
			fi
		fi
		owned "$dest" || { warn "$dest is a symlink not into $ROOTDIR; left alone"; return 0; }
	elif [[ -e "$dest" ]]; then
		warn "$dest exists and is not a symlink; left alone"
		return 0
	fi
	atomic_symlink "$src" "$dest" || die "failed to link $dest -> $src"
	note "linked $dest -> $src"
}

own_dir() {
	if owned "$1"; then
		rm -f "$1"
		note "removed old directory symlink $1"
	fi
	[[ -L "$1" ]] && die "$1 is a symlink not into $ROOTDIR; move it away and re-run"
	(umask 077 && mkdir -p "$1")
}

# Verify every path component strictly beneath $HOME is not a symlink (and if existing, is a directory),
# without rejecting OS-managed symlinks above $HOME (e.g. macOS /var -> /private/var).
dir_ok() {
	local p="$1" home_norm="${HOME%/}"
	if [[ "$p" == "$home_norm"/* ]]; then
		local rel="${p#"$home_norm"/}" cur="$home_norm" part
		local IFS='/'
		local -a parts
		read -r -a parts <<< "$rel"
		for part in ${parts[@]+"${parts[@]}"}; do
			[[ -z "$part" ]] && continue
			cur="$cur/$part"
			[[ ! -L "$cur" ]] || return 1
			if [[ -e "$cur" && ! -d "$cur" ]]; then
				return 1
			fi
		done
		return 0
	fi
	while [[ -n "$p" && ! -e "$p" && ! -L "$p" && "$p" == */* ]]; do p="${p%/*}"; done
	[[ -n "$p" && -d "$p" && ! -L "$p" ]]
}

fchmod_dirs_0700() {
	python3 -I -B - "$@" <<'PY'
import errno
import os
import stat
import sys

flags = (
    os.O_RDONLY
    | getattr(os, "O_DIRECTORY", 0)
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_CLOEXEC", 0)
)
for path in sys.argv[1:]:
    fd = os.open(path, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            raise OSError(errno.ENOTDIR, "not a directory", path)
        if stat.S_IMODE(st.st_mode) != 0o700:
            os.fchmod(fd, 0o700)
    finally:
        os.close(fd)
PY
}

fchmod_file_0600() {
	python3 -I -B - "$1" <<'PY'
import errno
import os
import stat
import sys

path = sys.argv[1]
flags = (
    os.O_RDONLY
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_NONBLOCK", 0)
    | getattr(os, "O_CLOEXEC", 0)
)
fd = os.open(path, flags)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        raise OSError(errno.EINVAL, "not a regular file", path)
    if stat.S_IMODE(st.st_mode) != 0o600:
        os.fchmod(fd, 0o600)
finally:
    os.close(fd)
PY
}

copy_regular_backup() {
	python3 -I -B - "$1" "$2" <<'PY'
import errno
import os
import stat
import sys

src, dst = sys.argv[1], sys.argv[2]
in_flags = (
    os.O_RDONLY
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_NONBLOCK", 0)
    | getattr(os, "O_CLOEXEC", 0)
)
out_flags = (
    os.O_WRONLY
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_TRUNC", 0)
    | getattr(os, "O_CLOEXEC", 0)
)
in_fd = os.open(src, in_flags)
try:
    st = os.fstat(in_fd)
    if not stat.S_ISREG(st.st_mode):
        raise OSError(errno.EINVAL, "not a regular file", src)
    with os.fdopen(in_fd, "rb") as rfp:
        in_fd = -1
        data = rfp.read()
finally:
    if in_fd >= 0:
        os.close(in_fd)

out_fd = os.open(dst, out_flags)
try:
    st_out = os.fstat(out_fd)
    if not stat.S_ISREG(st_out.st_mode):
        raise OSError(errno.EINVAL, "backup is not a regular file", dst)
    os.fchmod(out_fd, 0o600)
    view = memoryview(data)
    written = 0
    while written < len(view):
        written += os.write(out_fd, view[written:])
    os.fsync(out_fd)
finally:
    os.close(out_fd)
PY
}

atomic_write_settings_0600() {
	python3 -I -B -c '
import errno
import os
import secrets
import sys

dest = sys.argv[1]
parent = os.path.dirname(dest) or "."
payload = sys.stdin.buffer.read()
if not payload.strip():
    raise ValueError("refusing to write empty settings.json")
if not payload.endswith(b"\n"):
    payload += b"\n"

open_flags = (
    os.O_WRONLY
    | os.O_CREAT
    | os.O_EXCL
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_CLOEXEC", 0)
)
tmp_path = None
fd = -1
try:
    for _ in range(32):
        cand = os.path.join(parent, f".settings.json.{os.getpid()}.{secrets.token_hex(6)}")
        try:
            fd = os.open(cand, open_flags, 0o600)
            tmp_path = cand
            break
        except FileExistsError:
            continue
    if fd < 0 or tmp_path is None:
        raise OSError(errno.EEXIST, "could not allocate temp settings file", dest)
    os.fchmod(fd, 0o600)
    view = memoryview(payload)
    written = 0
    while written < len(view):
        written += os.write(fd, view[written:])
    os.fsync(fd)
    os.close(fd)
    fd = -1

    os.replace(tmp_path, dest)
    tmp_path = None

    dir_flags = (
        os.O_RDONLY
        | getattr(os, "O_DIRECTORY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    dir_fd = os.open(parent, dir_flags)
    try:
        try:
            os.fsync(dir_fd)
        except OSError as exc:
            ignored = {errno.EINVAL, errno.EBADF, errno.EPERM, errno.EOPNOTSUPP}
            if hasattr(errno, "ENOTSUP"):
                ignored.add(errno.ENOTSUP)
            if exc.errno not in ignored:
                raise
    finally:
        os.close(dir_fd)
finally:
    if fd >= 0:
        os.close(fd)
    if tmp_path is not None:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
' "$1"
}

resolve_live_src() {
	local live_path="$1" emit_warn="$2"
	LIVE_SRC=""
	if [[ -L "$live_path" ]]; then
		owned "$live_path" || die "$live_path is a symlink not into $ROOTDIR; move it away and re-run (must be a regular file)"
		if [[ -e "$live_path" ]]; then
			LIVE_SRC="$live_path"
		elif [[ "$emit_warn" -eq 1 ]]; then
			warn "$live_path is a dangling symlink; starting from {}"
		fi
	elif [[ -e "$live_path" ]]; then
		LIVE_SRC="$live_path"
	fi
	[[ -z "$LIVE_SRC" || -f "$LIVE_SRC" ]] || die "$live_path is not a regular file; move it away and re-run"
}

merge_settings_json() {
	local src_path="$1"
	{
		if [[ -z "$src_path" ]]; then
			printf '{}\n'
		else
			python3 -I -B - "$src_path" <<'PY'
import errno
import os
import stat
import sys

path = sys.argv[1]
flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
fd = os.open(path, flags)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        raise OSError(errno.EINVAL, "not a regular file", path)
    with os.fdopen(fd, "rb") as fp:
        fd = -1
        sys.stdout.buffer.write(fp.read())
finally:
    if fd >= 0:
        os.close(fd)
PY
		fi
	} |
		jq -e -s \
			--slurpfile repo "$AGY_SRC/settings.json" \
			--arg rootdir "$ROOTDIR" \
			--arg rootreal "$ROOT_REAL" \
			--argjson force "$FORCE_REPO_DEFAULTS" '
		def uniq: reduce .[] as $x ([]; if any(.[]; . == $x) then . else . + [$x] end);
		def keep_str($obj; $k):
			if $force == 0 and (($obj[$k] // null) | type) == "string" and ($obj[$k] | length) > 0
			then { ($k): $obj[$k] }
			else {}
			end;
		if length != 1 or (.[0] | type) != "object" then error("live settings.json is not a JSON object") else .[0] end
		| . as $l
		| ($repo[0]) as $r
		| ($l * $r)
		* keep_str($l; "model")
		* keep_str($l; "agentMode")
		* keep_str($l; "toolPermission")
		* keep_str($l; "artifactReviewPolicy")
		* {
			trustedWorkspaces: (
				(($r.trustedWorkspaces // [])
				 + (if ($l.trustedWorkspaces | type) == "array" then $l.trustedWorkspaces else [] end)
				 + [$rootdir, $rootreal])
				| map(select(type == "string" and length > 0))
				| uniq
			)
		}
		# Repo-owned keys are REPLACED, not deep-merged: `live * repo` can never delete a key that the repo dropped
		# (e.g. a retired MCP server stayed in the live file forever and validate-harness.sh then failed on it).
		| reduce ("mcpServers", "security", "statusLine", "worktree") as $k (.; if ($r | has($k)) then .[$k] = $r[$k] else . end)
		| if type == "object" then . else error("merged settings.json is not a JSON object") end'
}

prune() {
	local dir="$1" l n w keep
	shift
	while IFS= read -r -d '' l; do
		n="${l##*/}"
		keep=0
		for w in "$@"; do [[ "$n" == "$w" ]] && keep=1 && break; done
		[[ $keep -eq 0 ]] && owned "$l" && rm -f "$l" && note "removed stale $l"
	done < <(find "$dir" -mindepth 1 -maxdepth 1 -type l -print0)
	return 0
}

# ---------------------------------------------------------------- preflight (no changes yet)
PERSIST_DIRS=(
	"$HOME/.agy"
	"$HOME/.agy/policies"
	"$HOME/.gemini"
	"$HOME/.gemini/antigravity-cli"
	"$HOME/.gemini/antigravity-cli/conversations"
	"$HOME/.gemini/antigravity-cli/brain"
	"$HOME/.gemini/antigravity-cli/annotations"
	"$HOME/.gemini/antigravity-cli/cache"
	"$HOME/.gemini/antigravity"
	"$HOME/.gemini/antigravity/conversations"
	"$HOME/.gemini/config"
	"$HOME/.gemini/config/projects"
	"$HOME/.gemini/policies"
	"$HOME/.agent/memory"
	"$HOME/.gemini/extensions"
	"$HOME/.antigravity"
	"$HOME/.config/Antigravity"
	"$HOME/.config/antigravity"
	"$HOME/.cache/antigravity"
)

SENSITIVE_DIRS=(
	"$HOME/.agy"
	"$HOME/.gemini/antigravity-cli"
	"$HOME/.config/antigravity"
	"$HOME/.agent"
	"$HOME/.agent/memory"
)

for d in "${PERSIST_DIRS[@]}"; do
	dir_ok "$d" || die "$d is not a directory (or creatable as one); move it away and re-run"
done
for d in "$HOME/.agy/hooks" "$HOME/.gemini/hooks"; do
	if [[ -L "$d" ]]; then
		owned "$d" || die "$d is a symlink not into $ROOTDIR; move it away and re-run"
	elif ! dir_ok "$d"; then
		die "$d is not a directory; move it away and re-run"
	fi
done

SYMLINK_SOURCES=(
	"$AGY_SRC/AGENTS.md"
	"$AGY_SRC/SYSTEM.md"
	"$ROOTDIR/agent/SWARM.md"
	"$ROOTDIR/agent/SWARM_REFERENCES.md"
	"$ROOTDIR/agent/RTK.md"
	"$AGY_SRC/settings.json"
	"$ROOTDIR/agent/mcp/mcp_config.json"
	"$AGY_SRC/model-routing.json"
	"$AGY_SRC/policies/policy.toml"
	"$AGY_SRC/hooks/hooks.json"
	"$ROOTDIR/agent/agents"
	"$ROOTDIR/agent/skills"
	"$ROOTDIR/agent/rules"
)
for src in "${SYMLINK_SOURCES[@]}"; do
	[[ -e "$src" ]] || die "missing symlink source: $src"
done

hook_files=()
hook_names=()
for hd in "$AGY_SRC/hooks" "$ROOTDIR/agent/hooks/agy"; do
	[[ -d "$hd" ]] || continue
	for hf in "$hd"/*; do
		[[ -f "$hf" ]] || continue
		hook_files+=("$hf")
		hook_names+=("${hf##*/}")
	done
done

live="$HOME/.gemini/antigravity-cli/settings.json"
LIVE_SRC=""
resolve_live_src "$live" 0
merge_settings_json "$LIVE_SRC" >/dev/null || die "could not merge $live (left unchanged)"

# ---------------------------------------------------------------- changes
on_exit() {
	local rc=$?
	[[ $rc -eq 0 ]] || warn "stopped part-way through the changes (settings.json is written last); fix the error above and re-run"
}
trap on_exit EXIT

(umask 077 && mkdir -p "${PERSIST_DIRS[@]}")
fchmod_dirs_0700 "${SENSITIVE_DIRS[@]}" || die "failed to enforce 0700 on sensitive directories"

# ~/.agy symlinks
link "$AGY_SRC/AGENTS.md"                "$HOME/.agy/AGENTS.md"
link "$AGY_SRC/SYSTEM.md"                "$HOME/.agy/SYSTEM.md"
link "$ROOTDIR/agent/SWARM.md"           "$HOME/.agy/SWARM.md"
link "$ROOTDIR/agent/SWARM_REFERENCES.md" "$HOME/.agy/SWARM_REFERENCES.md"
link "$ROOTDIR/agent/RTK.md"             "$HOME/.agy/RTK.md"
link "$AGY_SRC/settings.json"            "$HOME/.agy/settings.json"
link "$ROOTDIR/agent/mcp/mcp_config.json"          "$HOME/.agy/mcp_config.json"
link "$AGY_SRC/model-routing.json"       "$HOME/.agy/model-routing.json"
link "$AGY_SRC/policies/policy.toml"     "$HOME/.agy/policies/policy.toml"
link "$AGY_SRC/policies/policy.toml"     "$HOME/.agy/policies/rules.toml"
link "$ROOTDIR/agent/agents"             "$HOME/.agy/agents"
link "$ROOTDIR/agent/skills"             "$HOME/.agy/skills"
link "$ROOTDIR/agent/rules"              "$HOME/.agy/rules"

own_dir "$HOME/.agy/hooks"
for hf in "${hook_files[@]}"; do
	link "$hf" "$HOME/.agy/hooks/${hf##*/}"
done
prune "$HOME/.agy/hooks" "${hook_names[@]}"

# ~/.gemini symlinks
link "$AGY_SRC/AGENTS.md"                "$HOME/.gemini/AGENTS.md"
link "$AGY_SRC/AGENTS.md"                "$HOME/.gemini/GEMINI.md"
link "$AGY_SRC/SYSTEM.md"                "$HOME/.gemini/SYSTEM.md"
link "$ROOTDIR/agent/SWARM.md"           "$HOME/.gemini/SWARM.md"
link "$ROOTDIR/agent/SWARM_REFERENCES.md" "$HOME/.gemini/SWARM_REFERENCES.md"
link "$ROOTDIR/agent/RTK.md"             "$HOME/.gemini/RTK.md"
link "$AGY_SRC/settings.json"            "$HOME/.gemini/settings.json"
link "$AGY_SRC/model-routing.json"       "$HOME/.gemini/model-routing.json"
link "$AGY_SRC/policies/policy.toml"     "$HOME/.gemini/policies/policy.toml"
link "$AGY_SRC/policies/policy.toml"     "$HOME/.gemini/policies/rules.toml"
link "$ROOTDIR/agent/mcp/mcp_config.json"          "$HOME/.gemini/config/mcp_config.json"
link "$AGY_SRC/hooks/hooks.json"         "$HOME/.gemini/config/hooks.json"
link "$AGY_SRC/hooks/hooks.json"         "$HOME/.gemini/antigravity-cli/hooks.json"
link "$AGY_SRC/model-routing.json"       "$HOME/.gemini/config/model-routing.json"
link "$ROOTDIR/agent/skills"             "$HOME/.gemini/config/skills"
link "$ROOTDIR/agent/rules"              "$HOME/.gemini/config/rules"
link "$ROOTDIR/agent/agents"             "$HOME/.gemini/config/agents"
link "$ROOTDIR/agent/skills"             "$HOME/.gemini/skills"
link "$ROOTDIR/agent/rules"              "$HOME/.gemini/rules"
link "$ROOTDIR/agent/agents"             "$HOME/.gemini/agents"

own_dir "$HOME/.gemini/hooks"
for hf in "${hook_files[@]}"; do
	link "$hf" "$HOME/.gemini/hooks/${hf##*/}"
done
prune "$HOME/.gemini/hooks" "${hook_names[@]}"

# ~/.gemini/antigravity-cli/settings.json: regular 0600 file, never a symlink.
# Hold an advisory lock across live read -> merge -> diff/same -> backup -> fsync+replace.
sync_live_settings() {
	local lock_file="$HOME/.gemini/antigravity-cli/.settings.install.lock"
	[[ ! -L "$lock_file" ]] || die "$lock_file is a symlink; refusing to lock"
	local old_umask
	old_umask="$(umask)"
	umask 077
	exec 9>"$lock_file"
	umask "$old_umask"
	if command -v flock >/dev/null 2>&1; then
		flock -w 5 9 || die "could not acquire lock on $lock_file"
	fi

	resolve_live_src "$live" 1
	local new_json write_settings=1 settings_diff="" same=""
	new_json="$(merge_settings_json "$LIVE_SRC")" || die "could not merge $live (left unchanged)"

	if [[ -n "$LIVE_SRC" ]]; then
		settings_diff="$(jq -r -n --slurpfile o "$LIVE_SRC" --argjson n "$new_json" '
			def d($o; $n; $p):
				if ($o | type) == "object" and ($n | type) == "object" then $o | to_entries[] | d(.value; $n[.key]; $p + [.key])
				elif $o != null and $o != $n then "agy/install: settings.json \($p | join(".")): \($o | tojson) -> \($n | tojson)"
				else empty end;
			d($o[0]; $n; [])')" || die "could not diff $live against the merged settings (left unchanged)"
		same="$(jq -n --slurpfile o "$LIVE_SRC" --argjson n "$new_json" '$o[0] == $n')" ||
			die "could not compare $live with the merged settings (left unchanged)"
		if [[ ! -L "$live" && "$same" == true ]]; then
			write_settings=0
		fi
	fi

	if [[ $write_settings -eq 1 ]]; then
		[[ -z "$settings_diff" ]] || printf '%s\n' "$settings_diff"
		if [[ -e "$live" && ! -L "$live" ]]; then
			local bak
			bak="$(umask 077 && mktemp "$live.bak.$(date +%Y%m%d%H%M%S).XXXXXX")"
			copy_regular_backup "$live" "$bak" || die "failed to back up $live to $bak"
			note "previous settings.json saved as $bak"
		fi
		printf '%s\n' "$new_json" | jq -e 'type == "object"' >/dev/null ||
			die "merged settings.json failed validation (left unchanged)"
		printf '%s\n' "$new_json" | atomic_write_settings_0600 "$live" ||
			die "failed to write $live atomically"
		note "wrote $live (0600)"
	else
		fchmod_file_0600 "$live" || die "failed to enforce 0600 on $live"
	fi

	exec 9>&-
}

sync_live_settings

note "done"
