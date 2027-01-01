---
name: swarm-implement
description: Maker/Checker実装ループ。「実装して」「修正して」等。並列worktree・5試行上限。swarm-release-gateへ。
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
    SendMessage,
    TaskCreate,
    TaskUpdate,
    TaskList,
  ]
user-invocable: true
disable-model-invocation: false
---

# swarm-implement — Maker/Checker 分離実装ループ

開始前に `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh core --once` を実行して共通要約を読む（SWARM.md 全文は読まない。詳細が必要な節のみ `offset`/`limit` 付きで Read。コンテキスト圧縮後は `--force`）。
本ループは **Plan → Action(Maker) → Observe(実挙動観察) → Verify(Checker・並行レビュー・決定論的検証)** で構成する。

## 前提（開始前に必ず実施）

> **Pi harness (`SKILL.state`):** `skill_state_declare` domain `swarm-implement` with the schema below, and update changed keys after each attempt (inert without `skill_state_*`). Σ never overrides `budget-guard.sh`, Checker `VERDICT`, or the trajectory log / `@fix_plan.md`.

1. 軌跡ログ（`${SWARM_BASE_DIR}/skills/swarm-implement/scripts/agents-log-lib.sh` が返すパス）と `@fix_plan.md` を読む。同一根本原因の学びが 2 回目に出ており未機械化（hook/lint/test 未昇格）なら、実装より先に機械化する（`SWARM.md §5`）。
2. タスクが 2 件以上並列ならタスクごとに worktree を割り当てる:
   `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/worktree-alloc.sh <task-slug>`（出力 = worktree パス）。
3. タスクごとに一意な `task-id`（例: `vald-fix-agent-ngt`）を決める。
4. `Agent` tool 呼び出し（Test Maker / Maker / 並行レビュー / Fixer）の prompt に `[parallel-task:<task-id>]` を含める（`swarm-parallel-gate.sh` が最大 3 並列を機械強制）。`PARALLEL_LIMIT_EXCEEDED` 時は他タスクの `parallel-gate.sh --release <task-id>` 完了を待つ。Checker は `Workflow` tool 起動のため本 hook の対象外。

## 複雑度ガード（実行方式の決定）

Maker 起動前に下表で分類し、`trivial` にフル Maker/Checker 分離を起動しない。**判定は昇格のみ許可（降格禁止）**。`effort` はモデルと独立に明示指定する（省略時はセッション既定になり使い分けが効かない）。

| 複雑度     | 判定基準                                                        | 実行方式                                                    | TDAD     | Maker/Checker effort |
| ---------- | --------------------------------------------------------------- | ----------------------------------------------------------- | -------- | -------------------- |
| `trivial`  | 1 ファイル・15 行以下・新規ロジックなし（設定・定数・リネーム） | 呼び出し元が直接編集し Stop/PostToolUse hook 検証のみで完了 | 不要     | —（起動なし）        |
| `simple`   | 30 行以下・1 関数変更・既存パターン踏襲                         | Maker(`High`) 単体 + 軽量 Checker（並行レビュー省略可）     | 任意     | `medium`             |
| `standard` | 複数ファイル or 新規ロジック導入                                | フル Maker/Checker 分離                                     | **必須** | `high`               |
| `complex`  | 複数システム or 新規抽象化 or アルゴリズム設計                  | フル分離 + 着手前の実装計画承認ゲート（下記）               | **必須** | `xhigh`              |

- **`complex` 計画承認**: 第一候補は Max スポット計画レビュー（`SWARM.md §1` トリガー 3: `budget-guard.sh --fable <task-id> --mission=<slug>` 許可時に `swarm-architect` スポット診断）。`FABLE_BUDGET_EXCEEDED` 時は人間（Interactive）または Checker(`XHigh`)（Mission）の承認へフォールバック。
- **TDAD Iron Law（`standard`/`complex`）**: 本番コード前に失敗するテストを書く（RED → Verify RED → GREEN → Verify GREEN → REFACTOR → Coverage 80%+）。タスク記述・言語別コマンド・Output Schema は本ディレクトリの `task-template.md` を参照。

