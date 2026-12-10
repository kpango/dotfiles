#!/usr/bin/env bash
# swarm-write-scope-gate.sh (hook) と budget-guard.sh --write-scope-grant の両方が source する
# 単一ソース。PROTECTED判定とキー導出を2箇所に重複させない(重複実装は食い違いによる
# 「保護されるはずが保護されない」バグを生むため)。
#
# 判定は2種類のパターンを組み合わせる:
#  (a) サフィックスパターン: ~/.claude/{hooks,CLAUDE.md,settings*.json} は dotfiles/claude/ 配下への
#      symlink であり、realpath解決後の絶対パスは常に ".../claude/..." という構造になる(保護される
#      理由はsymlink解決、サフィックス構造の一致それ自体ではない)。dotfiles自体をworktree化した場合も
#      同じ内部構造が再現されるため、サフィックス一致で自動的に保護される。**移植性の限界**: ~/.claude
#      が実ディレクトリ(symlinkでない)の環境では本パターンは一致せず、hookは全パスでno-opになる。
#      `SWARM.md`・`SWARM_REFERENCES.md`・`rules/*`・`skills/*`・`agents/*` は
#      dotfiles/agent/ へ集約され、claude/pi/agy/hermes 各 install ターゲットがそこから直接symlinkする設計
#      (pi-agent-config-consolidation・pi-agent-config-consolidation-phase2・4-harness migration 参照)。
#      realpath解決後は ".../agent/..." という構造になるため `*/agent/...` パターンを個別に列挙する
#      (claude/ 配下に残るファイルと同格の保護対象であるため)。このファイル自身(`write-scope-lib.sh`)
#      も `agent/skills/swarm-implement/scripts/` 配下にある ―― Tier B 判定対象そのものが該当する、
#      という点で最も自己言及的な保護対象。2026-09-03(agent-hooks-and-pi-agents-unificationミッション)
#      以前は pi/agents/ が `agent/scripts/gen-pi-agents.sh` の生成する実ディレクトリのまま残り
#      claude/agy と非対称だったが、当時の旧ホストの agents ディレクトリ(現 `~/.pi/agent/agents`)を
#      `agent/agents` へ直接symlinkする方式へ
#      統一したため、この非対称性は解消済み――realpath解決後は他ツールと同じ `*/agent/agents/*`
#      パターンでそのまま保護される(個別パターンの追加は不要)。
#  (b) 固定絶対パス: dotfiles/vald の project-level `.claude/settings.json`・`.claude/settings.local.json`
#      (いずれもNOT symlink、SWARM.md §6のclosed-loop hookをそのリポジトリで有効化する配線ファイル)
#      は(a)のパターンに一致しないため個別に列挙する(worktree変種も含む)。
# harness-lint.sh の PROTECTED 正規表現(事前lint・任意テキストへの部分文字列照合)とは実装を
# 共有できない(判定対象が解決済みファイルパスか任意テキストかで異なる)。**保護範囲は同一集合では
# ない**(write-scope側は settings.json/settings.local.json/CLAUDE.md/skills配下scripts全体を含む
# 点で上回るが、harness-lint側の裸文字列"SKILL.md"照合は任意テキスト中の任意SKILL.mdパスに反応する
# 点で上回る — 真部分集合関係ではなく、独立した2本の防御線である。一方の変更がもう一方に自動追随
# する保証は無いため、保護漏れの懸念があれば両方を個別に確認すること。
#
# **設計上の限界**: 本grant機構はgrantファイル名に埋め込まれたキーをそのまま信用して消費する —
# クライアント制御可能な識別子を認証済みセッションと照合しない点は、なりすまし耐性が無い設計である。
# 単一ユーザー・単一セッション内の速度制限(偶発的編集の防止)目的であり認証境界を跨がないため実害は
# 無いが、マルチユーザー・マルチセッション環境へ拡張する場合はこの前提を再設計する必要がある。
if [ "${_WRITE_SCOPE_LIB_LOADED:-0}" = "1" ]; then
  return 0 2>/dev/null || exit 0
fi
_WRITE_SCOPE_LIB_LOADED=1

_WRITE_SCOPE_CACHED_HOME_RAW=""
_WRITE_SCOPE_CACHED_HOME_REAL=""

