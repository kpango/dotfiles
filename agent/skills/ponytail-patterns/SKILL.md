---
name: ponytail-patterns
description: 7-step anti-overengineering ladder & minimal code (YAGNI, stdlib).
allowed-tools: [Read, Grep, Glob, Bash, Edit, Write]
user-invocable: true
---

# ponytail-patterns — 過剰設計防止7段階ラダーと安全な最小コード規範

「最も優れたコードは書かれなかったコード」に基づき、過剰抽象化・推測的汎用化・依存肥大・不要リファクタ（Scope Creep / AI Slop）を防ぎ、必要なロジックのみを最小・堅牢に実装する。

## 1. 7段階ロジックラダー (7-Step Logic Ladder)

Step 1 から順に検証し、上位段階で解ける場合は下位を選ばない。

| Step  | 段階                      | 問診                                             | 判定・原則                                                   |
| ----- | ------------------------- | ------------------------------------------------ | ------------------------------------------------------------ |
| **1** | **YAGNI**                 | この抽象化・設定・フックは今必要か？             | 現在の1ケースのみ解く。2例目まで共通化禁止（Rule of Three）  |
| **2** | **Codebase Reuse**        | 既存ヘルパー・型・正規表現が repo にないか？     | 新規作成前に `trail ask`/`Grep`/`Glob` で既存実装を再利用    |
| **3** | **Stdlib First**          | 言語標準ライブラリ5〜10行で書けないか？          | stdlib で足りる外部依存追加禁止。公式安定 API 優先           |
| **4** | **Platform Native**       | Linux/POSIX/systemd/ランタイム標準で済まないか？ | 独自ワーカーや監視より OS・POSIX パイプ・systemd を活用      |
| **5** | **Minimal Dependency**    | 導入済みの最小依存で足りないか？                 | 推移的依存が多い重量級ライブラリ禁止。依存木・保守性を評価   |
| **6** | **Minimal Expression**    | 50行のパターンより1〜5行で直接書けないか？       | 不要な中間層・1回限りの private 分割を排し認知ジャンプ最小化 |
| **7** | **Surgical Minimal Diff** | 目的達成の最小差分か？                           | 無関係な「ついでリファクタ」・改名・整形禁止。変更行数最小化 |

## 2. 安全と品質の防壁 (4 Safety Invariants & Anti-Slop Guard)

**最小主義は Code Golf ではない。** 以下の4大不変条件は行数削減のために絶対妥協しない:

1. **境界値・事前条件検証 (Bounds / Nil)**: 引数・nil/null・配列境界・ファイル存在・外部境界入力の検証を省略しない。
2. **エラー伝播と明示処理 (No Error Ignore / Vald Law 5)**: Go の `_ = err`、TS/Python の空 `catch {}`/`except: pass` を禁止し文脈付きで伝播・処理する。
3. **セキュリティと Vald Laws 1〜5**: シェルインジェクション・パストラバーサル・秘匿ハードコード禁止。`vdaas/vald` では Vald Laws 1〜5（生成物編集禁止、`make` 経由、生 `panic` 禁止、`main` 外 `log.Fatal` 禁止、エラー破棄禁止）を死守。
4. **型・メモリ安全性 (Type & Memory Safety)**: 安易な `any`、根拠なき `unsafe`、未検証バッファ操作を禁止。

**Anti-Slop / Readability-Refactor Guard**: 依頼外の「可読性リファクタ」は複雑度を上げ Maintainability Index を劣化させやすい。要件外ラッパー・推測的ヘルパー生成・不要依存追加を却下する。

## 3. 言語別 Stdlib-First 対照表

| Language             | Anti-Pattern                                                   | Stdlib / Native First                                                                                                                   |
| -------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Go**               | 1実装の先回り interface、外部 util 乱用、過剰エラー階層        | `io.Reader`/`io.Writer` + 具象型、`slices`/`maps`/`cmp`、`os.Root`（`>=1.25.12`/`>=1.26.5` CVE-2026-39822 修正済）、Table-driven tests  |
| **Rust**             | 小処理への巨大クレート、複雑な Trait Tower、雑な `unwrap()`    | Rust 2024 stdlib（`std::fs`, `std::path::Path`, `std::collections`）、`match`/`if let`、`serde`/`thiserror` 等最小依存                  |
| **C++**              | 多段継承・Abstract Factory・無意味 Pimpl、不要 Boost           | C++17/20/23 stdlib（`std::string_view`/`std::filesystem` [C++17], `std::span` [C++20], `std::expected` [C++23]）、RAII + プレーン構造体 |
| **Python**           | 小スクリプトへのメタクラス・DI コンテナ、不要外部 HTTP/JSON    | `pathlib`, `dataclasses`, `json`, `subprocess`, `typing`、内包表記・ジェネレータ                                                        |
| **TS / Node / Bun**  | `lodash`/`moment`/`axios` 漫然導入、無状態クラス、難読型パズル | 組み込み `Array`/`Object.entries`、Web `fetch`、`node:test`、`Bun.file`/`Bun.spawn`、プレーン型 + 純粋関数                              |
| **Shell (Bash/Zsh)** | 1行コマンド処理への大スクリプト、UUOC、未クォート展開          | `set -euo pipefail`、パラメータ展開（`${var:-default}`, `${var%/*}`）、変数ダブルクォート                                               |

## 4. Review Checklist

- [ ] **YAGNI**: 未使用の引数・オプション・関数・将来フックがないか？
- [ ] **Reusability**: 既存コードベースにある処理を車輪の再発明していないか？
- [ ] **Stdlib**: 標準ライブラリで書ける処理に外部パッケージを追加していないか？
- [ ] **Simplicity**: 5行で済む処理をデザインパターンや不要ラッパーで装飾していないか？
- [ ] **Diff Quality (Subtract-Before-Add / Unslop)**: 依頼外リファクタ・整形・冗長 docstring・未使用 compat シムがないか？
- [ ] **Safety Guarantee**: 行数削減のためにエラー処理・入力検証・型/メモリ安全性を削っていないか？