## 実装・検証ループ（最大 5 試行・3 試行目でソフトチェックポイント）

各試行の頭で予算を消費する（第 2 引数は省略し `fable-budget.conf` の `BUDGET_TASK_MAX_DEFAULT` に委ねる）:

```bash
${SWARM_BASE_DIR}/skills/swarm-implement/scripts/budget-guard.sh <task-id>
# exit 1 (BUDGET_EXCEEDED) なら即停止 → @fix_plan.md に軌跡を書き出して人間へ報告
```

0. **Test Maker（`standard`/`complex` 必須、`simple` 任意、`trivial`・機械判定不能変更は省略可）** — Code Maker より先に独立スポーンし、table-driven の失敗テストのみを先行記述させる（実装禁止・RED 担当）。
1. **Maker (`model: "High"`)** — 独立スポーン。入力は秘書レポート該当項目＋仕様（＋先行テスト）のみ。vald は既存 `make` ターゲット経由（Vald Law 遵守）、dotfiles は `.hadolint.yaml` 尊重・`make` 経由。
   - **出力要件**: diff 要約・自己評価/自信度・実行した検証コマンドの**生の標準出力**（prose のみの完了申告は無効）。
   - **テスト弱化禁止（手続規範）**: 失敗回避のためのアサーション削除・許容誤差緩和・skip 追加（`t.Skip`/`#[ignore]` 等）を禁止する。テスト修正時は期待値誤りの根拠を明記。**現状は未機械化（専用 hook/lint なし）のため Checker の diff レビューで担保する手続規範である。**
   - **Silent-stall 検査（Checker 起動前）**: Maker 起動前の `git -C <worktree> rev-parse HEAD` と比較し、`HEAD` 変化または `git -C <worktree> status --porcelain` 非空を確認。両方偽なら空 diff を Checker へ渡さず `SendMessage` で Maker へ再要求（再スポーンしない）；それでも無変化なら Permanent エラーとして Fixer へ切替。
2. **Checker (`model: "XHigh"`)** — 独立コンテキストで単発 `Workflow` 起動（`schema: CHECKER_VERDICT` で判定行欠落を構造防止）。
   - **入力境界（帰結非開示 + 汚染遮断）**: 渡すのは「仕様 + `git diff` + **サニタイズ済みの決定論的ツール/テスト生出力（終了コード・標準出力/標準エラーのみ）**」。Maker の prose・自己評価・自信度・試行回数・残予算・Fixer/ESCALATE 接近度は**厳禁**（stakes signaling による判定甘化を防止）。
   - **単発反証・討論禁止**: 1 回で `PASS`/`FAIL` と MAST 3 分類（`system-design-issue` / `inter-agent-misalignment` / `task-verification-failure`）を確定する。合格判定は Checker のみが出せる。

   ```js
   export const meta = {
     name: "swarm-implement-checker",
     description: "CHECKER_VERDICT schema enforcement",
     phases: [{ title: "Verify" }],
   };
   const CHECKER_VERDICT = {
     type: "object",
     required: ["verdict", "mast_category", "reason"],
     properties: {
       verdict: { enum: ["PASS", "FAIL"] },
       mast_category: {
         enum: [
           "system-design-issue",
           "inter-agent-misalignment",
           "task-verification-failure",
         ],
       },
       reason: { type: "string" },
     },
   };
   phase("Verify");
   return await agent(
     `仕様: ${args.spec}\ndiff:\n${args.diff}\n決定論的検証出力(生・Maker prose 除外):\n${args.tool_output || "(none)"}\n` +
       "仕様不適合・破壊ケースを反証的に探せ。不確かなら FAIL。討論禁止・単発確定。",
     {
       label: "checker",
       model: "XHigh",
       effort: args.effort,
       schema: CHECKER_VERDICT,
     },
   );
   ```

   - **並行レビュー（追加レンズ、`Agent` 起動）**: 非自明変更 → `code-reviewer`、vald 配下 → `vald-reviewer`、認証/シークレット/ネットワーク境界 → `security-audit`。最終行 `REVIEW: APPROVE|REQUEST_CHANGES` を必須とし、欠落時は再スポーンせず `SendMessage` で再要求。
   - **停滞（`idle_notification` のみ等）**: 名前付き Agent（Maker/Test Maker/並行レビュー）は `SendMessage` で報告再要求し、反復停滞時のみ `TaskStop` して代替実行。Checker(`Workflow`) は個別 resume 対象外のため停滞時は `TaskStop` 後に同一 Workflow を再実行する。