_write_scope_match_suffix() {
  local p="$1"
  # Ordered in exact lockstep with agent/write-scope-rules.json (test-write-scope-parity.sh L189).
  # shellcheck disable=SC2221,SC2222
  case "$p" in
    */claude/hooks/*) return 0 ;;
    */agent/harnesses/claude/hooks/*) return 0 ;;
    # agent-hooks-and-pi-agents-unificationミッション(2026-09-03)で、claude/hooks/*.shの一部
    # (security-gate.sh等decide.py委譲shim計7件)がagent/hooks/claude/*.shへ実体移動した。
    # パスのセグメント順が逆(claude/hooks/ではなくhooks/claude/)のため上記パターンには一致せず、
    # 追加しないと保護対象から漏れる(move前は`*/claude/hooks/*`で保護されていた)。
    */agent/hooks/claude/*) return 0 ;;
    # 同ミッションでagy/hooks/*.sh(4件)・当時の旧ホスト拡張ディレクトリの*.ts(4件、lib/shared.ts含む)も同様に
    # agent/hooks/agy/ と旧ホスト用 hooks ディレクトリ(現 agent/hooks/pi/)へ実体移動した。移動元のagy/hooks/・旧ホスト拡張ディレクトリ自体はこの表に
    # 元々含まれておらずTier B対象外だったが(claude/hooks/のみが対象)、decide.py委譲shim本体という
    # 性質はclaudeと同じであり、Phase 4.5敵対的レビュー(security-adversarial-reviewer)の指摘により
    # claude分と対称に保護対象へ追加する。
    */agent/hooks/agy/*) return 0 ;;
    */agent/hooks/pi/*) return 0 ;;
    */agent/harnesses/agy/hooks/*) return 0 ;;
    */agent/harnesses/pi/extensions/*) return 0 ;;
    */agent/harnesses/*/model-routing.json) return 0 ;;
    */agent/models/catalog.json) return 0 ;;
    */agent/models/schema.json) return 0 ;;
    # 4-harness migration (pi/claude/agy/hermes): protect harness configs, rules, security/hook
    # scripts, and top-level/per-harness CLAUDE.md & AGENTS.md in lockstep with write-scope-rules.json.
    */agent/harnesses/pi/settings.json) return 0 ;;
    */agent/harnesses/pi/models.json) return 0 ;;
    */agent/harnesses/pi/mcp.json) return 0 ;;
    */agent/harnesses/pi/lsp.json) return 0 ;;
    */agent/harnesses/pi/dap.json) return 0 ;;
    */agent/harnesses/pi/keybindings.json) return 0 ;;
    */agent/harnesses/pi/sol-pi.json) return 0 ;;
    */agent/harnesses/hermes/config.yaml) return 0 ;;
    */agent/rules/*) return 0 ;;
    */agent/skills/*/SKILL.md) return 0 ;;
    */agent/skills/*/scripts/*) return 0 ;;
    */agent/skills/*/*.md) return 0 ;;
    */agent/SWARM.md) return 0 ;;
    */agent/SWARM_REFERENCES.md) return 0 ;;
    */CLAUDE.md) return 0 ;;
    */AGENTS.md) return 0 ;;
    */claude/CLAUDE.md) return 0 ;;
    */agent/harnesses/claude/CLAUDE.md) return 0 ;;
    */claude/settings.json) return 0 ;;
    */agent/harnesses/claude/settings.json) return 0 ;;
    */claude/settings.local.json) return 0 ;;
    */agent/harnesses/claude/settings.local.json) return 0 ;;
    */agent/agents/*) return 0 ;;
    */agent/security-rules.json) return 0 ;;
    */agent/vald-law-rules.json) return 0 ;;
    */agent/write-scope-rules.json) return 0 ;;
    */agent/sync-manifest.json) return 0 ;;
    */agent/scripts/hooks/*) return 0 ;;
    */agent/scripts/hooks/*.py) return 0 ;;
    */agent/scripts/sandbox/*) return 0 ;;
    # agent-decide.service の ExecStart / UnsetEnvironment は decide デーモンの実行形(python3 -I -B)を
    # 決める信頼根。unit 本体と drop-in(*.service.d/)を同 uid プロセスが書換えて Environment=PYTHONPATH 等を
    # 足せるとデーモン身元検査(decide.py _identity_ok)の前提が崩れるため保護する。
    # drop-in は ~/.config/systemd/user 側の実ディレクトリ(symlink 解決後もリポジトリ外)なので末尾構造で照合する。
    */systemd/user/agent-decide.service) return 0 ;;
    */systemd/user/agent-decide.service.d/*) return 0 ;;
    */agent/AGENTS-*-supplement.md) return 0 ;;
    */agent/project/*) return 0 ;;
    */GEMINI.md) return 0 ;;
    */agent/scripts/gen-*.sh) return 0 ;;
    */agent/scripts/gen-*.py) return 0 ;;
    *) return 1 ;;
  esac
}

