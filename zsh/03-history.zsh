HISTFILE=${HISTFILE:-$HOME/.zsh_history}
HISTSIZE=1000000
SAVEHIST=1000000
# The setopt line that used to live here now lives in zshrc's synchronous TTY-only
# block: this file is sourced deferred (via combined.zsh) under zsh-defer, whose
# _zsh-defer-resume runs every deferred task inside `emulate -L zsh`, silently
# discarding any setopt/unsetopt made here once that scope unwinds.

fzf-z-search() {
	local res
	res=$(fc -rl 1 2>/dev/null | fzf --no-sort +m -n '2..' --tiebreak=index --query="${BUFFER}" </dev/tty)
	if [[ -n "$res" ]]; then
		# fc -l prefixes entries with a number and escapes newlines; fetch the
		# selected event from $history to restore the original multi-line command.
		if [[ "$res" =~ '^[[:space:]]*([0-9]+)[*]?[[:space:]]+(.*)$' ]]; then
			local _hist_num="${match[1]}"
			if [[ -n "${history[$_hist_num]-}" ]]; then
				BUFFER="${history[$_hist_num]}"
			else
				BUFFER="${match[2]}"
			fi
		else
			BUFFER="$res"
		fi
		CURSOR=$#BUFFER
		zle redisplay
	fi
}
# No line editor under `zsh -c`; `zle -N` there would only load zsh/zle for nothing.
if [[ -z "$ZSH_EXECUTION_STRING" ]]; then
	zle -N fzf-z-search
	bindkey '^s' fzf-z-search
fi
