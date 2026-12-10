---
name: swarm-loop
description: 自走ループ0段(/swarm-loop)。Quick〜大規模完走。「実装して」「調べて直して」。GATEで承認要請。
allowed-tools:
  [
    Read,
    Write,
    Edit,
    Bash,
    Grep,
    Glob,
    Agent,
    Workflow,
    Skill,
    TaskCreate,
    TaskUpdate,
    TaskList,
    TaskGet,
    ListAgents,
    SendMessage,
  ]
user-invocable: true
disable-model-invocation: true
---

# swarm-loop — 統合自走ループ

全層を貫く自走ループの正典状態機械。人間の介入点は「起動」「Interactive 設計インタビュー応答」「`/swarm-architect` 招集」「`/swarm-release-gate` 承認」のみ。姉妹 skill（`swarm-graph` UNFIT 降格・`swarm-meta` DISPATCH）からの合流時は本 SKILL.md を Read して追従する（`SWARM.md §0`）。

```
SCALE判定 ─▶ INIT ─▶ EXPLORE ─▶ PLAN(+Grilling) ─▶ EXECUTE ─▶ CHECKPOINT ─┬─▶ 残タスク: EXECUTE
                                                                          ├─▶ 難局: ESCALATE ─▶ 人間
                                                                          └─▶ 完了: ADVERSARIAL REVIEW ─▶ GATE ─▶ 人間承認 ─▶ REPORT
```

開始前に `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh core --once` を実行して共通要約を読む（SWARM.md 全文は読まない。詳細が必要な節のみ `offset`/`limit` 付きで Read。コンテキスト圧縮後は `--force`）。

## Phase -1: SCALE 判定（起動直後に必須）

ゴール文言・既知の変更規模・Clarity 分析（`grill_interview(action="analyze")` 等）から判定し、不明時のみ 2〜3 選択肢＋`[Recommended]` で確認する。**昇格のみ許可（降格禁止）**。Phase 1/2 で実変更対象ファイル数（`git diff --name-only` 相当）が 6 以上、またはタスク数 6 以上なら Mission へ昇格する。

| モード          | 判定条件                                                           | 適用規模                                                                                                           |
| --------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| **Quick**       | バグ修正・既知ファイル小変更・1 ファイル 15 行以下・新ロジックなし | 専用ミッション worktree 割当・EXPLORE/Grilling/`@fix_plan.md` 省略。単一 Maker+Checker で完結                      |
| **Interactive** | 新機能・設計判断が必要だが単一セッションで人間が応答可能           | ミッション worktree(継承あり)・EXPLORE は `Low` 1 体・PLAN で Grilling 実施・最大 3 並列・軽量 `@fix_plan.md`      |
| **Mission**     | スコープ不明・複数システム・大規模・自律明示・複数セッション見込   | ミッション worktree(継承あり)・EXPLORE は `swarm-explore` (`Low` 群)・`/swarm-architect` 招集・必須 `@fix_plan.md` |

## Phase 0: INIT

> **Pi harness (`SKILL.state`):** at INIT `skill_state_declare` domain `swarm-loop` with the schema below, and update changed keys after each phase (inert without `skill_state_*`). Σ never overrides `@fix_plan.md`.

