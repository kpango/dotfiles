# CONTEXT — nix/ (パッケージバージョン管理)

## 1. ドメイン用語集 (Domain Glossary)

- **overlay**: `nix/overlays/default.nix` が返す overlay 関数のリスト。`flake.nix` の `mkPkgs`
  経由で NixOS (`mkNixosSystem`) / Darwin (`mkDarwinSystem`) 双方の `nixpkgs.pkgs` に適用される、
  唯一のパッケージ override 集約点。
- **builder 差し替え (builder override)**: `pkg.override { <buildXxxModule 引数名> = <別の buildXxxModule>; }`
  の形で、パッケージがコンパイルに使う Go/Rust 等のツールチェイン derivation を差し替えること。
  `pkg.overrideAttrs`(ビルド後の属性上書き)とは別の機構。

## 2. システム不変条件 (System Invariants)

- **Invariant-1**: `nix/modules/home/packages/{shared,darwin,linux}.nix` はパッケージの
  _利用_(`home.packages` への列挙)のみを行い、特定パッケージのバージョン/ハッシュのピン留めは
  行わない。バージョン管理が必要な override は必ず `nix/overlays/default.nix` に集約する。
- **Invariant-2**: `nix/overlays/default.nix` は `flake.nix` の `mkPkgs`(NixOS/Darwin 共通)からのみ
  適用される。OS 別の overlay ファイルを新設しない — Linux/macOS で同じパッケージ・同じバージョンを
  保証するための不変条件。
- **Invariant-3**: golangci-lint の builder は `go = final.go`(= `shared.nix` の `go` と
  同一 derivation)を明示的に束縛した builder を参照する
  (`nix/overlays/default.nix`: `buildGo127Module = prev.buildGoModule.override { go = final.go; };`)。
  `pkgs.go`(= このオーバーレイの `go` override)の bump は golangci-lint の rebuild を自動的に
  強制する。
  **注意**: `prev.buildGoModule` 単体(`.override { go = final.go; }` を伴わない形)は
  この不変条件を満たさない — nixpkgs の無印 `buildGoModule` は固定バージョンの builder への
  エイリアスであり、`pkgs.go` を自動的に参照する汎用ビルダーではない
  (2026-12-11 時点で `buildGoModule = buildGo127Module`, `go = go_1_27`)。`go` の pin overlay は
  2026-12-11 に削除済みで、`pkgs.go` は nixpkgs の既定に追従する。この結合を外す/固定バージョンの
  builder に戻す変更をする場合、本 Invariant-3 を更新すること。

## 3. 責務境界と入出力規約 (Boundary & Contracts)

- **許可される依存方向**: `nix/modules/home/packages/*.nix` → (パッケージ名を参照) →
  `nix/overlays/default.nix` が提供する override 済み `pkgs.<name>`。逆方向(overlay が
  `modules/home/packages/*.nix` の内容を参照する)は発生しない。
- **golangci-lint のバージョン**: nixpkgs の `package.nix` に追従する(overlay は builder の束縛のみ)。
  nixpkgs より新しい upstream タグが必要になった場合のみ `.overrideAttrs`(`version`/`src`/
  `vendorHash` と、`finalAttrs.version` を埋め込む `ldflags`/`meta.changelog`)を overlay に戻し、
  fakeHash → mismatch エラーから正しい hash を得る標準手順で更新する。

- **最新追従の運用**: `make mac/install`(`nix/setup`)と `nix-update` は、ビルド前に
  `nix flake update` で全 input を最新へ更新する。最新でビルドが失敗したら直前の `flake.lock`
  (last-known-good)へ戻して再ビルドする。固定したい場合は `NIX_PIN_LOCK=1`(make) /
  `NIX_UPDATE_PIN=1`(nix-update)。更新後の `flake.lock` 差分は確認してコミットする。
- **一時 workaround の管理**: nixpkgs 側の不具合を回避する overlay は、壊れている依存バージョンで
  ガードして自動で無効化される形にし、不要になった時点で削除する。2026-12-11 に `opencode` (node_modules hash) の overlay を削除した
  (locked nixpkgs で構造が変わりガードが常に偽)。`hadolint` (upstream prebuilt) は残す: cache には
  あるが、ガードは依存バージョンしか見ず Hydra の出力有無を見ないため、2026-12-09 の proart
  インストールで `nix eval` が通っても実ビルドが spdx で落ちた再発を防ぐ。`prmt` の `doCheck = false` は Hydra に出力が
  無い aarch64-darwin のみに限定している。再び壊れた場合は `nix eval` で `drvPath` と
  `nix path-info --store https://cache.nixos.org <outPath>` を確認してから overlay を足す。

## 4. 既知の制約と非目標 (Constraints & Non-Goals)

- **制約**: golangci-lint の builder を `pkgs.buildGoModule` に差し替えたことで、nixpkgs
  メンテナが検証していない go × golangci-lint の組み合わせになる。`pkgs.go` の bump 後にビルド/実行が
  壊れた場合は overlay 側で個別対処する。
- **Non-Goals**: golangci-lint 以外の Go 系ツール(`go-tools`, `gopls`, `delve`, `errcheck` 等)の
  builder 結合方式の変更は本節のスコープ外。必要になった場合は個別に検討する。
