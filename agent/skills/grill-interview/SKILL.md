---
name: grill-interview
description: Design-tree interview to prevent drift and build CONTEXT.md.
allowed-tools: [Read, Grep, Glob, Bash, Write]
user-invocable: true
---

# grill-interview — 接地型設計面談プロトコル

認知ドリフトと前提ズレ（MAST i/ii）を防ぎ、**Codebase-First 事実回収 → Risk-First 決定ツリー面談 → Pre-Mortem 検証 → Expanded Mission Spec ＋ `CONTEXT.md` コンパイル** を一貫実行する 4 段階プロトコル。

Pi 環境では `grill_interview`（`analyze` / `start` / `ask` / `answer` / `revise` / `accept_defaults` / `expand_prompt` / `synthesize_context` / `status`）および `/grill` と連動する。

## 1. コア原則

1. **Codebase-First Grounding**: 質問前に `trail ask` / `Grep` / `Read` / テスト・CI から事実を回収（`PreResolvedFact[]`）。コードから確定可能な質問は禁止。
2. **Risk-First & `impact-C` 自動昇格**: **Type-1（不可逆: スキーマ、公開 API、セキュリティ境界、権限、flock/並列排他、フック契約）** と **Type-2（可逆: 実装詳細、命名等）** に分類し `Type-1 → Level 1..4 → 高 EVOI` 順で質問。`agent/rules/impact-scope.md` により **Type-1 セキュリティ境界・`CONTEXT.md` の `D1..Dn`/Non-Goals・共有フック/権限/flock への `+1` 行変更も自動で `impact-C` 昇格**し、`depth: skip`・`accept_defaults` を禁止。
3. **1 問 1 答・Pre-Ask Lint**: オープン/一括質問を禁止。2〜4 個の排他的 MECE 選択肢、`Gains | Gives up`、`[file:line]` 根拠、`[Recommended]` と理由、既解決重複なしを検査。
4. **Clarity 停止条件**: 5 軸（`Goal/Boundaries/EdgeCases/NonGoals/Verification` 各 20）で Type-1 未解決 `0` かつ `Clarity >= 85`（高リスク `>= 95`）で収束。`accept_defaults` は Type-2 限定。
5. **EARS ＋ Negative GWT（False-Precision 防止）**: EARS（`WHEN/WHILE/WHERE/IF-THEN/SHALL`）の正常系だけでは完全性の錯覚を生む。Stage 2 の Pre-Mortem と **Negative Given/When/Then** を必須で対にする。

## 2. 適応深度と質問階層

| Clarity / リスク                               | `depth`            | 方針                                                     |
| ---------------------------------------------- | ------------------ | -------------------------------------------------------- |
| Clarity `>= 90`・ギャップ `0`（非 `impact-C`） | `skip`             | コード事実と既存ルールのみで即プラン化                   |
| Clarity `>= 65`・Type-1 `0`・ギャップ `<= 2`   | `fast_confirm`     | 1 ターン推奨デフォルト確認カード                         |
| 標準機能・境界あり                             | `standard_tree`    | Level 1→4 を 1 問 1 答（Type-2 は `accept_defaults` 可） |
| Type-1 `>= 2` / `impact-C` / Clarity `< 45`    | `deep_adversarial` | Type-1 全走査 ＋ Pre-Mortem ＋ §2.5 セキュリティ検査     |

階層: `L1: Architecture & Boundaries [Type-1]` → `L2: Behavior & Edge Cases` → `L3: Consistency & Compatibility (SSoT/4-Harness)` → `L4: Implementation & Tests (ACs/VERIFIED)`.

## 3. §2.5 Type-1 セキュリティ境界（`agent/rules/grill-interview.md` 準拠）

外部入力・権限・通信・I/O・永続状態に触れる変更は該当軸を **Type-1 質問** ＋ **必須 Negative Given/When/Then** で確定する。

| 軸                               | トリガー                | Type-1 質問焦点                                     | Negative Given/When/Then 例                                           |
| -------------------------------- | ----------------------- | --------------------------------------------------- | --------------------------------------------------------------------- |
| **Auth/AuthZ**                   | 認証・権限・多主体      | deny-default・主体分離・昇格拒否                    | Given 未認可主体, When 保護操作, Then 403 拒否・状態不変              |
| **Secrets**                      | 鍵・トークン・env・ログ | 秘匿注入・env 継承遮断・非出力                      | Given 秘匿 env, When 子プロセス/ログ, Then argv/ログ/spec 非漏洩      |
| **SSRF/Egress**                  | HTTP・Webhook・URL      | allowlist・単一解決 IP pin・IMDS 拒否               | Given 私設 IP/169.254.169.254 転送, When 取得, Then 接続前拒否        |
| **Symlink/TOCTOU/Path**          | ファイル I/O・パス      | realpath+no-follow(`openat2`/`os.Root`)・FIFO 拒否  | Given symlink/dangling/FIFO, When `CONTEXT.md` 書込, Then fail-closed |
| **Untrusted-Data/Spec-Boundary** | 外部文・ログ・MCP       | 指示/データ分離・不可視 Unicode 除去・Trifecta 遮断 | Given 不可視タグ/注入指示, When 解析, Then 実行せず無害化             |
| **Least-Privilege/Sandbox**      | ツール・Hook・隔離      | 最小権限・決定的ゲート・Type-1 自動承認禁止         | Given 未承認 Type-1/許可外ツール, When 到達, Then ゲート停止          |

## 4. 4 段階ワークフロー

### Stage 0: Ambiguity & Codebase Pre-Scan

1. `trail ask` / `Grep` / `Read` で対象・呼出元・テスト・`.trail/learnings/` を読取専用回収。
2. 曖昧語・Type-1/§2.5 シグナル・XY 問題を検出し、`impact-scope.md` で `depth`/Clarity を確定し既解決を枝刈り。

### Stage 1: Risk-First 1-Question-at-a-Time Traversal

分岐（`parentId`+`triggerOption`）は不整合部分木を自動枝刈り。変更時は `revise` で依存子ノードを推移的リセットし矛盾を即時再確認する。

```markdown
### [Grill Q{N}] {タイトル}

- **Scope**: [Type-1 | Type-2] | **Level {1-4}** ({Category}) | **Evidence**: `[file:line]`
- [ ] **Option A** {概要}: Gains: {利点} | Gives up: {代償}
- [x] **Option B [Recommended]** {概要}: Gains: {利点} | Gives up: {代償}
      **推奨理由**: {規約・YAGNI・安全性根拠}
```

### Stage 2: Adversarial Pre-Mortem & Example Mapping

Phase 3 前に確定（`deep_adversarial` では必須）:

- **Pre-Mortem**: 最大失敗原因（確率×影響）・緩和策・決定論的検証コマンド。
- **§2.5 & Lethal Trifecta**: 該当全軸で正常系 EARS と対の **Negative Given/When/Then** を確定。
- **Non-Goals**: 非変更範囲（テスト弱体化禁止、既存契約維持等）。

### Stage 3: Dual Synthesis (`CONTEXT.md` + Expanded Mission Spec) & Sign-off

1. `expand_prompt`: Goal & `PreResolvedFact[]`（KV-cache 安定プレフィックス）、`D1..Dn`、Non-Goals、Pre-Mortem & EARS + Negative GWT、`VERIFIED` ルーブリックをコンパイル。
2. `synthesize_context`: `CONTEXT.md` を原子的永続化（symlink 上書き拒否）。Sign-off 後、`swarm-implement` / `swarm-loop` Phase 3 / `swarm-graph` Phase G3 へ引継ぐ。
