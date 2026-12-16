# Grilling 設計ツリー面談規則 (Grounded Cognitive Drift Prevention)

認知ドリフト・暗黙前提（XY 問題・未検証仮定）・MAST (i)/(ii) 失敗を実装前に防ぐ共通規範。

## 1. 適用条件 (Trigger Conditions)

`impact-scope.md` 分類で該当時、Write/Edit 前に **接地型 Grilling 面談（`Skill(grill-interview)` / `grill_interview`）** を必須とする:

1. **impact-C（既存ロジック変更・Type-1 不可逆判断）**: 共有コードパス、公開 API/スキーマ、フック/権限/セキュリティ境界、並列排他（`flock`/worktree）、アーキテクチャ方針。
2. **impact-B（曖昧性あり）**: `analyzePromptAmbiguity` Clarity `< 85` または Type-1 ギャップ `>= 1`。

※ Clarity `>= 90`・ギャップ `0` の自明修正（typo・1 行）は `depth: skip`、Type-1 ギャップ `0` の軽微変更は 1 ターン `fast_confirm` へ縮退可。

## 2. 遵守義務 (Mandatory Invariants)

1. **Codebase-First Grounding**: `trail ask` / `Grep` / `Read` / テストで解ける事実を質問禁止。選択肢へ `[file:line]` 根拠を付す。
2. **Type-1 優先・1 問 1 答・事前 Lint**: 一括・オープン質問禁止。Type-1 → Level 1..4 → 高情報利得順で 1 問ずつ、2〜4 個の MECE 選択肢（`Gains | Gives up`）と `[Recommended]`・理由を明記。
3. **Clarity Score >= 85 停止・Type-2 高速化**: 5 軸（Goal / Boundaries / EdgeCases / NonGoals / Verification）を追跡し、Type-1 未解決 `0` かつ `Clarity >= 85`（高リスク `>= 95`）を完了ゲートとする。`accept_defaults` は Type-2 限定（Type-1 禁止）。
4. **Pre-Mortem・矛盾検知・Dual 成果物**: 実装前に Pre-Mortem 緩和策・Non-Goals・Given/When/Then を確定し、`CONTEXT.md`（`D1..Dn` + 不変条件）と Expanded Mission Spec（Contract Sign-off）を永続化。
5. **Type-1 Security-Boundary Checklist**: 外部入力・権限・通信・I/O・永続状態に触れる変更は該当軸を Type-1 質問＋負例 Given/When/Then で確定（詳細: `Skill(grill-interview)`）:
   `Auth/AuthZ`(deny-default・主体分離) / `Secrets`(平文・ログ・spec 漏洩禁止) / `SSRF/Egress`(allowlist・単一解決 IP pinning・IMDS/私設網拒否) / `Symlink/TOCTOU/Path`(realpath+no-follow・dangling/FIFO/制御文字拒否) / `Untrusted-Data/Spec-Boundary`(指示/データ分離・不可視 Unicode 除去・Lethal Trifecta 遮断) / `Least-Privilege/Sandbox`(最小権限・決定的ゲート・Type-1 自動承認禁止)。

## 3. レビューと検証

- `code-reviewer` / Critic / `teamwork_preview_reviewer` は impact-C・Swarm 並列レーンの `CONTEXT.md`（`D1..Dn`・Non-Goals・Given/When/Then）と diff 整合を検査する。
- 決定・Non-Goal 乖離や未解決 Type-1 は MAST (i) system design issues / (ii) inter-agent misalignment で差戻す。
