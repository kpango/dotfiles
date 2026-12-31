# CONTEXT — nix/modules/home/dotfiles/（dotfiles配置）

## 1. ドメイン用語集 (Domain Glossary)

- **単純ミラー (plain mirror)**: `home.file."<path>".source = "${dotfilesPath}/..."` のように、repo 内に実体があるファイル/ディレクトリをそのまま指すだけの `home.file` エントリ。`mirrors.nix` が一元定義し、`shared.nix` / `linux.nix` が `home.file` で配置し、ホストとイメージの双方へ同じ配置を供給する（Make 固有挙動が必要なものだけ DOTFILES_MAP に残す）。
- **Nix派生値エントリ (Nix-derived-value entry)**: `.text`/`builtins.replaceStrings` 等で Nix のビルド成果物（store path、パッケージ derivation の出力等）を埋め込む `home.file` エントリ。例: `darwin.nix` の `.gnupg/gpg-agent.conf`（`pinentry-tmux-darwin` ラッパーの store path を埋め込む）。Make の `ln -sfvn` では再現できないため、Nix 管理のまま残す。
- **DOTFILES_MAP**: `Makefile.d/install.mk` が定義する、repo 内パス → `$HOME` 配下パスの対応表（約90エントリ）。`dotfiles/install` ターゲットが `ln -sfvn` で一括展開する。`claude/install`/`pi/install`/`agy/install`/`hermes/install` は全てこれを前提条件に持つ。
- **tmux-pane-info**: `tmux.conf.d/tmux-pane-info` の stdlib のみの Go モジュール。`shared.nix` の `buildGoModule` がホスト・dev image 向けにビルドし、`~/.zcache/tmux-pane-info` を home.file で配置する（Make の `tmux/go/install` は NIX_MANAGED=1 でスキップ）。
- **ライブ checkout (live checkout)**: `${homeDirectory}/${settings.dotfilesRelPath}`（例: `$HOME/go/src/github.com/kpango/dotfiles`）。編集可能な実際の git working tree。`nix-update.nix` の `flakeDir` が既に使っている規約で、`dotfilesPath`（flake の `path:..` input、評価のたびに Nix store へコピーされる不変スナップショット）とは別物。

## 2. システム不変条件 (System Invariants)

- **Invariant-1**: Make 固有の挙動が必要な配置（エージェントハーネスの設定本体、docker 設定）は `Makefile.d/install.mk` が担当する。それ以外の単純ミラー（Makefile/ZSH 関連、ホストの `~/.local/bin`、Linux の systemd user unit と gpg-agent.conf を含む）は `modules/home/dotfiles/mirrors.nix` に一元定義し、`shared.nix` / `linux.nix` が `home.file` で配置する。`Makefile.d/install.mk` は `NIX_MANAGED=1` で `NIX_PLAIN_MIRRORS` をスキップする。dev コンテナは `isContainer` で `localBin` を除外し、Darwin は `isLinux=false` で Linux 専用分を除外、Darwin の Nix 派生値 `gpg-agent.conf` は `darwin.nix` が担当する。ホストとイメージは同じ `modules/home` 評価結果を共有する。
- **Invariant-2**: `home.activation` から make を呼ぶスクリプトは、実行前に `id -u` が 0 でないことを検証するガードを持つ。nix-darwin/home-manager の標準統合は home-manager activation を対象ユーザーの文脈で実行するが（実測済み）、このガードは前提が崩れた場合に黙って実行せずエラー停止するための防御。
- **Invariant-3**: `modules/nixos/desktop/hyprland.nix` と `linux.nix` が `desktop/` の実体を読む。旧 `arch/install` 経路（ARCH_*_MAP）は 2026-12-11 に撤去済みで、Make 側との重複は存在しない。

## 3. 責務境界と入出力規約 (Boundary & Contracts)

- **許可される依存方向**: `nix/modules/home/dotfiles/*.nix` の `home.activation` → `Makefile.d/install.mk` の既存 install ターゲット（`ROOTDIR` にライブ checkout パスを渡す）。逆方向（Makefile が Nix の評価結果を参照する）は発生しない。
- **エラー処理規約**: home.activation スクリプトは `set -eu` 相当（home-manager のデフォルト activation runner の挙動）。make 呼び出しが失敗すれば activation 全体が失敗する。これは意図的（Q3: sudo 資格情報キャッシュへの依存を明示的に許容し、失敗時は隠蔽せず表面化させる）。

## 4. 既知の制約と非目標 (Constraints & Non-Goals)

- **制約**: `home.activation` からの make 呼び出しは、`nix/switch` 実行時の対話的 sudo 認証のキャッシュに依存する。キャッシュが切れていると activation 中に sudo の対話プロンプトが発生し得る（許容済みトレードオフ）。
- **制約**: `make nix/test/eval` は全ホストで通る。実機の Home Manager activation は x1/p1 で確認済み（2027-01-01: 旧 Make ディレクトリ symlink 5 本で `checkLinkTargets` が失敗、NixOS generation 自体は適用済み）。g2/tr/proart は未検証。
- **制約**: Home Manager の `checkLinkTargets` は、旧 `make dotfiles/install` が作ったディレクトリ symlink を引き継げない（symlink は backup 対象外、`cmp -s` はディレクトリで失敗し `.hm-bak` は残らない）。該当 5 本は activation を自動変更せず、`nix/scripts/recover-legacy-mirrors.sh` で人が明示的に退避する。回帰は `make nix/test/mirror`（pinned Home Manager の checker のみ実行、activation はしない）。
- **Non-Goals**: `darwin.nix` の `.gnupg/gpg-agent.conf`（Nix 派生値）を Make 側へ移行することはしない。`ARCH_LINK_MAP`/`ARCH_SUDO_*` 系の Make 経路への統合もしない（Invariant-3）。
