#!/usr/bin/env bash
# Point each harness memory dir at the shared host-only memory store ~/.agent/memory.
#
# Usage: agent-memory-link.sh <link>...   (each <link> must be an absolute path under $HOME,
#        e.g. "$HOME/.claude/memory" "$HOME/.pi/agent/memory"; "." / ".." components are
#        rejected, trailing slashes are ignored)
#
# The store holds private data (credential entry names, LAN layout), so it lives only on the
# host and is never tracked by git. Links are created RELATIVE (~/.claude/memory ->
# ../.agent/memory) so they still resolve when $HOME is mounted at a different path inside a
# container. For every <link>:
#   - already a symlink resolving to the store  -> kept; rewritten as the relative form if it
#     (including pre-staged store-pointing         was written another way (e.g. absolute)
#      relative dangling symlinks)
#   - a symlink to anything else or ELOOP       -> abort, nothing changed
#   - missing                                   -> parent created, symlink created
#   - a real directory                          -> its entries (incl. nested) are moved into the
#                                                  store, the emptied directory is removed,
#                                                  symlink created (st_nlink == 1 enforced)
#   - anything else (regular file, ...)         -> abort, nothing changed
#   - the store itself, an ancestor of it or a path inside it (also via symlinked parents)
#                                               -> abort, nothing changed
# All links are checked before anything is changed (writability of the parents included): an
# entry whose name already exists in the store with different content aborts the whole run
# with the conflicting paths listed (identical regular files are not a conflict; the
# duplicate is dropped). Runs on bash 3.2 (macOS /bin/bash): no associative arrays.
set -euo pipefail

die() {
	printf 'agent-memory-link: %s\n' "$*" >&2
	exit 1
}

_MEMLINK_TMP_DIR=""
_cleanup_memlink_tmp() {
	if [[ -n "${_MEMLINK_TMP_DIR:-}" ]]; then
		rm -rf -- "$_MEMLINK_TMP_DIR"
		_MEMLINK_TMP_DIR=""
	fi
}
trap '_cleanup_memlink_tmp' EXIT
trap '_cleanup_memlink_tmp; trap - INT; kill -INT $$' INT
trap '_cleanup_memlink_tmp; trap - TERM; kill -TERM $$' TERM

[[ -n "${HOME:-}" && "$HOME" == /* ]] || die "HOME must be an absolute path"
[[ $# -gt 0 ]] || die "usage: $0 <link>..."

home="$HOME"
while [[ "$home" == */ && "$home" != / ]]; do home="${home%/}"; done
[[ "$home" != / ]] || die "HOME must not be /"
agent_dir="$home/.agent"
store="$agent_dir/memory"

