---
name: swarm-release-gate
description: マージ/デプロイ最終ゲート(/swarm-release-gate・G5・「マージして」)。verify.sh＋人間承認必須。
allowed-tools: [Read, Write, Bash, Grep, Glob]
user-invocable: true
disable-model-invocation: false
---

# swarm-release-gate — 強制検証つき最終ゲート

開始前に `~/.claude/skills/_swarm-common/load.sh core --once` で共通要約を読む（SWARM.md 全文は読まない。必要節のみ CORE.md の行範囲で Read。圧縮後は `--force`）。

## 手順

1. **検証実行** — repo ルートで実行（`SWARM_VERIFY_REQUIRE_CLEAN=1` で未コミット変更を失敗化、`SWARM_VERIFY_TIMEOUT`=1800s / `SWARM_VERIFY_KILL_AFTER`=30s で調整可）:

   ```bash
   ~/.claude/skills/swarm-release-gate/scripts/verify.sh
   ```
   - **共通（fail-closed）**: git 整合性（`MERGE_HEAD` 等・未解決衝突・`git diff --check` / `--cached`・任意 clean-tree）＋シークレットスキャン（非 symlink、`.credentials.json`/`.env`/`*.pem`/`*.key`、PEM/AWS/GitHub/Anthropic/OpenAI/Slack/GCP キー）
   - **vald**: `make test/pkg`・`make test/internal`（Makefile 構造不可侵）
   - **wevox**: `make format/go/check`・`make vet`・`make proto/lint`・`make test`・`make lint`
   - **dotfiles**: JSON・hadolint（`.hadolint.yaml`）・zsh・`CORE.md` 同期（`refresh-index.sh --check`）・`shellcheck`（`agent/skills`）・`test-host-capabilities.sh`・**swarm 回帰テスト 14 本**・`trail check`（未導入時 SKIP）・Harness²（`agent/scripts/test-harness2-offline.sh`）
   - ログ先: `${XDG_RUNTIME_DIR}/swarm-verify[/<sid>]/run.XXXXXX/`（`0700`、`TMPDIR` フォールバック）。出力へ実パス・要約・失敗時サニタイズ済み末尾 40 行を返す。

2. **判定**:
   - `ALL CHECKS PASSED` 以外 → マージ禁止。失敗ログを添えて `swarm-implement` へ差し戻す。
   - 全パス → 要約（diff stat・影響範囲・検証結果・無関係変更の混入有無）を提示し**人間の最終承認を待つ**。自動検証は既知回帰に強いが新規失敗の予見力は乏しいため、`ALL CHECKS PASSED` を安全証明とせず初見ロジック・新規依存・既存パターン外の変更を明示する。

3. **承認後のみ**: `gh` で PR 作成または指定の統合を実行。force-push・protected branch 直接 push は security-gate が遮断（回避禁止）。

## 禁止事項

- 検証スキップ・失敗状態でのマージ/push、人間承認なしの統合、`verify.sh` を経ない「手元で通った」判断

## Handoff Contract

形式・規則・stats 記録: `~/.claude/skills/_swarm-common/load.sh handoff`（HANDOFF.md）。`from: swarm-release-gate`。
完了条件（`status: done`）: `verify.sh` 全パス（人間最終承認は変更しない）。

## Memory Protocol

共通手順: `~/.claude/skills/_swarm-common/load.sh memory`（MEMORY_PROTOCOL.md）。対象: `~/.claude/skill-memory/swarm-release-gate/MEMORY.md`。
固有観点: 頻出する `verify.sh` 失敗原因（診断補助のみ。**検証結果のキャッシュ・実行省略に使わない**）。
