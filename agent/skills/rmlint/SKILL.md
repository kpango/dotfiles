---
name: rmlint
description: rmlint で重複・空ファイル・壊れたリンクを検出し、承認後に整理する。/rmlint {dir}。
---

# rmlint — 重複・不要ファイルの検出とクリーンアップ

`/rmlint {dir}` で指定ディレクトリを走査し、結果を人間に見せて**承認を得た分だけ**削除する。定期走査（systemd user timer）は検出のみで、削除はしない。

## 手順

1. 走査: `~/.claude/skills/rmlint/scripts/rmlint-scan.sh {dir}`（`{dir}` 省略時は `$HOME`）。
   - 非破壊。`/`・`/nix`・`/etc` などのシステムパスは拒否される。
   - 結果は `~/.local/state/rmlint/<時刻>/`（`latest` が最新）に `rmlint.json`・`rmlint.sh`・`summary.txt` として残る。
2. 報告: `rmlint.json` を読み、種類別（重複 / 空ファイル / 空ディレクトリ / 壊れたリンク）に件数・回収できる容量・上位の大きい重複グループを日本語で示す。
3. 承認: 削除対象を**グループ単位で 1 件ずつ**または種類ごとにユーザーへ確認する。以下は既定で提案から外す:
   - git 管理下（`.git` を含むリポジトリ内）、`.env`・秘密鍵・`~/.gnupg`・`pass` のストア
   - Nix の store・generation、起動中プロセスが開いているファイル
   - 「残す側」の判断が付かない重複（どちらが正本か不明なもの）
4. 実行: 承認が揃った後にのみ、次を実行する。
   - 確認用: `sh ~/.local/state/rmlint/latest/rmlint.sh -n`（dry run）
   - 削除: `sh ~/.local/state/rmlint/latest/rmlint.sh -d`（生成スクリプトは対話確認を省略するので、承認済みの走査結果に限る）
   - 一部のみ承認された場合は、`rmlint.sh` を直接走らせず、承認した path だけを個別に削除する。
5. 事後: 削除件数と回収容量を、実行コマンドと終了コードとともに報告する（推測で書かない）。

## 禁止事項

- ユーザーの承認なしの削除、`rmlint.sh` の自動実行（cron・timer を含む）
- 走査後に時間が経った結果（`rmlint.json` が古い）のまま実行すること。実行前に再走査するか、対象ファイルの存在・更新時刻を確認する
- `rm -rf` での一括削除

## 定期走査

`systemd/user/rmlint-scan.{service,timer}` が週 1 回、`$HOME` を走査して結果を state ディレクトリへ残す。有効化は `make rmlint/timer/install`（ホスト上のみ）。結果の確認と削除は、このスキルを手動で呼んで行う。