1. **ミッション worktree 割当（全スケール共通・main tree 直接編集禁止）**:
   - **Quick**: `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/mission-worktree-alloc.sh quick <slug>` を実行し、その worktree を cwd として Phase 3 軽量パスへ直行する。
   - **Interactive / Mission 再開判定**: slug（kebab-case 48 文字以内）で既存 worktree を検索:
     ```bash
     git worktree list | grep -E '(\.claude/worktrees|\.worktrees)/(interactive|mission)-'"${slug}"'-'
     ```
     発見時は新規作成せず該当 worktree へ切り替え、`${SWARM_BASE_DIR}/skills/swarm-loop/scripts/loop-status.sh <mission-slug>` で状態復元する。
   - **Interactive / Mission 新規開始**:
     ```bash
     ${SWARM_BASE_DIR}/skills/swarm-implement/scripts/mission-worktree-alloc.sh <interactive|mission> <slug> [base-ref=HEAD]
     ${SWARM_BASE_DIR}/skills/swarm-loop/scripts/mission-init.sh <mission-slug> "<目標 1 文>" <interactive|mission> [self-improve-targets] [depth]
     ```
     全 Phase はこのミッション worktree を cwd として進める。起動元ツリーに既存 `@fix_plan.md` があれば `@fix_plan.md.inherited` 経由で `## Tasks` 行が自動継承される（ヘッダ/`## Invariants` は今回値が正）。軌跡ログ（`${SWARM_BASE_DIR}/skills/swarm-implement/scripts/agents-log-lib.sh` が返すパス）を読み、`@fix_plan.md` の目標・DoD・スコープ外を埋める。途中失敗時は `${SWARM_SESSION_DIR}/missions/<slug>` の残骸を手動確認して再実行。
2. **自己改善ミッションの重複チェック**: エージェント設定/Skill/Agent/hooks 等の改善・監査ゴールでは、`self-improve-registry.tsv` の固定語彙（`CLAUDE.md` / `settings.json` / `hooks` / `agents-content` / `skills-content` / `multi-agent-mechanism`）をカンマ区切りで `mission-init.sh` 第 4 引数へ渡す。内部の `self-improve-check.sh` が過去対象の部分集合重複（`OVERLAP`）を検出し `## Out of Scope` へ追記する。Interactive は PLAN 前に人間へ確認、Mission は停止せず `differentiation angle` を埋めて GATE で提示する。
3. **付帯準備（Interactive/Mission）**: `TaskCreate` でフェーズ登録。並列 2 タスク以上ならミッション worktree 内で `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/worktree-alloc.sh` によりネストタスク worktree を割当。ベースラインテストの既存失敗があれば続行可否を確認。任意で `swarm-relay/SKILL.md` §2 の `init` broadcast を実行（非ブロッキング）。

## Phase 1: EXPLORE

- **Quick**: スキップし Phase 3 へ。
- **Interactive**: 単一 `Low` Explore Agent を起動し JSON サマリー（変更対象・テスト・`trail ask` 結果）のみ受け取る。
- **Mission**: `Skill(swarm-explore)` を起動（`Low` 探索群 → `Medium` 秘書集約）。秘書レポート（Priority Queue + Root Causes）を `@fix_plan.md` の `## Secretary Report` に永続化する。1 ミッション原則 1 回、再探索は差分限定。

## Phase 2: PLAN（+ 接地型 Grilling & タスク構造化）

1. **Codebase-First 自動解決**: Phase 1・`trail ask`・テスト/CI 読込で確定できる事実を先に回収し質問から除外する。
2. **ギャップ解決**:
   - **Interactive**: `Skill(grill-interview)` / `grill_interview` で Type-1 優先・1 問 1 答（2〜4 排他選択肢＋`[Recommended]`）・Pre-Mortem/Non-Goals/GWT を確定。`Type-1 未解決=0` かつ `Clarity >= 85`（高リスク `>= 95`）到達後に `CONTEXT.md`（`D1..Dn`）と Expanded Mission Spec を永続化し、**Contract Sign-off なしで Phase 3 へ進まない**。
   - **Mission**: 対話せず Type-2 はコード事実・規約で自己解決。Type-1 設計ギャップのみ `budget-guard.sh --fable` 許可時に `swarm-architect` スポット診断で一次スクリーニングし、解決可能なら `CONTEXT.md` へ根拠記録、本物の設計未確定（または `FABLE_BUDGET_EXCEEDED`）なら `blocked(design)` として `/swarm-architect` 招集を要請（独立タスクは継続）。
