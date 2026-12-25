# CONTEXT — Tailscale ACL の tag 化と一方向接続 (2026-12-21)

Grilling 面談 (grill-interview) の決定事項。対象: `tailscale/acl.hujson.tmpl`（実ポリシーは private な pass リポジトリの `tailscale-acl.hujson`）。
きっかけ: 「常時稼働マシンを Tailscale で遠隔操作する構成は、ネットワーク境界が無いと全端末が全端末に届く」という指摘。
ただし本リポジトリは sshd 無効・Tailscale SSH のみ（`nix/modules/nixos/network/ssh.nix`）なので、鍵認証・Discord・Finder 共有の項目は対象外。

## 決定事項

| #   | 決定                                                                                                                                                                                                   | 理由                                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | udm-pro には全端末（5 台 + iPad）から到達できる。udm-pro 自身は誰にも initiate しない                                                                                                                  | ユーザー回答 (2026-12-21)                                                                                                                                                                                                                                                           |
| D2  | 識別は 5 台 + udm-pro だけ tag 方式。`tag:mesh` = proart/tr/x1/p1/g2（双方向）、`tag:infra` = udm-pro。iPad・Mac・Android は tag を付けずユーザー所有のまま `autogroup:member` で表す（initiate のみ） | ユーザー回答 (tag 方式)。実装時の修正 (2026-12-21): SSH の `check` は送信元に tag を使えない (Tailscale 検証 API: `"check" action does not support tags in src`) ため、D6 を満たすには iPad 側を user で表す必要がある                                                              |
| D3  | 5 台は 3 サブネット (10.0.0.0/24, 10.0.1.0/29, 10.0.3.0/26) と exit node。iPad は 10.0.0.0/24, 10.0.3.0/26 と exit node のみ（10.0.1.0/29 = WAN2 機器側は不可）                                        | ユーザー回答 (選択肢 B)                                                                                                                                                                                                                                                             |
| D4  | Tailscale SSH は 5 台どうしと 5 台 → udm-pro を `accept`（D6 で iPad 発のみ `check` に修正）                                                                                                           | ユーザー回答 (選択肢 B)。5 台間の自動 SSH を止めないため                                                                                                                                                                                                                            |
| D5  | udm-pro への root SSH は `tag:mesh` のみ。iPad は udm-pro にネットワーク接続はできるが SSH は不可                                                                                                      | ユーザー回答 (選択肢 A)。UDM は root 運用 (`Makefile.d/unifi.mk:22`)                                                                                                                                                                                                                |
| D6  | iPad・Mac 発 (`autogroup:member`) → 5 台の SSH は `check`（`checkPeriod` 12h、Google の再認証）。5 台どうしは `accept` のまま                                                                          | ユーザー回答 (選択肢 A, 2026-12-21)。5 台は sudo がパスワードなし (`security.nix:17`) なので SSH できる = root。紛失しやすい端末にだけ MFA を要求する                                                                                                                               |
| D7  | Mac は iPad と同じ扱い（`autogroup:member`、initiate のみ、SSH は `check`）。`darwinConfigurations.mac` (`nix/flake.nix:217`) はあるが、2026-12-21 時点で tailnet に未登録                             | ユーザー回答 (選択肢 A)。最小権限で残す。端末一覧 (API) に Mac は無く、Android 2 台 (AF12, SM-X910) と iOS 1 台が `autogroup:member` に該当する                                                                                                                                     |
| D8  | 開発用ポート (3000・8000・8080・8443・9999) は tailscale0 限定で開ける。80・443・Steam・mosh は全インターフェースのまま                                                                                | ユーザー回答 (選択肢 A, 2026-12-21)。LAN 内の他端末やゲストから開発サーバーに届かせない。実装は `settings.network.firewall.tailnetTCPPorts`（`nix/core/settings/network.nix`）と `interfaces.tailscale0`（`nix/modules/nixos/network/firewall.nix`）、`invariants.nix` の assertion |
| D9  | tr だけ `--stateful-filtering=true`（`useRoutingFeatures` が server/both のホストで自動）。iPad・Mac → 5 台は全ポートでなく `22,80,443,3000,8000,8080,8443,9999,60000-61000` のみ                      | ユーザー回答 (選択肢 A, 2026-12-21)。tr は subnet router + exit node (udm-pro と同じ保護)。ホスト FW (D8) と ACL の二重の絞り。新サービスは ACL にポート追加が必要                                                                                                                  |