# Lexically normalize an absolute path (preserves spaces; resolves //, ., ..).
norm_abs_path() {
	local p="$1" part out=""
	local IFS='/'
	local -a parts stack
	stack=()
	read -r -a parts <<< "${p#/}"
	for part in ${parts[@]+"${parts[@]}"}; do
		case "$part" in
		"" | ".") continue ;;
		"..")
			if [[ ${#stack[@]} -gt 0 ]]; then
				unset "stack[$((${#stack[@]} - 1))]"
			fi
			;;
		*)
			stack+=("$part")
			;;
		esac
	done
	for part in ${stack[@]+"${stack[@]}"}; do
		out="$out/$part"
	done
	printf '%s\n' "${out:-/}"
}

# phys <abs path>: physical path (symlinks in existing ancestors resolved); the part that does
# not exist yet is appended verbatim. Fails if an existing ancestor is not a directory.
phys() {
	local p="$1" rest="" d
	while [[ ! -d "$p" ]]; do
		[[ ! -e "$p" && ! -L "$p" ]] || return 1
		rest="/${p##*/}$rest"
		p="${p%/*}"
		[[ -n "$p" ]] || p=/
	done
	d="$(cd -P -- "$p" && pwd)" || return 1
	[[ "$d" != / ]] || d=""
	printf '%s%s\n' "$d" "$rest"
}

# Resolve a dangling or looping symlink chain (Bash 3.2 compatible, max 40 hops).
# Prints normalized physical target path and returns 0, returns 2 on ELOOP, 1 on other errors.
resolve_dangling_or_loop() {
	local cur="$1" hops=0 parent_dir d t
	while [[ -L "$cur" ]]; do
		hops=$((hops + 1))
		if [[ "$hops" -gt 40 ]]; then
			return 2
		fi
		parent_dir="${cur%/*}"
		[[ -n "$parent_dir" ]] || parent_dir="/"
		if [[ ! -d "$parent_dir" ]]; then
			local anc="$parent_dir"
			while [[ "$anc" != "/" && ! -d "$anc" ]]; do
				if [[ -L "$anc" ]]; then
					local subhops=0 subcur="$anc" sd st
					while [[ -L "$subcur" ]]; do
						subhops=$((subhops + 1))
						[[ "$subhops" -le 40 ]] || return 2
						sd="${subcur%/*}"
						[[ -n "$sd" ]] || sd="/"
						sd="$(cd -P -- "$sd" 2>/dev/null && pwd)" || break
						st="$(readlink -- "$subcur" 2>/dev/null)" || return 1
						if [[ "$st" == /* ]]; then
							subcur="$(norm_abs_path "$st")"
						else
							[[ "$sd" != / ]] || sd=""
							subcur="$(norm_abs_path "$sd/$st")"
						fi
					done
					break
				fi
				anc="${anc%/*}"
				[[ -n "$anc" ]] || anc="/"
			done
			d="$(phys "$parent_dir" 2>/dev/null)" || return 1
		else
			d="$(cd -P -- "$parent_dir" 2>/dev/null && pwd)" || return 1
		fi
		t="$(readlink -- "$cur" 2>/dev/null)" || return 1
		if [[ "$t" == /* ]]; then
			cur="$(norm_abs_path "$t")"
		else
			[[ "$d" != / ]] || d=""
			cur="$(norm_abs_path "$d/$t")"
		fi
	done
	cur="$(phys "$cur" 2>/dev/null)" || return 1
	printf '%s\n' "$cur"
	return 0
}

# relpath <from dir> <to path>: both absolute and free of "." / ".." components.
relpath() {
	local from="${1%/}/" to="${2%/}/" up=""
	while [[ "$to" != "$from"* ]]; do
		from="${from%/*/}/"
		up="../$up"
	done
	to="${to#"$from"}"
	printf '%s\n' "$up${to%/}"
}

# nearest existing ancestor of an absolute path (the path itself if it exists)
existing_ancestor() {
	local p="$1"
	while [[ ! -e "$p" && ! -L "$p" ]]; do
		p="${p%/*}"
		[[ -n "$p" ]] || p=/
	done
	printf '%s\n' "$p"
}

link_count() {
	stat -c %h -- "$1" 2>/dev/null || stat -f %l -- "$1" 2>/dev/null || true
}

# true only for two distinct regular files with identical content (never for the same inode:
# dropping "the duplicate" would then delete the only copy)
same_file() {
	[[ -f "$1" && ! -L "$1" && -f "$2" && ! -L "$2" ]] && [[ ! "$1" -ef "$2" ]] && cmp -s -- "$1" "$2"
}

# Atomically create or replace symlink $2 -> $1 (GNU mv -Tf with macOS BSD fallback).
atomic_symlink() {
	local target="$1" link="$2"
	local parent="${link%/*}"
	local tmp_dir tmp_link
	tmp_dir="$(mktemp -d "$parent/.tmp.memlink.XXXXXX")" || return 1
	_MEMLINK_TMP_DIR="$tmp_dir"
	tmp_link="$tmp_dir/link"
	ln -s -- "$target" "$tmp_link" || return 1
	if mv -Tf -- "$tmp_link" "$link" 2>/dev/null; then
		rmdir -- "$tmp_dir" 2>/dev/null || rm -rf -- "$tmp_dir"
		_MEMLINK_TMP_DIR=""
		return 0
	fi
	if mv -hf -- "$tmp_link" "$link" 2>/dev/null; then
		rmdir -- "$tmp_dir" 2>/dev/null || rm -rf -- "$tmp_dir"
		_MEMLINK_TMP_DIR=""
		return 0
	fi
	rm -rf -- "$tmp_dir"
	_MEMLINK_TMP_DIR=""
	ln -sfn -- "$target" "$link"
}

# --- the store: a real directory ---
if [[ -L "$agent_dir" || -L "$store" ]]; then
	die "$store (or $agent_dir) is a symlink; the store must be a real directory"
fi
if [[ -e "$store" && ! -d "$store" ]]; then
	die "$store exists and is not a directory"
fi
store_phys="$(phys "$store")" || die "an ancestor of $store is not a directory"
if [[ ! -d "$store" ]]; then
	anc="$(existing_ancestor "$store")"
	[[ -d "$anc" && -w "$anc" ]] || die "cannot create $store: $anc is not a writable directory"
fi

# --- normalize and validate the arguments ---
links=()
targets=()
for arg in "$@"; do
	link="$arg"
	while [[ "$link" == */ && "$link" != / ]]; do link="${link%/}"; done
	[[ "$link" == /* ]] || die "$arg is not an absolute path"
	case "$link/" in
	*//* | */./* | */../*) die "$arg contains an empty, '.' or '..' component" ;;
	esac
	[[ "$link" == "$home"/* ]] || die "$arg is not under \$HOME"
	parent="${link%/*}"
	parent_phys="$(phys "$parent")" || die "an ancestor of $arg is not a directory"
	link_phys="$parent_phys/${link##*/}"
	case "$link_phys" in
	"$store_phys" | "$store_phys"/*) die "$arg is the store itself or inside it" ;;
	esac
	case "$store_phys/" in
	"$link_phys"/*) die "$arg is an ancestor of the store" ;;
	esac
	if [[ -e "$link" && -e "$store" && "$link" -ef "$store" && ! -L "$link" ]]; then
		die "$arg is the store itself"
	fi
	links+=("$link")
	targets+=("$(relpath "$parent_phys" "$store_phys")")
done

# --- preflight: classify every link and detect conflicts before changing anything ---
conflicts=()
seen_names=()
seen_srcs=()
i=0
for link in "${links[@]}"; do
	parent="${link%/*}"
	if [[ -L "$link" ]]; then
		if [[ -e "$link" ]]; then
			[[ -e "$store" && "$link" -ef "$store" ]] || die "$link is a symlink to $(readlink -- "$link"), not $store; move it away and re-run"
		else
			rc=0
			resolved_target="$(resolve_dangling_or_loop "$link")" || rc=$?
			if [[ "$rc" -eq 2 ]]; then
				die "$link is a circular symlink (ELOOP); move it away and re-run"
			elif [[ "$rc" -ne 0 || "$resolved_target" != "$store_phys" ]]; then
				die "$link is a symlink to $(readlink -- "$link"), not $store; move it away and re-run"
			fi
		fi
		if [[ "$(readlink -- "$link")" != "${targets[$i]}" ]]; then
			[[ -w "$parent" ]] || die "cannot rewrite $link: $parent is not writable"
		fi
	elif [[ -d "$link" ]]; then
		[[ -w "$parent" && -w "$link" ]] || die "cannot replace $link: it or $parent is not writable"
		while IFS= read -r -d '' src; do
			rel="${src#"$link"/}"
			dst="$store/$rel"
			if [[ -d "$src" && ! -L "$src" ]]; then
				[[ -w "$src" ]] || die "cannot replace $link: $src is not writable"
				if [[ -e "$dst" || -L "$dst" ]]; then
					if [[ ! -d "$dst" || -L "$dst" ]]; then
						conflicts+=("$src <-> $dst")
					fi
					continue
				fi
				j=0
				dup=""
				for seen in ${seen_names[@]+"${seen_names[@]}"}; do
					if [[ "$seen" == "$rel" ]]; then
						dup="${seen_srcs[$j]}"
						break
					fi
					j=$((j + 1))
				done
				if [[ -n "$dup" ]]; then
					if [[ ! -d "$dup" || -L "$dup" ]]; then
						conflicts+=("$src <-> $dup")
					fi
				else
					seen_names+=("$rel")
					seen_srcs+=("$src")
				fi
				continue
			fi
			if [[ -f "$src" && ! -L "$src" ]]; then
				nlink="$(link_count "$src")"
				if [[ ! "$nlink" =~ ^[0-9]+$ || "$nlink" -ne 1 ]]; then
					die "refusing hardlinked regular file ($nlink links): $src"
				fi
			fi
			if [[ -e "$dst" || -L "$dst" ]]; then
				same_file "$src" "$dst" || conflicts+=("$src <-> $dst")
				continue
			fi
			j=0
			dup=""
			for seen in ${seen_names[@]+"${seen_names[@]}"}; do
				if [[ "$seen" == "$rel" ]]; then
					dup="${seen_srcs[$j]}"
					break
				fi
				j=$((j + 1))
			done
			if [[ -n "$dup" ]]; then
				# two harness dirs carry the same relative path: the second move would land on the first
				same_file "$src" "$dup" || conflicts+=("$src <-> $dup")
			else
				seen_names+=("$rel")
				seen_srcs+=("$src")
			fi
		done < <(find "$link" -mindepth 1 -print0)
	elif [[ -e "$link" ]]; then
		die "$link exists and is neither a directory nor a symlink; move it away and re-run"
	else
		anc="$(existing_ancestor "$parent")"
		[[ -d "$anc" && -w "$anc" ]] || die "cannot create $link: $anc is not a writable directory"
	fi
	i=$((i + 1))
done
if [[ ${#conflicts[@]} -gt 0 ]]; then
	printf 'agent-memory-link: conflicting entries (same name, different content); nothing was changed:\n' >&2
	printf '  %s\n' "${conflicts[@]}" >&2
	die "merge these by hand into $store, remove them from the harness dir, and re-run"
fi

# ~/.agent gets 700 only when this run creates it; an existing ~/.agent keeps its mode.
if [[ ! -d "$agent_dir" ]]; then
	mkdir -p -- "$agent_dir"
	chmod 700 "$agent_dir"
fi
mkdir -p -- "$store"
chmod 700 "$store"

# --- apply ---
i=0
for link in "${links[@]}"; do
	target="${targets[$i]}"
	i=$((i + 1))
	if [[ -L "$link" ]]; then
		if [[ "$(readlink -- "$link")" == "$target" ]]; then
			[[ "$link" -ef "$store" ]] || die "$link -> $target does not resolve to $store"
			continue
		fi
	elif [[ -d "$link" ]]; then
		while IFS= read -r -d '' src; do
			rel="${src#"$link"/}"
			dst="$store/$rel"
			if [[ -d "$src" && ! -L "$src" ]]; then
				[[ -d "$dst" ]] || mkdir -p -- "$dst"
				continue
			fi
			if [[ -f "$src" && ! -L "$src" ]]; then
				nlink="$(link_count "$src")"
				[[ "$nlink" =~ ^[0-9]+$ && "$nlink" -eq 1 ]] || die "refusing hardlinked regular file ($nlink links): $src"
			fi
			if [[ -e "$dst" || -L "$dst" ]]; then
				# preflight proved this is an identical regular file; re-check before dropping it
				same_file "$src" "$dst" || die "$src changed during the run and now conflicts with $dst"
				rm -f -- "$src"
			else
				mkdir -p -- "${dst%/*}"
				mv -n -- "$src" "$dst"
				[[ ! -e "$src" && ! -L "$src" ]] || die "failed to move $src into $store"
			fi
		done < <(find "$link" -mindepth 1 -print0)
		while IFS= read -r -d '' subdir; do
			rmdir -- "$subdir" || die "$subdir is not empty after moving its entries; nothing more was changed"
		done < <(find "$link" -mindepth 1 -depth -type d -print0)
		rmdir -- "$link" || die "$link is not empty after moving its entries; nothing more was changed"
		printf 'agent-memory-link: moved %s into %s\n' "$link" "$store"
	else
		mkdir -p -- "${link%/*}"
	fi
	atomic_symlink "$target" "$link" || die "failed to create symlink $link -> $target"
	[[ "$link" -ef "$store" ]] || die "$link -> $target does not resolve to $store"
	printf 'agent-memory-link: %s -> %s\n' "$link" "$target"
done