3. **Tasks テーブル化**: 秘書レポート/Explore 結果を `@fix_plan.md` の `## Tasks`（1 タスク = 1 worktree = 1 task-id、依存順 `depends`・`domain` タグ・秘書 `mast` 列を `note` へ転記）に展開し、Pstack 秩序（Why → How → TDD → Verify + Evidence Ledger）で構造化する。コア設計変更（ストレージ/インデックス構造、`Makefile.d`/hook 検証ロジック等）は EXECUTE 前に `/swarm-architect` を要請する。

## Phase 3: EXECUTE

`swarm-implement` へ委譲する（複雑度ガード・TDAD・Fixer・Oscillation 検知・Max スポット条件 1/3/4 は同 skill 側が担当）。

- **最大 3 並列 & 事前独立性チェック**: 2 タスク以上を同時投入する前に各タスクへ `impact-scope.md` 手順（変更予定 file/symbol 列挙 → 参照 grep）を実行し、重複組は `[parallel-task:<id>]` を付けず逐次実行へ降格する。
- **決定論的検証優先 & single-writer**: hook/lint/test 結果を Checker より優先。各タスク終了ごとにオーケストレーター本体のみが `@fix_plan.md`（`done` / `blocked(budget|design|spec)`）を更新する（worktree 内 Agent は触れない）。

## Phase 4: CHECKPOINT — ループ制御とエスカレーション

失敗時は MAST 3 分類でルーティングする:

| MAST 分類                 | 意味                 | CHECKPOINT の扱い                                                                     |
| ------------------------- | -------------------- | ------------------------------------------------------------------------------------- |
| system design issue       | 仕様・役割定義の不備 | 下記スポット設計スクリーニング（条件 2）→ `blocked(design)` → `/swarm-architect` 検討 |
| inter-agent misalignment  | 層間の前提ズレ       | `blocked(spec)` として PLAN のタスク分割・`depends` を見直す                          |
| task verification failure | 検証不足・早期終了   | 環境/グレーダー非決定性を切り分けた上で Checker/hook 検証を強化                       |

- **スポット設計スクリーニング（条件 2）**: `blocked(design)` 前に `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/budget-guard.sh --fable <task-id> --mission=<slug>` が許可すれば `swarm-architect` スポット診断を 1 回実行。自己解決可なら次試行へ反映、設計問題なら根拠を `@fix_plan.md` に添付し `blocked(design)`（`FABLE_BUDGET_EXCEEDED` 時は直行）。TTL 失効・カウンタ破損時は `--mission` 無しで `budget-guard.sh --reset <task-id>` 後に再実行。
- **制御規則**: 同一エラーへの同一対処 2 回禁止（2 回目の同一根本原因は機械化昇格）。Fixer 条件成立時は `debugger` へ委譲。5 試行超過（`BUDGET_EXCEEDED`）は `blocked(budget)` にして次タスクへ進む。依存チェーン上の `blocked` は根本原因タスクへ集約。`blocked` が過半／残タスク全依存／Stop hook 5 回差戻し時は **ESCALATE**（全 blocked 軌跡・仮説・MAST 分類を `@fix_plan.md` と軌跡ログへ書き、必要アクションを明記して人間へ報告・停止）。全タスク `done` で Phase 4.5 へ。

## Phase 4.5: ADVERSARIAL REVIEW — 差分ルーティング敵対的レビュー（Quick はスキップ）

全タスク `done` 後、GATE 前に実行する（**Quick はスキップ**）。Pi の `run_adversarial_review` / `/adversarial-review` は正規表現ベースの軽量事前スクリーニングであり本 Phase の代替にならない。

