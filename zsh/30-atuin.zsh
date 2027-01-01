if (($+commands[atuin])); then
	# Persistent override: atuin init zsh emits ATUIN_TMUX_POPUP=false, which forces
	# the broken non-popup code path (3>&1 1>&2 2>&3 fd-swap discards the result in
	# atuin 18.x). The popup path works correctly: TUI renders on stdout (the popup
	# PTY), result goes to stderr which is redirected to a temp file for capture.
	export ATUIN_TMUX_POPUP=true

	# Both jobs below are for interactive shells only (a `zsh -c` from a script or tool
	# runner never opens the popup and need not check the daemon) and share one
	# background subshell, i.e. one fork of this shell.
	if [[ -z "$ZSH_EXECUTION_STRING" ]]; then
		local _needs_tmux_env=0
		[[ -n "${TMUX:-}" && -z "$_TMUX_ATUIN_ENV_SET" ]] && _needs_tmux_env=1

		local _needs_daemon_restart=0
		if [[ ! -f /.dockerenv ]] && (($+commands[systemctl])); then
			local _m="${ZCACHE_DIR:-$HOME/.zcache}/atuin-daemon.ver"
			local _sock="${XDG_RUNTIME_DIR:-/run/user/$UID}/atuin.sock"
			[[ -S "$_sock" ]] || _sock="${XDG_DATA_HOME:-$HOME/.data}/atuin/atuin.sock"
			[[ -S "$_sock" ]] || _sock="$HOME/.local/share/atuin/atuin.sock"

			local _is_live=0
			if [[ -S "$_sock" ]]; then
				if zmodload -F zsh/net/socket b:zsocket 2>/dev/null; then
					if zsocket "$_sock" 2>/dev/null; then
						exec {REPLY}<&-
						_is_live=1
					fi
				else
					_is_live=1
				fi
			fi
			if (( ! _is_live )) || [[ "$commands[atuin]" -nt "$_m" ]]; then
				_needs_daemon_restart=1
			fi
		fi

		if (( _needs_tmux_env || _needs_daemon_restart )); then
			(( _needs_tmux_env )) && export _TMUX_ATUIN_ENV_SET=1
			(
				if (( _needs_tmux_env )); then
					tmux set-environment -g XDG_DATA_HOME "${XDG_DATA_HOME:-$HOME/.data}" \; \
						set-environment -g XDG_CONFIG_HOME "${XDG_CONFIG_HOME:-$HOME/.config}" \; \
						set-environment -g _TMUX_ATUIN_ENV_SET 1
				fi
				if (( _needs_daemon_restart )); then
					local _m="${ZCACHE_DIR:-$HOME/.zcache}/atuin-daemon.ver"
					systemctl --user restart atuin.service 2>/dev/null
					touch "$_m"
				fi
			) &|
		fi
	fi

	# Async _atuin_preexec: the atuin-generated version runs `atuin history start`
	# synchronously via command substitution, blocking every command on atuin's own
	# process-startup cost (~140-150ms here, independent of the daemon — a 12MB
	# static binary, not an IPC cost; see AGENTS.md 2026-08-05 zsh-startup-perf).
	# Fire the call in the background, collect the id via zle -F or drain it in
	# precmd (up to 5s) before the original atuin precmd runs, ensuring
	# ATUIN_HISTORY_ID reaches `atuin history end`. A stale fd from an interrupted
	# previous command is closed before starting a new one.
	typeset -gi _atuin_history_start_fd=-1
	# Preserve atuin's generated precmd so history end still runs (fire-and-forget)
	# after we drain the async start fd below. alive at load: atuin.zsh is sourced by
	# sheldon before combined.zsh loads this file.
	if (($+functions[_atuin_precmd])) && (( ! $+functions[_atuin_precmd_orig] )); then
		functions[_atuin_precmd_orig]=$functions[_atuin_precmd]
	fi
	_atuin_history_start_callback() {
		local fd=$1 id=""
		IFS= read -r -u $fd id 2>/dev/null
		zle -F $fd 2>/dev/null
		exec {fd}<&-
		(( _atuin_history_start_fd == fd )) && _atuin_history_start_fd=-1
		if [[ -n $id ]]; then
			ATUIN_HISTORY_ID=$id
			(( $+functions[__atuin_mark_output_start] )) && __atuin_mark_output_start
		fi
	}
	_atuin_preexec() {
		__atuin_preexec_time=${EPOCHREALTIME-}
		if (( _atuin_history_start_fd >= 0 )); then
			zle -F $_atuin_history_start_fd 2>/dev/null
			exec {_atuin_history_start_fd}<&-
		fi
		ATUIN_HISTORY_ID=""
		exec {_atuin_history_start_fd}< <(ATUIN_SHELL=zsh atuin history start --hook -- "$1" 2>/dev/null)
		zle -F $_atuin_history_start_fd _atuin_history_start_callback 2>/dev/null
	}
	# Drain the pending async start before atuin's original precmd runs. Doing it
	# at precmd (command already finished) keeps command start non-blocking while
	# ensuring ATUIN_HISTORY_ID is populated for `atuin history end`.
	_atuin_precmd() {
		local _atuin_exit=$?
		if (( _atuin_history_start_fd >= 0 )); then
			local fd=$_atuin_history_start_fd id=""
			_atuin_history_start_fd=-1
			IFS= read -r -t 5 -u $fd id 2>/dev/null
			zle -F $fd 2>/dev/null
			exec {fd}<&-
			if [[ -n $id ]]; then
				ATUIN_HISTORY_ID=$id
				(( $+functions[__atuin_mark_output_start] )) && __atuin_mark_output_start
			fi
		fi
		if (($+functions[_atuin_precmd_orig])); then
			# Restore the completed command's status for the original hook's
			# `local EXIT="$?"`; `true` avoids a fork on the common success path.
			if (( _atuin_exit == 0 )); then
				true
			else
				(exit $_atuin_exit)
			fi
			_atuin_precmd_orig "$@"
		fi
	}
	# Keep timing/exit handling in the original precmd; it backgrounds `history end`.
fi
