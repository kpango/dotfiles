# 影響範囲分類 (impact-A/B/C)

デグレ risk の 3 段階 SoT。`code-reviewer` / `vald-reviewer` 重点指定、`swarm-loop` Phase 1 昇格、`grill-interview.md` 起動条件に使う（他所で再掲しない）。

## 分類と強制昇格 (Mandatory impact-C)

- **Mandatory `impact-C` 自動昇格（`+1` 行・新規 file 不問）**: 以下は diff 形状に関わらず無条件で **impact-C**:
  1. **Type-1 Security Boundary**（SoT: `grill-interview.md` §2.5）
  2. **`CONTEXT.md` の `D1..Dn` / Non-Goals / 公開契約**（API・schema）
  3. **共有 wiring / hooks / permissions / 並列排他**（`flock`・worktree）
- **双方向 Grill Gate**: `impact-C` と曖昧な `impact-B` は Write/Edit 前に `grill-interview.md`（`Skill(grill-interview)`）必須。

| 分類         | 定義                                  | 典型例                               |
| ------------ | ------------------------------------- | ------------------------------------ |
| **impact-A** | 新規 file / 葉領域のみ。既存参照なし  | 新規 file、未参照 package / symbol   |
| **impact-B** | 既存 code へ使用追加。既存 logic 不変 | 呼び出し追加、局所 wiring 追加       |
| **impact-C** | 既存 logic 変更・強制昇格該当         | 挙動変更、共有 path / signature 変更 |

- 判定単位は file でなく**変更 symbol**。混在・複数跨ぎは**最重（C > B > A）**を採る。

## 判定手順

### 完全判定（実装計画時 — 4 面伝播）

変更 symbol を列挙し 4 面で影響を展開して「symbol → 参照元・境界」表から分類:

1. **Callers/Symbols**: `trail callers <symbol> --depth 2` / `trail ask` / `trail grep`（未 index のみ `grep`）
2. **Deps/Interfaces**: 公開 API・schema・lockfile・import
3. **Config/Wiring/Hooks**: `Makefile*`・`settings*.json`・`systemd/`・rules/skills/hooks
4. **Docs/`CONTEXT.md`/Tests**: `D1..Dn`・Non-Goals・対応テスト

### 簡易判定（diff のみ — レビュー時）

強制昇格非該当のみ `--stat` と diff から機械判定（不明は安全側 **impact-C**）:

| diff の状態（強制昇格非該当）                    | 分類     |
| ------------------------------------------------ | -------- |
| 新規 file のみ（既存変更行 0）                   | impact-A |
| 既存 file への追加のみ（削除行 0・既存本体不変） | impact-B |
| 既存行の変更・削除あり、または強制昇格該当       | impact-C |

## レビュー・Checker 運用

- `code-reviewer` / `vald-reviewer` に分類結果を渡し、`impact-C` を `CONTEXT.md`（`D1..Dn`/Non-Goals）と `correctness` / `test-adversarial` / `security` 観点の重点対象に指定する。
- `swarm-implement` Checker には仕様・diff・分類のみ渡し、**Maker の自己評価・スコアは渡さない**（独立性維持）。
