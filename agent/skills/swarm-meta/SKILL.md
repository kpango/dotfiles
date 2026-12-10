---
name: swarm-meta
description: メタハーネス選択(2段・/swarm-meta限定)。profile選択でswarm-loop/graph委譲。自己改変禁止。
allowed-tools: [Read, Write, Edit, Bash, Grep, Glob, Agent, Skill]
user-invocable: true
disable-model-invocation: true
---

# swarm-meta — メタハーネス選択・検証・委譲・実績記録

開始前に `~/.claude/skills/_swarm-common/load.sh core --once` で共通要約を読む（SWARM.md 全文は読まない。必要節のみ CORE.md の行範囲で `offset`/`limit` Read。圧縮後は `--force`）。

## 1. 位置づけ

`swarm-loop`（0 段: ミッション実行状態機械）・`swarm-graph`（1 段: 並行 DAG ハーネス）に対する **2 段目 = メタ層**。探索は有界・可逆かつ決定論的二重検証（着手前 `harness-lint.sh` ＋実行時 dispatch 先 PostToolUse/Stop hook が最終権威）で制約し、backbone 更新による劣化追跡のため registry に `model-version` を残す（設計根拠: `SWARM_REFERENCES.md`）。

```
PROFILE ─▶ SELECT(+lint) ─▶ DISPATCH ─▶ (ハーネス実行) ─▶ RECORD ─▶ EVOLVE-FEED（非ブロッキング）
```

### Tier A / Tier B と強制境界

- **Tier A（承認不要・可逆）**: 既存ハーネス（`swarm-loop` / `swarm-graph`）選択、`harness-registry.tsv` 記録、`/tmp/` への `harness-plan.json` 出力。通常動作はすべてここ。
- **Tier B（人間承認必須）**: SKILL.md / hooks / 検証テンプレートの変更。本 skill は一切触れず、EVOLVE-FEED の draft 起案で停止する。
- **強制の実態**: `harness-lint.sh` は着手前の best-effort スクリーニング（絶対フロア `LINT_SCHEMA`/`BUDGET_BOUNDS`/`ROUTING`/`VERIFIER_FLOOR`/`WRITE_SCOPE` を検査; 既知の残制約は `re_toolcall` の複数行呼び出し検出限界のみ）。保守側上書き・レンズ削減禁止は規範であり、実行時書き込み阻止の最終権威は dispatch 先の hook が担う。
- `allowed-tools` の `Skill` は **dispatch 用ではない**（dispatch は Read＋インライン追従）。配下ハーネスが呼ぶ `dmi: false` skill（`swarm-explore` / `swarm-implement` / `swarm-secretary` 等）専用。

## 2. M0 PROFILE

```bash
~/.claude/skills/swarm-meta/scripts/harness-select.sh --profile-only "<goal>"
```

決定論的な語彙・正規表現のみで `profile.{signals,est_tasks,langs}` を抽出し会話内に記録する（LLM 不使用、常に exit 0）。
**Startup Clarity Pre-Check**: Interactive 実行時、`<goal>` に Type-1 キーワード（auth/schema/security/hook/flock/public API 等）や曖昧語があり初期 Clarity `< 85` なら、DISPATCH 前に `grill_interview(action="analyze", goal=...)`（または `Skill(grill-interview)` Stage 0）で事前接地する。

## 3. M1 SELECT

```bash
~/.claude/skills/swarm-meta/scripts/harness-select.sh "<goal>"
```

決定論的に `recommendation.{harness,scale,lenses,budget,rationale}` と `registry_matches` を算出する:

- **(A) 加算レンズ**: `risk > 0` で `code-reviewer`、secret/認証語で `security-audit` を追加。さらに goal の領域語彙に一致する専門レンズを最大 14 種から加算する（`go-expert` / `rust-expert` / `cpp-expert` / `python-expert` / `k8s-expert` / `nix-expert` / `github-actions-expert` / `proto-expert` / `ann-perf-engineer` / `perf-analyzer` / `vald-reviewer` / `arch-ops` / `debugger` / `swarm-architect`）。
- **(B) ハーネス決定**: `sequential > parallel` または `est_tasks <= 2` → `swarm-loop`、`parallel > sequential` かつ（`est_tasks` 未検出または `>= 3`）→ `swarm-graph`、それ以外は保守デフォルト `swarm-loop`。
- **(C) registry 降格**: `swarm-graph` 時のみ、同一 `primary` の過去 `swarm-graph` 行の過半数が `blocked > done` なら `swarm-loop` へ降格（不正行は行単位 skip で fail-safe）。
- **(D) 存在ガード**: 対象 `SKILL.md` 不在時は `swarm-loop` へ降格（rationale に記録）。

