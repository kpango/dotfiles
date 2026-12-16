---
name: swarm-evolve
description: Skill自己進化(§5)。訂正パターン検出し差分起案。/swarm-evolve・GATE起動。適用は人間承認必須。
allowed-tools: [Read, Grep, Glob, Bash, Write, Edit, Agent, Skill, SendMessage]
user-invocable: true
disable-model-invocation: false
---

# swarm-evolve — 人間承認必須のメタ進化ループ

開始前に `~/.claude/skills/_swarm-common/load.sh core --once` で共通要約を読む（SWARM.md 全文は読まない。必要節のみ CORE.md の行範囲で `offset`/`limit` Read。圧縮後は `--force`）。
Drafter → Checker → **人間承認（省略不可）** → 適用の 4 段階を踏み、Maker/Checker の verifier 独立性原則（SWARM.md §2）を流用する。

## 自動呼び出し時の範囲（`swarm-loop` Phase 5 GATE）

`disable-model-invocation: false` は `swarm-loop` Phase 5 GATE からの内部呼び出しを許す設定（`swarm-memory-sync` と同理由）。**Step 1〜3 と Step 4（Checker 合格分の人間提示のみ）は自動実行可**だが、Step 5（適用）は経路を問わず人間の個別承認後のみ実行する。証拠 0 件・提案 0 件・Checker 全却下はいずれも非ブロッキングでスキップし、release-gate 提示を妨げない。

**階層投資の指針**: Drafter 品質はモデル階級に対し飽和しやすい（arXiv:2605.30621）ため、予算配分は実行層（`swarm-implement`）を優先する。ただし Checker の階層差（SWARM.md §2）は弱めない。

## 手順

### 1. 証拠収集（機械的、解釈しない）

```bash
~/.claude/skills/swarm-evolve/scripts/collect-evidence.sh <repo-root> [days=30]
```

軌跡ログ・hook rejection ログ（`evolve-log.jsonl`）・`fable-spot-log.jsonl`（スポット発火集計）・`write-scope-log.jsonl`（grant/deny 集計）・直近 20 件の `SKILL.md` 変更履歴を機械集計する。パターン判定はしない。

### 2. Drafter（`model: High` / Pi: `@good`）

証拠一式から、同一の根本原因・訂正カテゴリが **2 回以上**反復したパターンのみを起案する（単発事象や一般論のベストプラクティスは禁止）。

**厳守フォーマット（`extract-checker-input.sh` 契約）**: 各提案は `## 提案 N: <要約>` 見出し配下に、インデントなしのトップレベル太字箇条書きで必須 3 キーと `diff` フェンスを記述する:

- `- **pattern**:` 反復している事象の具体記述（Checker 抽出時に機械除去）
- `- **evidence**:` 該当する軌跡ログ行・各種 jsonl 集計エントリの verbatim 引用
- `- **target**:` 変更対象ファイル（`SKILL.md` / `hooks/*.sh` / `SWARM.md` 等）
- `- **diff_type**:` `docs-only`（許可範囲・状態機械・閾値を変えない説明修正）| `behavioral`（禁止事項・allowed-tools・閾値・状態遷移の変更）| `prune`（既存ルール・引用の削除または弱体化）
- `- **category**:` 仮説分類（1 提案 = 1 カテゴリ、混在時は分割）— `A` Domain Learning（`.trail/`）/ `B` Skill Refinement（`agent/skills/`）/ `C` Harness/Routing/Context Config（`agent/harnesses/`・`agent/models/`・hooks・extensions）。`target` 導出と不一致や対象外は `harness2-offline.py` が棄却する。**注意**: `extract-checker-input.sh` は `- **evidence**` / `- **target**` / `- **diff_type**` と ` ```diff ` ブロックのみを通過させ、`- **pattern**`・`- **category**` ほか全トップレベル箇条書きを機械的に落とす（`- **evidence**` または ` ```diff ` 欠落時は警告を出し Checker 入力が不完全になる）
- 提案差分は必ず ` ```diff ` コードブロック（unified diff 形式）で記述する

**提出前チェック**:

- **逐語自己検査**: 差分が証拠に無い許可範囲・閾値・回数・件数を捏造していないか確認し、不確実な箇所は削るかスコープを狭める。
- **Phantom Guardrails 監査（`prune`）**: 対象ファイルの既存ルールが明示引用する軌跡/rejection/実験根拠が証拠一式に実在しない場合、削除または「根拠不明」への弱体化を `diff_type: prune` で提案してよい（add-only の肥大化防止）。
- 出力を `~/.claude/session-data/swarm/evolve-proposals/<日付>-draft.md` に Write する（再提示抑制のため `/tmp/` に置かない）。

### 3. Checker（`model: XHigh` / Pi: `@review`、独立コンテキスト）

**Drafter の理由づけを渡さない。** 入力は手で編集せず、必ず機械抽出の出力をそのまま渡す:

```bash
~/.claude/skills/swarm-evolve/scripts/extract-checker-input.sh <draft.md> <提案見出しの部分文字列>
```

反証指向で提案ごとに判定し、`~/.claude/session-data/swarm/evolve-proposals/<日付>-verdict.md` へ `approved: bool` と理由を出力する:

- 独立した 2 回以上の反復証拠があるか（同一事象の重複・言い換え水増しでないか）
- `diff_type: prune` 時は「根拠が実は実在する」反例を探し、不在を確認できた場合のみ承認する
- 差分が指摘パターンのみに限定され、`diff_type` 偽装（挙動変更の `docs-only` 化）が無いこと
- `new_string`/diff が証拠一式に無い数値・条件・確度表現を捏造していないか逐語比較する
- 既存原則（`SWARM.md`、Vald Law、`.hadolint.yaml` 等）と矛盾しないこと

### 4. 人間承認（省略不可・全提案が対象）

Checker 合格分のみ最小レビュー面（影響範囲と証拠差分）で人間に提示し、個別に 承認 / 却下 / 保留 を得る:

```markdown
## 提案 N: <pattern>