3. **決定論的検証（最終権威）**: リポジトリの test/lint/hook を実行し、hook 結果と Checker `result.verdict` を `${SWARM_SESSION_DIR}/task-<task-id>-hook-result` / `task-<task-id>-checker-verdict`（各 `PASS`/`FAIL` 1 行）へ書いて `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/verify-consistency.sh <task-id>` を実行する。
   - 食い違い（`CONTRADICTION`, exit 1）は **hook を第一権威**とし、矛盾点を追加した仕様+diff+生出力で Checker を新規単発再実行。再判定でも解消しない場合のみ Max スポット診断（`SWARM.md §1` トリガー 4、`budget-guard.sh --fable` 必須）で原因のみ診断し最終再判定へ渡す（判定上書き禁止）。
4. **Observe（実行面ありのみ）**: 実際に動作させて挙動を確認する（ドキュメント/テストのみで実行面が無い場合は省略可）。
5. **不合格時の分類 & 振動（Oscillation）検知**:
   - **振動チェック (`A -> B -> A`)**: 各試行終了時に worktree 状態指紋（`git -C <worktree> write-tree` または diff ハッシュ）を記録し、過去の試行状態へ戻った場合（`A -> B -> A` 振動）は 3 試行目を待たず即 Fixer へ切り替える。
   - **エラー分類**: **Transient**（ネットワーク/レート制限/タイムアウト）は通常リトライ。**Permanent**（未定義シンボル・型不一致・構文エラー）または**同一失敗シグネチャ（エラー種別＋箇所）の 2 回連続一致**は即 Fixer へ切り替える。
6. **判定集約**: Checker + 該当並行レビュー合格 **かつ** 決定論的検証パス **かつ** 該当 Observe 異常なし → 完了処理へ。いずれか不合格 → 上記に従い次試行または Fixer へ。

### Fixer 呼び出し（ソフトチェックポイント）

**トリガー**: 3 試行消費 / Permanent エラー / 失敗シグネチャ 2 回連続一致 / `A -> B -> A` 状態振動 のいずれか早い方。
思考固定化を断つため、新規 `debugger`（`subagent_type: "debugger"`, **`model: "High"` を必ず明示** — `inherit` による `Max` 暗黙消費を防止）をクリーンコンテキストで起動する。

- **入力**: 「現在のコード最終状態 + 直近のエラー生出力」のみ（過去試行履歴・Maker 弁明は渡さない）。
- **強制内省テンプレート**: `What failed?` / `Root assumption that was wrong?` / `Specific fix (not "try harder")?` / `Repeating the same mistake as a prior attempt?` を出力させる。
- **局所修復プリミティブ（pilot・手続規範）**: `Specific fix` を最も狭い操作範囲で `Rebind` / `InsertPrereq` / `Substitute` / `Rewire` / `Bypass` に分類する（`Bypass` は生の検証出力根拠を必須とし、該当なしは `system-design-issue` 候補）。次 Maker へスコープ目安（`Rebind`/`Substitute` は当該箇所、`InsertPrereq`/`Rewire` は直接依存 1 ホップ、`Bypass` は変更なし再検証）を渡し、逸脱時は自己評価に理由を明記させる。
- **固定テスト過適合対策**: Fixer 仮説提示後、Checker 再判定前に Test Maker へ Fixer 仮説を渡し、同一仕様でエッジケースを狙う反証的追加テスト 1 件を書かせて既存テストと併走させる（既存テストと矛盾したら Permanent エラーで Fixer 差戻し）。
- **Fixer 失敗後の Max 最終診断（トリガー 1）**: Fixer でも原因特定不能なら ESCALATE 直前に `budget-guard.sh --fable <task-id> --mission=<slug>` → `swarm-architect` スポット診断（`[fable-spot:<task-id>]`）を 1 回だけ試行可（exit 1 なら即 ESCALATE）。診断書が「実装介入: 必要」なら `budget-guard.sh --fable-maker <task-id>`（base spot 未消費時は `FABLE_MAKER_NO_BASE` で拒否）で Maker(`model: "Max"`, `[fable-spot:<task-id>-maker]`) を 1 回継続起動可（成果物は通常の Checker・並行レビュー・決定論的検証を必須適用）。
- **収束不能時の MAST 振分**: `system-design-issue` → `/swarm-architect` 招集要請。`inter-agent-misalignment` / 誤スコープ → 下記ネスト分解を検討。

