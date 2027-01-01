---
name: swarm
description: SWARM 入口。--auto/--loop/--graph/--architect/--evolve/--gate/--memory 振分
allowed-tools: [Read, Write, Edit, Bash, Grep, Glob, Agent, Skill]
user-invocable: true
disable-model-invocation: true
---

# swarm — SWARM 統合入口

開始前に `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh core --once`（解決順は `SWARM.md §9.5`）を実行し、
`CORE.md` / `SWARM.md §0` の Tier A/B・予算・GATE 規約に従う。本 skill は**入口と振り分けだけ**を持ち、
フェーズ手順・判定表・予算上限は委譲先 SKILL を唯一の正典とする。

## 1. モード（先頭の 1 トークンだけを解釈する）

| 指定            | 委譲先（`${SWARM_BASE_DIR}/skills/` 配下を Read して追従） | 開始点                                                                 |
| --------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------- |
| なし / `--auto` | `swarm-meta/SKILL.md`                                      | M0 PROFILE 抽出（M2 で loop/graph を選択）                             |
| `--loop`        | `swarm-loop/SKILL.md`                                      | Phase -1 SCALE 判定                                                    |
| `--graph`       | `swarm-graph/SKILL.md`                                     | Phase G-1（相0 Quick 判定→相1 分解→相2 FIT）。UNFIT は `--loop` へ降格 |
| `--architect`   | `swarm-architect/SKILL.md`                                 | スポット条件判定。フル設計モードは人間招集限定                         |
| `--evolve`      | `swarm-evolve/SKILL.md`                                    | 差分検出→提案→人間承認                                                 |
| `--gate`        | `swarm-release-gate/SKILL.md`                              | `verify.sh` 全パス確認＋人間最終承認                                   |
| `--memory`      | `swarm-memory-sync/SKILL.md`                               | GATE/PLAN 時の知識同期                                                 |
| `--relay`       | `swarm-relay/SKILL.md`                                     | Phase 0/G0 の並行ミッション調整                                        |

- モード不明・曖昧・引数なしの goal は `--auto` として扱う。
- `--mode` に該当しない残り**全部**を goal として委譲先へ渡す（goal を切り詰めない）。
- 委譲先の Phase を飛ばさない・GATE を省略しない。難局は ESCALATE（人間）で止める。
- `swarm-explore` / `swarm-secretary` / `swarm-implement` は入口ではない（ハーネス内部からのみ呼ぶ）。

## 1.5. 事前明瞭度確認と `CONTEXT.md` 引き継ぎ

- **`CONTEXT.md` あり**: 既存の `CONTEXT.md` から `hash`・Type-1 決定（`D1..Dn`）・`Non-Goals` を委譲先 SKILL へ引き継ぐ（分岐前に原本を再読する）。
- **`CONTEXT.md` なし（対話モード）**: goal に Type-1 不可逆変更（スキーマ・公開 API・権限/フック・並列排他）の兆候があるか Clarity `< 85` の場合、`--auto`/`--loop`/`--graph` の自律実行前に `/grill`・`grill_interview(action="analyze")` または `Skill(grill-interview)` で前提を確定する。
- **非対話・定型 Task**: `CONTEXT.md` 不在かつ低リスクな Type-2 作業のみそのまま委譲先へ進む。

## 2. 単発反復プリミティブ（実行機構）

ミッション状態機械とは別に、完了条件を持たない単発反復は `/swarm` 配下の `--every <interval> <task>` /
`--until <condition> <task>` / `--stop [all]` に一本化する。実行機構を持たないハーネスでは `--loop` の
CHECKPOINT 反復へ寄せる。

## 3. 実行規約

- **状態**: Mission ではミッション worktree の `@fix_plan.md` が唯一の永続状態（オーケストレーターのみの single-writer）。Quick は状態ファイルを作らない。
- **Tier A/B**: 保護対象の編集は既存の書込手順に従う。ユーザー依頼内の低リスク保守に限り `agent/AGENTS.md` の常設承認を適用可。実行中の自己改変・安全ゲート/権限変更は対象外。`--evolve` 適用とリリース承認は従来どおり人間必須。
- **予算**: タスク上限・ミッション上限・Max スポット上限は `swarm-implement/scripts/fable-budget.conf` と `SWARM.md §3` が正典。本 skill は独自の上限を持たない。
- **運用・状態確認**: 状態確認は `${SWARM_BASE_DIR}/skills/swarm-loop/scripts/loop-status.sh`、DAG 実行は `swarm-graph/scripts/graph-status.sh`。入口の案内・ドキュメントは `/swarm --mode` に統一する。