1. **diff 供給**: `SWARM.md §2` の diff-supply プロトコルに従い、`git diff $(git merge-base HEAD <base-branch>)..HEAD`（過大時は `--name-only` 一覧）を `${SWARM_SESSION_DIR}` 配下の一時ファイルへ保存し、ファイルパスと変更ファイル数を対象 Agent へ渡す。
2. **差分ルーティング（8×3 相関カスケード回避）**: 全 Agent `model: "High"` 明示。同一系列の無差別 8×3 反復は盲点上限に突き当たるため、`git diff --name-only <base>..HEAD` に基づきレンズを選択する:
   - **必須コア 3 レンズ（非 Quick 全ミッション常時実行）**: `security-adversarial-reviewer` / `architecture-adversarial-reviewer` / `code-quality-adversarial-reviewer`。
   - **差分条件付き 5 レンズ（該当ファイル/領域が diff に含まれる場合のみ起動）**:
     - `systems-lang-adversarial-reviewer`: `*.go`, `*.rs`, `*.c`, `*.cc`, `*.cpp`, `*.h`, `*.hpp`
     - `shell-config-adversarial-reviewer`: `*.sh`, `*.bash`, `*.zsh`, `Makefile*`, `*.mk`
     - `infra-config-adversarial-reviewer`: `*.nix`, `*.lua`, `*.yaml`, `*.yml`, `*.json`, `*.toml`, `Dockerfile*`, `k8s/**`
     - `perf-simd-adversarial-reviewer`: hot-path / benchmark / SIMD / ANN / index / allocator 変更
     - `docs-comment-adversarial-reviewer`: `*.md` / 仕様・公開 API コメント変更
   - **全 8 レンズ強制条件**: 複数領域に跨る横断変更（混在 6 ファイル以上）、hooks/SWARM/コア基盤変更、または `complex` タスクを含む場合は全 8 レンズを実行する。
3. **3 並列プール実行 & 判定集約**: 選定レンズをキュー積みし最大 3 並列（prompt に `[parallel-task:review-<短縮名>-<mission-slug>]`）。完了ごとに `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/parallel-gate.sh --release <task-id>` で即解放し次を起動。応答末尾 `VERDICT: PASS | FAIL` を読む（欠落・停滞時は `SendMessage` 再要求）。
   - **選定レンズ全員 PASS のみ** Phase 5 GATE へ。
   - **1 件以上 FAIL**: Findings(`file:line`) とタスク変更ファイル一覧を突き合わせ、1 タスクへ一意帰属できるなら `task verification failure` として修正試行へ戻す（複数跨ぎ・帰属不能は ESCALATE）。**修正後の再実行は「FAIL したレンズ + 修正ファイルに影響を受ける依存コアレンズ」のみ**を再実行する（無関係な PASS 済みレンズの盲目再実行を避ける）。
   - **往復上限**: 1 ミッション最大 3 ラウンド（3 ラウンド未通過は ESCALATE）。選定レンズ・スキップ理由・各判定・ラウンド数を `@fix_plan.md` の `## Adversarial Review` へ追記する。

## Phase 5: GATE → REPORT