## 不変条件

- ACL は default-deny。initiate 方向の rule が無いことが一方向の保証（mesh→mobile、infra→任意の rule を作らない）。
- 5 台と udm-pro の rule は tag を明示する。`autogroup:self` は使わない（tag 付き端末に効かない）。ユーザー所有端末（iPad・Mac・Android）は `autogroup:member` で表すので、**ユーザー所有の端末を tag 付きの端末と同じ tailnet に増やすと、そのまま `autogroup:member` の権限を持つ**。
- `tests` / `sshTests` は保存時に Tailscale が評価する。決定を変えるときは rule と test を同時に直す。

## Non-Goals

- Nix 側のホスト設定の変更（`--ssh` 等は既存。tag は管理画面で付与する）。
- iPad・Mac の tag 化（SSH の `check` と両立しない）。
- 5 台どうしの SSH への `check`、DLP、承認ゲートなど Tailscale 外の対策。
- tr / udm-pro の exit node・経路広告の廃止。

## Given / When / Then

`tests` / `sshTests` はユーザー所有側 (autogroup:member) を送信元にできないので、テンプレートには tag 側だけを置く。ユーザー所有側は、適用前に自分のログイン名を送信元にした一時コピーを Tailscale の検証 API (`POST /tailnet/-/acl/validate`) に通して確認した（2026-12-21、結果 `{}`）。

- Given tag:mesh / When 10.0.1.2:443 / Then accept（D3）
- Given tag:infra / When tag:mesh:22 / Then deny（udm-pro は initiate しない）
- Given tag:mesh / When SSH to tag:infra as root / Then accept（D5）
- Given tag:mesh / When SSH to tag:mesh as kpango / Then accept、root は deny
- Given ユーザー所有端末 / When 10.0.1.2:443 / Then deny（D3）
- Given ユーザー所有端末 / When tag:mesh:5432, 2375, 6443 / Then deny（D9）
- Given ユーザー所有端末 / When SSH to tag:infra as root or kpango / Then deny（D5）
- Given ユーザー所有端末 / When SSH to tag:mesh as kpango / Then check（accept ではない。D6）
- 一方向: tag:mesh → ユーザー所有端末の rule は無い（default-deny）

## 移行手順（tag 付与前に最終形を貼ると、tag 付き端末が切れる恐れがある）

`autogroup:member` が tag 付き端末を含むかは公式ドキュメントで確認できていない。常に旧ルールを残した状態から進める。

1. 完了 (2026-12-21): 現行 ACL をバックアップ（`~/.local/state/tailscale-acl/acl-20261221-035936.hujson`）。
2. 完了 (2026-12-21): API で段階版を適用。現行の全許可 (`*` → `*:*`) と SSH ルールを残し、`tagOwners`・`nodeAttrs`・新しい `acls`/`ssh`・`autoApprovers` の tag を追加した。適用後に再取得した内容は送信内容と一致 (適用したものは `~/.local/state/tailscale-acl/acl-stage2-applied-*.json`)。
3. 完了 (2026-12-21): API (`POST /device/{id}/tags`) で tag を付けた。proart・tr・x1・p1・g2 → `tag:mesh`、udm-pro → `tag:infra`。tr は自分の操作元なので最後。iPad・Mac・Android は触っていない。
4. 完了 (2026-12-21): 疎通を確認。tr → proart・x1・p1 (SSH accept)、tr → udm-pro (root SSH)、proart → x1 (SSH)、proart → udm-pro の https (200)。udm-pro → proart は timeout (遮断)、mesh → iPad・Android は ACL で落ちる (20 秒、許可された閉ポートは 2 秒で refused)。
5. 完了 (2026-12-21): 旧ルール（全許可と `autogroup:self` の SSH）を外し、`acl.hujson.tmpl` の内容を API で適用した（適用前の `~/.local/state/tailscale-acl/acl-pre-final-*.json`、適用後の `acl-final-applied-*.json`）。pass リポジトリの `tailscale-acl.hujson` は未更新。

