---
name: swarm-graph
description: DAG実行ループ(/swarm-graph・/swarm-meta委譲)。不適合はswarm-loop、G5でswarm-release-gate。
allowed-tools:
  [
    Read,
    Edit,
    Write,
    Bash,
    Grep,
    Glob,
    Agent,
    Workflow,
    Skill,
    TaskCreate,
    TaskUpdate,
    TaskList,
    ListAgents,
    SendMessage,
  ]
user-invocable: true
disable-model-invocation: true
---

# swarm-graph — フロンティア実行 DAG（`swarm-loop` 姉妹 skill）

開始前に `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh core --once` を実行して共通要約を読む（SWARM.md 全文は読まない。詳細が必要な節のみ `offset`/`limit` 付きで Read。コンテキスト圧縮後は `--force`）。
`swarm-loop` の置換ではなく条件付き併用。共通の INIT / Grilling / Adversarial Review / GATE 手順は `swarm-loop/SKILL.md` と `CORE.md` を正典とし、本ファイルは DAG 固有契約のみ規定する。

```
FIT判定(相0-2) ─▶ G0 INIT ─▶ G1 EXPLORE ─▶ G2 GRAPH-PLAN(+FIT確定) ─▶ G3 FRONTIER-EXECUTE ⇄ G4 REPLAN(≤2) ─▶ G4.5 REVIEW ─▶ G5 GATE
```

## 1. Phase G-1: GRAPH-FIT（機械判定・相 0〜2）

グラフ適否は直感ではなく **`${SWARM_BASE_DIR}/skills/swarm-graph/scripts/graph-compile.sh --fit` の exit code のみ**で判定する。

1. **ミッション worktree 発見（相 0 前・必須）**: slug（kebab-case 48 文字以内）で既存 worktree を確認する（作成はまだしない）:
   ```bash
   git worktree list | grep -E '(\.claude/worktrees|\.worktrees)/(interactive|mission)-'"${slug}"'-'
   ```
   発見時は `plan_path=<worktree>/@fix_plan.md` を明示引数に使い、未発見時は省略する（cwd 依存の無引数起動禁止）。
2. **相 0（Quick 事前スクリーニング）**: `swarm-loop/SKILL.md` Phase -1 の Quick 基準（1 ファイル 15 行以下・新ロジックなし）該当時、`@fix_plan.md` 等を作らず即 `swarm-loop/SKILL.md` を Read して Quick パスへ委譲する。
3. **相 1（起動直後）**: `${SWARM_BASE_DIR}/skills/swarm-graph/scripts/graph-compile.sh --fit ${plan_path:-}` を実行（先勝ち優先順位: `PARSE_ERROR(7)` → `NO_TASKS(6)` → `CYCLE(3)` → `MISSING_DEP(4)` → `VERIFIER_FLOOR(5)` → `UNFIT_FALLBACK_LOOP(2)` → `OK(0)`。正典は `graph-compile.sh` 実装コメント）:

| exit code | 意味                                         | 行動                                                                             |
| --------- | -------------------------------------------- | -------------------------------------------------------------------------------- |
| `6`       | 有効な `## Tasks` 節なし                     | 新規ミッション扱い。Phase G0 へ進み worktree を新規作成                          |
| `0`       | 既存 plan が graph として妥当                | 再開ミッション。発見済み worktree へ切替、`graph-status.sh` で復元し Phase G3 へ |
| `2`       | UNFIT（タスク数 `<= 2` または `width == 1`） | **UNFIT フォールバック**（下記）                                                 |
| `3/4/5/7` | CYCLE / MISSING_DEP / VERIFIER_FLOOR / 破損  | PLAN 差し戻し（Phase G2。exit 7 はファイル破損原因を報告してから修復）           |

4. **UNFIT フォールバック（exit 2）**: `${SWARM_BASE_DIR}/skills/swarm-loop/SKILL.md` 実在確認後（不在なら人間へ報告停止）、`Skill` tool は使わず本文を Read して Phase 0 以降へ合流する（既存 worktree は維持）。降格理由と生出力を `@fix_plan.md` に記録し、ヘッダを `- graph-managed: false (UNFIT降格 <日付>)` へ更新。降格中の状態復元は `graph-status.sh` を継続使用する。
5. **相 2（Phase G2 テーブル確定直後・必須）**: 確定済み `plan_path` に対し `--fit` を再実行（exit 2 → UNFIT フォールバック、3/4/5/7 → G2 差戻し、0 → G3）。

## 2. Phase G0: INIT & Phase G1: EXPLORE

> **Pi harness (`SKILL.state`):** at INIT `skill_state_declare` domain `swarm-graph` with the schema below, and update changed keys after each phase (inert without `skill_state_*`). Σ never overrides `graph-status.sh`.