1. **Multi-Writer Integrator 統合検証（並列 worktree 2 件以上時必須）**: オーケストレーターが全ブランチの `git diff --name-only <base>..<branch>` 重複・境界不整合を確認し、`git merge-tree --write-tree` による事前競合検査＋結合状態への決定論的検証（テスト/lint）を再実行してから release-gate へ進む（overlap 検出時は人間へ個別 diff を提示）。
2. **`Skill(swarm-release-gate)` 起動**: 決定論的検証（`${SWARM_BASE_DIR}/skills/swarm-release-gate/scripts/verify.sh`）の生出力に加え、diff 要約・影響範囲・新規性の高い変更点・`OVERLAP` 記録・`fable-spot-log.jsonl` 消費記録を提示する（フォールバック時は `verify.sh` を直接実行し生出力を提示）。
3. **`swarm-evolve` 自動証跡収集（Quick 除外）**: `Skill(swarm-evolve)` で Step 1〜4（証拠収集→起案→Checker→合格分提示）を非ブロッキング実行し、GATE と同ターンで提示（Step 5 適用は人間承認必須）。
4. **完了メニュー提示**: 承認後、人間に選択させる: `1. <base-branch> にローカルマージ  2. Push + PR 作成  3. このまま保持  4. 破棄`。`- meta-managed: true` 時は `swarm-meta` M3 RECORD（`harness-record.sh`）の実行を併記。任意で `swarm-relay` の `cross-repo handoff` / Option 1 コミット前 `precommit-check` を実施。
5. **後処理順序（承認・統合後）**:
   - **Option 1（ローカルマージ）**: 自己改善ミッションはコミット**前**に `${SWARM_BASE_DIR}/skills/swarm-loop/scripts/self-improve-register.sh <slug> <date> <targets>` を実行して同一コミットへ含める（冪等）。軌跡ログ追記→`Skill(swarm-memory-sync)`（今回軌跡＋`## Escalations / 学び` を入力）→ネスト worktree 一括回収（ミッション worktree ルートで `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/mission-cleanup.sh <slug> --release-worktrees`）→**その後に** main tree へ `cd` し `git branch --show-current` が `<base-branch>` であることを確認してからマージ → `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/worktree-release.sh <mission-worktree-path>` → `mission-cleanup.sh <slug> --budget-only` → `@fix_plan.md` 削除/アーカイブ → main tree ルートから `bash agent/scripts/swarm-branch-worktree-audit.sh --base <base-branch>`（確認用 `--dry-run` 可）を実行し削除/skip 件数を最終レポートへ含める。
   - **Option 2（Push + PR）**: push + PR 後に `worktree-release.sh <mission-worktree-path>`（ブランチ保持）+ `mission-cleanup.sh <slug> --budget-only`。
   - **Option 3（保持）**: worktree/ブランチ保持のまま `mission-cleanup.sh <slug> --budget-only` のみ実行。
   - **Option 4（破棄）**: `mission-cleanup.sh <slug> --release-worktrees --delete-branches` → `worktree-release.sh <mission-worktree-path> --delete-branch` → `mission-cleanup.sh <slug> --budget-only` → `bash agent/scripts/swarm-branch-worktree-audit.sh --base <base-branch>`。
   - **Quick 完了**: テスト全通過と変更要約を提示し、4 択メニューに応じてミッション worktree の統合/回収のみ実施（`swarm-evolve`/予算掃除は対象外、軌跡追記は非自明時のみ）。

## ループ不変条件（全 Phase 共通）

- `model` は常に明示。Max スポットは 4 条件＋`budget-guard.sh --fable` 許可時のみ。Fixer(`debugger`) は `model: "High"` 明示。
- `Low` 生ログ上位転送禁止（Observation Masking）。自己申告完了禁止（Checker・決定論的検証・現ターン実行出力のみ根拠）。
- `@fix_plan.md` が唯一の進行状態（Quick 除く）。一時・セッション状態は `${SWARM_SESSION_DIR}` 配下へ配置。タスク外の隣接リファクタ禁止（Surgical changes）。

## Handoff Contract

形式・規則・stats 記録: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh handoff`（正典）。`from: swarm-loop`。
完了条件（`status: done`）: Phase 5 GATE 到達、または停止理由を明示した。

## Memory Protocol

共通手順: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh memory`。対象: `${SWARM_BASE_DIR}/skill-memory/swarm-loop/MEMORY.md`。
固有観点: SCALE 判定乖離傾向、CHECKPOINT MAST 分類傾向。Phase 0 で読み Phase 5 で追記。

## SKILL.state Schema

共通説明: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh skill-state`。Σ は従属射影で `@fix_plan.md` を置き換えない。

- domain: `swarm-loop`

```json
{
  "phase": { "type": "string" },
  "scale": { "type": "string" },
  "mission_slug": { "type": "string" },
  "tasks": { "type": "map" },
  "blocked": { "type": "list", "listMerge": "union" },
  "attempts": { "type": "number" },
  "learnings": { "type": "list", "listMerge": "append" }
}
```