- 証拠: <軌跡ログ行 or jsonl 集計の引用、件数>
- 分類: docs-only | behavioral | prune
- 対象: <ファイル>
- 差分:
  <diff>
```

**`docs-only` でも人間承認なしに適用しない。** 分類は優先順位付けの情報であり免除条件ではない。

### 5. 適用（TOCTOU / Loopjacking 検証必須）

1. **承認差分の一致検証（Step 4 → 5）**: Edit 実行前に、対象ファイルの現在内容が Step 4 提示 diff のコンテキストと一致し、適用する差分が人間の承認済み diff と完全に同一であることを確認する（承認後の無断書き換え・スコープ拡張・ファイル状態変化によるすり替えを防止）。対象が承認後に変化していれば適用を中止し、最新差分で再承認を取る。
2. **Tier B grant**: 対象が保護パス（`write-scope-lib.sh` の `write_scope_is_protected` 該当）の場合、Edit の**直前**に単発 grant（TTL 300s、再試行時は都度再発行）を取得する:
   ```bash
   ~/.claude/skills/swarm-implement/scripts/budget-guard.sh --write-scope-grant <file-path>
   ```
   既知の限界: grant は誤編集防止インターロック＋`write-scope-log.jsonl` 監査証跡であり、人間承認の暗号学的証明ではない。
3. **適用後**: 通常の PostToolUse/Stop hook を通し、軌跡ログへ `日付 | swarm-evolve: <pattern> | - | applied | <対象と概要>` を追記する。一般化可能な発見があれば任意で `Skill(swarm-memory-sync)` を呼んでよい。却下・保留分は `~/.claude/session-data/swarm/evolve-proposals/` に残し、次回再提示しない。

## Harness² オフライン検証（任意、arXiv:2610.14224）

決定論サブセットのみ移植（Propose = Drafter、Probe = `harness2-offline.py` のクラスタリング・ツリー検証・Training/Held-Out 比較・bwrap sandbox 付き Security Monotonicity Gate、Compose = 合成 diff プレビューのみ）。常時ロード課金層（C1/C2/C4/C6）は **Net Token Budget <= 0** を満たすまで Checker へ渡さない。

```bash
collect-evidence.sh <repo-root> 30 --traces <変更対象のrepo相対path> > traces.jsonl &&
  python3 -I -B <dotfiles>/agent/scripts/evolve/harness2-offline.py --traces traces.jsonl --candidates cand.json --dry-run --json
```

`--dry-run` を外すと `EXPERIENCE.md` へ追記するため、人間承認後のみ外す（スクリプトは候補対象ファイルを一切編集せず、repo 内への `--compose-out`/`--out-dir` も拒否する）。

## 定期実行パターン（任意）

`/interval-loop 1d /swarm-evolve` — 収集・起案 cadence のみ自動化し、Step 4/5 の人間承認要件は変わらない。

## Handoff Contract

形式・規則・stats 記録: `~/.claude/skills/_swarm-common/load.sh handoff`（HANDOFF.md、正典）。`from: swarm-evolve`。
完了条件（`status: done` の定義）: 提案(差分起案)が出揃った。適用は Tier B grant 経路のまま（本契約は適用を代替しない）。

## 禁止事項

- 人間承認なしの SKILL.md / hooks / SWARM.md への適用（`docs-only` でも例外なし）
- Step 4 承認済み diff と異なる内容・変化後の対象への適用（TOCTOU / Loopjacking）
- 単発事象（証拠 1 件のみ）に基づく提案
- `extract-checker-input.sh` を通さず Drafter の理由づけを Checker へ手渡しすること
- 名前付き Agent が `idle_notification` のみ・出力欠落で停滞した際の再スポーン（`SendMessage` で再要求する）
- vald/dotfiles のプロダクトコード変更（運用ファイルのみ対象。コードは `swarm-implement`）
- 却下済み提案を理由を変えずに再提出すること