- **G0 INIT（`swarm-loop/SKILL.md` Phase 0 準拠 + graph 差分）**:
  - 新規時（相 1 exit 6）: `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/mission-worktree-alloc.sh <interactive|mission> <slug> [base-ref=HEAD]` → `${SWARM_BASE_DIR}/skills/swarm-loop/scripts/mission-init.sh <slug> "<goal>" <interactive|mission> [self-improve-targets]`（Plan 継承・自己改善重複チェック・`## Invariants`・ベースラインテスト・`swarm-relay` init broadcast は `swarm-loop` Phase 0 と同一）。生成直後に `@fix_plan.md` ヘッダへ `- graph-managed: true` を追記する。
  - 再開時（相 1 exit 0）: `mission-init.sh` は呼ばず、`${SWARM_BASE_DIR}/skills/swarm-graph/scripts/graph-status.sh` で状態復元する。
  - いずれも軌跡ログ（`${SWARM_BASE_DIR}/skills/swarm-implement/scripts/agents-log-lib.sh`）を読む。**状態確認は常に `graph-status.sh` のみ使用**（`loop-status.sh` はグラフ構造非対応）。
- **G1 EXPLORE**: `swarm-loop/SKILL.md` Phase 1 と同一（Mission は `Skill(swarm-explore)`、Interactive は単一 `Low` Explore Agent、`Low` 生ログ遮断）。

## 3. Phase G2: GRAPH-PLAN

タスク変換・`mast` 転記・`blocked(design)`・コア設計事前ゲート・Grilling/`CONTEXT.md` は `swarm-loop/SKILL.md` Phase 2 に準拠する。graph 固有要件:

- **Interactive Grilling はテーブル確定前に 1 回で完結**: ノード単位の逐次インタビューを禁止し、確定した不変 `CONTEXT.md` と Expanded Mission Spec を全並列 DAG ワーカーへ共有する（MAST (ii) 遮断）。
- **`depends` 列必須 & `docs-wiring` 語彙**: `depends` 省略不可。`verify:skip`（Observe のみ省略、決定論的検証は省略不可）は文書・設定表配線専用の `docs-wiring` domain にのみ許可する。
- **コンパイル & 依存書き忘れ検査**: テーブル確定後 `graph-compile.sh`（`--fit` なし）で CYCLE/MISSING_DEP/VERIFIER_FLOOR を検証し、さらに全タスクペアへ `impact-scope.md` 手順で file/symbol 重複をチェックして未宣言 `depends` があれば G2 へ差し戻す。通過後に Phase G-1 相 2（`--fit`）を実行する。
- **メトリクス永続化**: `graph-compile.sh` の `metrics`（`width`/`depth`/`critical_path`）を `@fix_plan.md` の `## Graph Plan` 節に記録する（REPLAN 時は同見出しで末尾追記、版番号なし）。`width` は全ノードをルートからの最長経路長でレベル分けした際の最大レベル幅（森全体で 1 値、正典は `graph-compile.sh` 実装コメント）。

## 4. Phase G3: FRONTIER-EXECUTE

1. ミッション worktree ルートで `graph-compile.sh`（引数なし）を実行し `ready` 配列を取得する。
2. **最大 3 並列**で各 ready ノードを `swarm-implement/SKILL.md` 契約に従い inline 実行する（Test Maker → Maker `model: "High"` → Checker `model: "XHigh"` + 並行レビュー → 決定論的検証 → Observe・Max スポット条件 1/3/4）。
   - オーケストレーターが事前に `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/worktree-alloc.sh <node-id>` で隔離 worktree を確保し、Maker 入力へ渡す。
   - 各ノード起動/遷移時に `TaskCreate` / `TaskUpdate` で進捗を可視化する。
   - **上流成果物伝播 & Pstack**: 依存先ノードの diff 要約・生成物パスを下流 Maker 入力へ構造化して渡す。各ノード実装は Pstack 秩序（Why → How → TDD → Verify + Evidence Ledger）に従う。
3. ノード終了ごとにオーケストレーターのみが `@fix_plan.md` の `status`/`attempts` を更新する（**single-writer 規約**。ネスト worktree 内 Agent は触れない）。
4. `ready` が空になるまで 1〜3 を繰り返す（**フェーズバリアなし**）。並列ノード統合時は単一の Integrator（オーケストレーター）が競合解消後に結合状態の決定論的検証を再実行する。

## 5. Phase G4: REPLAN（有界・手続規範 `<= 2`）

`blocked` ノードは `swarm-loop` Phase 4 の MAST 3 分類＋スポット設計スクリーニング（条件 2、`swarm-architect/SKILL.md` 参照）でルーティングする。構造変更が必要な場合のみ **replan** を実行する（**1 ミッション最大 2 回 — 手続規範: 現時点で `graph-compile.sh` に回数上限の機械強制はなく、オーケストレーターの明示カウントに依る**）:

1. 新しい `## Tasks` 節（版番号なし・最終節が有効）を `@fix_plan.md` **末尾へ append-only で追記**する（旧節の silent 書換え・履歴削除禁止）。
2. 継続ノードをステータスごと転記し、冒頭 HTML コメントに replan 理由と差分ノードを明記する。
3. `graph-compile.sh` 再コンパイル＋相 2 `--fit` 再判定を行う。
4. 上流ノード修正時は `graph-compile.sh --stale <id>` の閉包に該当する `done` ノードを新節内で `stale` へ更新する（依存が全て `done` なら `ready` へ自動復帰。更新漏れ検出の警告機構は未実装のため必須確認）。

**`ready` 空時の ESCALATE 行列**:

| 状況                                                                            | 行動                  |
| ------------------------------------------------------------------------------- | --------------------- |
| `ready` 空 かつ 全ノード `done`                                                 | Phase G4.5 REVIEW へ  |
| `ready` 空 かつ 未完残存（`blocked` 過半、または残ノード全て `blocked` に依存） | ループ停止 → ESCALATE |
| Stop hook から 5 回差し戻し                                                     | ループ停止 → ESCALATE |

**ESCALATE**: 全 blocked ノードの失敗軌跡・仮説・MAST 分類を `@fix_plan.md` に記録して人間へ報告・停止（無報告ループ継続禁止）。

## 6. Phase G4.5: ADVERSARIAL REVIEW & Phase G5: GATE → REPORT

- **G4.5 REVIEW（`swarm-loop/SKILL.md` Phase 4.5 準拠 + graph 差分）**: 差分ルーティング（コア 3 必須 + 条件付き 5 + 横断全 8）、3 並列プール、FAIL 時の失敗＋依存コア再実行、最大 3 ラウンド、`## Adversarial Review` 永続化は `swarm-loop` Phase 4.5 を正典とする。graph 固有差分のみ:
  - **diff 集約**: `file -> node` 対応表を作り、現行 `## Tasks` の全 `done` ノードの `git diff <base>..<branch>` を連結した 1 artifact（過大時は `--name-only` 連結）を `${SWARM_SESSION_DIR}` へ保存して渡す。
  - **FAIL ルーティング + stale 伝播**: Findings を `file -> node` 表で所有ノードへ一意帰属できる場合は `task verification failure` として該当ノードを `stale` へ更新し、`graph-compile.sh --stale <id>` 閉包の下流 `done` ノードも `stale` にして Phase G3 へ戻す（replan ではない）。複数跨ぎ・帰属不能または 3 ラウンド未通過は ESCALATE。
- **G5 GATE → REPORT（`swarm-loop/SKILL.md` Phase 5 準拠 + graph 差分）**: release-gate 起動・`swarm-evolve` 自動証跡収集・4 択メニュー・軌跡ログ・`self-improve-register.sh`・`swarm-memory-sync`・`agent/scripts/swarm-branch-worktree-audit.sh`・`- meta-managed: true` 時の M3 RECORD 併記は `swarm-loop` Phase 5 と同一。graph 固有確認:
  - 全ノードの予算掃除は `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/mission-cleanup.sh <slug> --budget-only`、ネスト worktree 一括回収は `--release-worktrees [--delete-branches]`（Option 1/4）を使用し、**ネスト回収完了後に**ミッション worktree 本体を `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/worktree-release.sh` で解放する。

## 7. グラフ固有不変条件

`swarm-loop` 共通不変条件（`model` 明示・`Low` 生ログ遮断・自己申告終了禁止・`${SWARM_SESSION_DIR}` 利用・Surgical changes）に加え:

- `@fix_plan.md` は **append-only** かつ **single-writer**（オーケストレーターのみ書込）。
- **replan は 1 ミッション最大 2 回**（手続規範、`graph-compile.sh` による機械強制なし）。
- **`ready` 集合は `graph-compile.sh` 出力のみ**、**状態確認は `graph-status.sh` のみ**を権威とし、常にミッション worktree ルートから起動する。

## Handoff Contract

形式・規則・stats 記録: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh handoff`（正典）。`from: swarm-graph`。
完了条件（`status: done`）: Phase G5 到達、または `swarm-loop` 降格・停止理由を明示した。

## Memory Protocol

共通手順: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh memory`。対象: `${SWARM_BASE_DIR}/skill-memory/swarm-graph/MEMORY.md`。
固有観点: FIT 判定・replan 傾向、stale 伝播漏れ有無。Phase G0 で読み Phase G5 で追記。

## SKILL.state Schema

共通説明: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh skill-state`。Σ は従属射影で `graph-status.sh` を置き換えない。

- domain: `swarm-graph`

```json
{
  "frontier": { "type": "list", "listMerge": "union" },
  "completed": { "type": "list", "listMerge": "union" },
  "stale": { "type": "list", "listMerge": "union" },
  "node_status": { "type": "map" },
  "replans": { "type": "number" }
}
```