_write_scope_match_fixed_home() {
  local p="$1" h="$2"
  [ -n "$h" ] || return 1
  case "$p" in
    "$h/go/src/github.com/kpango/dotfiles/.claude/settings.json") return 0 ;;
    "$h"/go/src/github.com/kpango/dotfiles/.claude/worktrees/*/.claude/settings.json) return 0 ;;
    "$h/go/src/github.com/kpango/dotfiles/.claude/settings.local.json") return 0 ;;
    "$h"/go/src/github.com/kpango/dotfiles/.claude/worktrees/*/.claude/settings.local.json) return 0 ;;
    "$h/go/src/github.com/vdaas/vald/.claude/settings.json") return 0 ;;
    "$h"/go/src/github.com/vdaas/vald/.claude/worktrees/*/.claude/settings.json) return 0 ;;
    "$h/go/src/github.com/vdaas/vald/.claude/settings.local.json") return 0 ;;
    "$h"/go/src/github.com/vdaas/vald/.claude/worktrees/*/.claude/settings.local.json) return 0 ;;
    *) return 1 ;;
  esac
}

write_scope_is_protected() { # <realpath> -> return 0 if protected
  local p="${1:-}"
  [ -n "$p" ] || return 1

  local had_nocasematch=0 had_extglob=0 rc=1
  if shopt -q nocasematch; then
    had_nocasematch=1
    shopt -u nocasematch
  fi
  if shopt -q extglob; then
    had_extglob=1
    shopt -u extglob
  fi

  if _write_scope_match_suffix "$p"; then
    rc=0
  elif [ -n "${HOME:-}" ]; then
    local norm_home="$HOME"
    while [ "$norm_home" != "/" ] && [ "${norm_home%/}" != "$norm_home" ]; do
      norm_home="${norm_home%/}"
    done
    if [ "$norm_home" = "/" ]; then
      norm_home=""
    fi
    if _write_scope_match_fixed_home "$p" "$norm_home"; then
      rc=0
    elif [ -n "$norm_home" ]; then
      local real_home=""
      if [ "$_WRITE_SCOPE_CACHED_HOME_RAW" = "$HOME" ]; then
        real_home="$_WRITE_SCOPE_CACHED_HOME_REAL"
      else
        if command -v realpath >/dev/null 2>&1; then
          real_home=$(realpath -m -- "$norm_home" 2>/dev/null || printf '%s' "$norm_home")
          while [ "$real_home" != "/" ] && [ "${real_home%/}" != "$real_home" ]; do
            real_home="${real_home%/}"
          done
          if [ "$real_home" = "/" ]; then
            real_home=""
          fi
        else
          real_home="$norm_home"
        fi
        _WRITE_SCOPE_CACHED_HOME_RAW="$HOME"
        _WRITE_SCOPE_CACHED_HOME_REAL="$real_home"
      fi
      if [ -n "$real_home" ] && [ "$real_home" != "$norm_home" ] && _write_scope_match_fixed_home "$p" "$real_home"; then
        rc=0
      fi
    fi
  fi

  if (( had_nocasematch )); then shopt -s nocasematch; fi
  if (( had_extglob )); then shopt -s extglob; fi
  return "$rc"
}

write_scope_key_v2() { # <realpath> -> collision-free bounded key (sha256-<64hex>, cksum fallback)
  local p="${1:-}"
  local digest=""
  if command -v sha256sum >/dev/null 2>&1; then
    digest=$(printf '%s' "$p" | sha256sum 2>/dev/null) || digest=""
    digest="${digest%% *}"
    if [ -n "$digest" ]; then
      printf 'sha256-%s' "$digest"
      return 0
    fi
  fi
  if command -v shasum >/dev/null 2>&1; then
    digest=$(printf '%s' "$p" | shasum -a 256 2>/dev/null) || digest=""
    digest="${digest%% *}"
    if [ -n "$digest" ]; then
      printf 'sha256-%s' "$digest"
      return 0
    fi
  fi
  local cksum_out="" crc="" rest="" sz=""
  if command -v cksum >/dev/null 2>&1; then
    cksum_out=$(printf '%s' "$p" | cksum 2>/dev/null) || cksum_out=""
    if [ -n "$cksum_out" ]; then
      crc="${cksum_out%% *}"
      rest="${cksum_out#* }"
      sz="${rest%% *}"
      printf 'cksum-%s-%s' "$crc" "$sz"
      return 0
    fi
  fi
  return 1
}

write_scope_key() { # <realpath> -> sanitized stable key (legacy <=200B & no CR/LF; hashed otherwise)
  local p="${1:-}"
  local LC_ALL=C
  if [ "${#p}" -gt 200 ] || [[ "$p" == *$'\n'* ]] || [[ "$p" == *$'\r'* ]]; then
    write_scope_key_v2 "$p"
    return $?
  fi
  p="${p#/}"
  printf '%s' "${p//\//_}"
}