#### ネスト `/swarm-loop` への分解（深さ 1・`interactive` 限定）

Fixer は提案のみ行い、起動判断は `swarm-implement` 本体が担う。条件: (1) 深さ 1 まで（親の `@fix_plan.md` の `depth` を読み `+1`、depth >= 2 は `mission-init.sh` が `REFUSE`）:

```bash
parent_depth=$(sed -n 's/^- depth: //p' "$(git rev-parse --show-toplevel)/@fix_plan.md")
${SWARM_BASE_DIR}/skills/swarm-loop/scripts/mission-init.sh <slug> "<goal>" interactive "" "$((${parent_depth:-0} + 1))"
```

(2) 通常予算はツリー全体で共有（`budget-guard.sh <task-id> <max> --mission=<root-slug> --mission-max=20`、Max スポット予算プールとは独立）。(3) 既存の隔離済み worktree 内で起動し、ネスト内 `/swarm-architect` 招集は禁止。`blocked(*)` で親へ構造化 ESCALATE し、自己申告完了は信用しない。

## 完了処理・予算超過フォールバック

- **完了時**: (1) 軌跡ログへ `日付 | タスク | 試行回数 | 結果 | 学び` を追記（2 回目の同一根本原因は機械化確認）、(2) worktree 回収（ブランチ保持）: `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/worktree-release.sh <worktree-path>`、(3) スロット解放: `${SWARM_BASE_DIR}/skills/swarm-implement/scripts/parallel-gate.sh --release <task-id>`、(4) マージ要なら `/swarm-release-gate` 招集を要請（自力マージ禁止）。
- **予算超過時（必須）**: `@fix_plan.md` に残タスク・全試行エラー要約（生ログ含む）・試した対処・次仮説を書き、`parallel-gate.sh --release <task-id>` でスロット解放してから停止する。

## Handoff Contract

形式・規則・stats 記録: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh handoff`（正典）。`from: swarm-implement`。
完了条件（`status: done`）: テスト・lint 通過、差分要約、Checker 判定あり（5 試行超過時は `blocked`）。

## Memory Protocol

共通手順: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh memory`。対象: `${SWARM_BASE_DIR}/skill-memory/swarm-implement/MEMORY.md`。
固有観点: Fixer 発火傾向、複雑度ガード乖離事例、Checker 不合格観点の偏り。

## SKILL.state Schema

共通説明: `${SWARM_BASE_DIR}/skills/_swarm-common/load.sh skill-state`。Σ は従属射影で正典状態（`budget-guard.sh`・Checker `VERDICT`・軌跡ログ/`@fix_plan.md`）を置き換えない。

- domain: `swarm-implement`

```json
{
  "task_id": { "type": "string" },
  "complexity": { "type": "string" },
  "attempt": { "type": "number" },
  "tested_hypotheses": { "type": "list", "listMerge": "append" },
  "checker_verdict": { "type": "string" },
  "hook_status": { "type": "map" }
}
```