LLM による上書きは**保守側のみ許可**（`swarm-graph → swarm-loop` 降格・レンズ追加・予算削減; 逆方向は禁止、上書き理由は `rationale` に追記）。確定プランを Write し、lint を通す:

```bash
# 出力先: /tmp/${CLAUDE_CODE_SESSION_ID:-manual}/swarm/harness-plan-<slug>.json
~/.claude/skills/swarm-meta/scripts/harness-lint.sh /tmp/${CLAUDE_CODE_SESSION_ID:-manual}/swarm/harness-plan-<slug>.json
```

**lint 非 0 の plan では dispatch しない**（優先順 `1 LINT_SCHEMA → 4 BUDGET_BOUNDS(1..5/1..20) → 5 ROUTING → 2 VERIFIER_FLOOR → 3 WRITE_SCOPE` に従い修正し再検証）。

## 4. M2 DISPATCH

1. 選択ハーネスの `~/.claude/skills/<harness>/SKILL.md` 実在を直前再確認し、不在時は `swarm-loop` へ保守降格（`harness-unavailable:<name>` を rationale 記録）。
2. **`Skill()` は呼ばない。** 対象 `SKILL.md` を Read し状態機械（`swarm-loop` Phase -1 以降 / `swarm-graph` Phase G-1 以降）にインライン追従する（`dmi: true` のため人間の `/swarm-meta` 招集が起動承認となる）。
3. Phase 0/G0 の worktree 割当・`mission-init.sh` 後、ミッション worktree 内の `@fix_plan.md` に `## Harness Plan` 要約とヘッダ `- meta-managed: true` を追記する（Quick 分岐時は `@fix_plan.md` 未生成のため会話報告のみ）。
4. GATE・ESCALATE・人間承認は起動先ハーネスに委ね、追加ゲートを作らない。
5. **実行中のハーネス切替禁止**。唯一の例外: `swarm-graph` が GRAPH-FIT UNFIT または replan 上限到達時に 1 回のみ `swarm-loop` へ保守降格する。

## 5. M3 RECORD

ミッション終了（GATE 完了 / ESCALATE）後に実績を記録する:

```bash
~/.claude/skills/swarm-meta/scripts/harness-record.sh <mission-slug> <harness> <profile-primary> <model-version> "<outcome>"
```

- `model-version`: 実使用モデル ID。`outcome`: 多次元実測値 `done=N blocked=N attempts=N replans=N`（Quick 時は `quick=1`）。単一スコア化・自由記述・捏造は禁止。
- `harness-record.sh` は flock 下で冪等置換し、直近 `swarm-graph` 100 件・その他 50 件を有界保持する（`HARNESS_REGISTRY_KEEP_GRAPH` / `_KEEP_OTHER` で上書き可）。

## 6. M4 EVOLVE-FEED（非ブロッキング）

```bash
~/.claude/skills/swarm-meta/scripts/harness-status.sh [profile-primary]
```

exit 0 固定の集計ツールで判定し、`REPEAT`（同一 `profile-primary` で `blocked > done` が 2 回以上反復）時のみ `swarm-evolve` の Step 2 スキーマで `~/.claude/session-data/swarm/evolve-proposals/<日付>-swarm-meta-draft.md` を Write する。Checker 起動や適用は一切行わず、反復 0 件ならスキップする。

## 7. 禁止事項

- **実行中の自己改変**（4. の GRAPH-FIT UNFIT / replan 上限時の 1 回降格のみ例外）
- `harness-lint.sh` の `PROTECTED` 対象への書き込み: `claude/hooks/`・`agent/hooks/claude/`・`agent/hooks/agy/`・`agent/hooks/pi/`・`agent/harnesses/pi/extensions/`・`SKILL.md`・`SWARM.md`・`SWARM_REFERENCES.md`・`budget-guard`・`verify.sh`・`swarm-fable-gate`・`swarm-stop-verify`・`swarm-post-edit-lint`
- **検証レンズの削減**（追加のみ可）、単一 proxy スコア最適化、コンテキストファイル（`AGENTS.md`/`CLAUDE.md` 等）自動生成
- registry 実績の捏造、`swarm-evolve` Step 3（Checker）以降の代行

## Handoff Contract

形式・規則・stats 記録: `~/.claude/skills/_swarm-common/load.sh handoff`（HANDOFF.md、正典）。`from: swarm-meta`。
完了条件（`status: done` の定義）: profile 選択・委譲・registry 記録（M3）が完了した。

## 8. Memory Protocol

共通手順: `~/.claude/skills/_swarm-common/load.sh memory`（MEMORY_PROTOCOL.md）。対象: `~/.claude/skill-memory/swarm-meta/MEMORY.md`。
固有観点: ハーネス推薦と実結果の乖離、registry 降格閾値の不適合、存在ガード誤発火。追記は M3 RECORD 直後。