- 戻し方: バックアップの ACL を貼り直す。tag は user で再認証すると外れる（`tailscale login --force-reauth`）。

## 適用後の実態（2026-12-21）

- **Nix の反映**: proart・x1・p1 に反映済み（各ホストの自分のコミットから一時 worktree を作り、パッチ (ssh.nix、firewall.nix、network.nix、invariants.nix) を当ててビルド → `nix-env --set` → `switch-to-configuration switch`。ホストの作業ツリーと `flake.lock` は触っていない）。proart・x1・p1 の HEAD は互いに異なり、ローカルの履歴とも一致しない。
- **g2**: オフラインのため Nix は未反映（tag は付与済み）。オンラインになったら同じ手順で反映する。
- **tr**: 実機は Arch（NixOS ではない）。Nix の tr 設定は評価のみで、tr には反映できない。`tailscale set --stateful-filtering=true` を tr の root で実行する必要がある。
- **tr の経路**: tag 化後、承認済みの経路から `10.0.3.0/26` と `10.0.1.0/29` が外れた（`autoApprovers` が `tag:infra` のみのため）。udm-pro が両方を広告・承認済みなので到達性は維持される。tr は `10.0.0.0/24` と exit node のみ。
- **g2 の経路**: g2 が `10.0.0.0/24` を広告している（承認済み）。意図は未確認。

## 管理画面で確認する項目（リポジトリから検証できない）

ACL・tag・Nix 設定の外にある項目。移行手順 5 のあとにまとめて確認する。

- **Google アカウント**: 全端末が Google ログインで入っている。`tagOwners` は `autogroup:admin` なので、このアカウントの乗っ取りは tailnet 全体の乗っ取りになる。passkey などの 2 段階認証を有効にする。
- **Device approval**: 新規端末の承認制（公式ドキュメント上、全プランで利用可能）。有効にすると、承認前の端末は送受信できない。既存端末の再認証への影響は公式ドキュメントに記載がない。
- **経路と exit node の承認**: tr と udm-pro の `10.0.0.0/24`・`10.0.1.0/29`・`10.0.3.0/26` と exit node が tag 付け後も承認済みか。`autoApprovers` は広告時にだけ働く。
- **DNS**: 管理画面のネームサーバーが NextDNS プロファイル `21553f` か。NextDNS の allowlist に `api.tailscale.com`・`controlplane.tailscale.com`・`login.tailscale.com` があるか（`unifi/CONTEXT.md` の Inv-6）。
- **iPad・Mac**: 接続を受けない運用なので、アプリに Shields Up（受信遮断。CLI の `--shields-up` は「発信のみの個人端末向け」）があれば有効にする。
- **Tailnet Lock**: 未検証のため今回は対象外。導入する場合は、署名ノードの運用と udm-pro への影響を先に調べる。

## Watch out

- 手順 5 以降、tag 付きでもユーザー所有 (`autogroup:member`) でもない端末（auth key で入れた端末など）は一切つながらない。
- ユーザー所有端末は鍵が既定の期限（180 日）で切れる。tag 付きの 6 台は `noexpiry`。
- tag 付けでキー期限の設定は変わらないので、`nodeAttrs` の `noexpiry` は tag に付け替えて残している。
- `tr` と `udm-pro` はどちらも 10.0.0.0/24 を広告する（冗長構成）。udm-pro は `--accept-routes=false`。
