---
name: unifi-api
description: Query/configure UniFi devices, sites, clients, WiFi, firewall via API.
---

# UniFi Network & Site Manager API Reference (v10.6+ / 11.x)

- Network Integration API (`v10.6.106+` / `11.x`): `https://developer.ui.com/network/` (`11.0.83+`/`11.0.103+` mandates PostgreSQL + Zone-Based Firewall; legacy `rest/firewallrule` deprecated; `10.6` is final USG/standalone release).
- Site Manager API (`v1.0.0`): `https://developer.ui.com/site-manager/v1.0.0/`. Complex UDM/switch diagnostics may delegate to `unifi-expert`.

## API Surfaces

| Surface                | Base URL                                                                         | Auth                    | When                                         |
| ---------------------- | -------------------------------------------------------------------------------- | ----------------------- | -------------------------------------------- |
| **Local Console**      | `https://{consoleIP}/proxy/network/integration`                                  | `X-API-KEY`             | Local access; default `10.0.0.1`             |
| **Cloud Connector**    | `https://api.ui.com/v1/connector/consoles/{consoleId}/proxy/network/integration` | `X-API-KEY`             | Remote (`consoleId` from `unifi.ui.com` URL) |
| **Classic Controller** | `https://{consoleIP}/api/s/{site}`                                               | Cookie + `X-Csrf-Token` | Features absent from Official v1             |

API key: `unifi.ui.com` -> Settings -> API Keys (local: `pass show unifi-api`). `jq` required.

## Hardened Auth, TLS & Cookie Hygiene

1. **TLS**: Use `--cacert "$UNIFI_CA"` or `--pinnedpubkey "sha256//<hash>"` (`CURLOPT_PINNEDPUBLICKEY`). Use `-k` **only** as local break-glass after verifying console IP.
2. **No `argv` secret leaks**: Never pass `X-API-KEY` or passwords via `-H`/`-d` (`ps`/`/proc/<pid>/cmdline` exposure). Pipe headers via `curl -sS -K -` stdin config and login JSON via `--data-binary @-`.
3. **Ephemeral cookies**: Never use a fixed shared cookie path; allocate a `0600` temp file with `trap` cleanup.

```bash
BASE="https://10.0.0.1/proxy/network/integration/v1"
unifi_get() {
  printf 'header = "X-API-KEY: %s"\nheader = "Accept: application/json"\n' \
    "$(pass show unifi-api)" | curl -sS --cacert "$UNIFI_CA" -K - "$BASE$1"
}
SITE=$(unifi_get "/sites" | jq -r '.data[0].id')
DEV_ID=$(unifi_get "/sites/$SITE/devices" | jq -r '.data[] | select(.name | test("XG")) | .id' | head -1)

# Device RESTART / PoE POWER_CYCLE
printf 'header = "X-API-KEY: %s"\nheader = "Content-Type: application/json"\n' "$(pass show unifi-api)" \
  | curl -sS --cacert "$UNIFI_CA" -K - -X POST "$BASE/sites/$SITE/devices/$DEV_ID/interfaces/ports/7/actions" \
    -d '{"action":"POWER_CYCLE"}'

# Classic Controller (0600 cookie jar + stdin login payload)
COOKIE=$(mktemp) && chmod 600 "$COOKIE"
trap 'rm -f "$COOKIE"' EXIT INT TERM
jq -nc --arg u "$UNIFI_USER" --arg p "$(pass show unifi-mgmt)" '{username:$u,password:$p}' \
  | curl -sS --cacert "$UNIFI_CA" -c "$COOKIE" -H "Content-Type: application/json" \
    --data-binary @- "https://10.0.0.1/api/auth/login" >/dev/null
CSRF=$(awk '/csrf/{print $NF}' "$COOKIE")
printf 'header = "X-Csrf-Token: %s"\n' "$CSRF" \
  | curl -sS --cacert "$UNIFI_CA" -b "$COOKIE" -K - "https://10.0.0.1/api/s/default/stat/device"
```

## Pagination, Filtering & Errors

- Lists: `?offset=N&limit=N&filter=...` (`AND`/`OR`/`NOT`); envelope `{"offset":0,"limit":25,"count":10,"totalCount":42,"data":[...]}` — check `totalCount` vs `count`.
- Errors: `200/201` OK | `400` bad body | `401` invalid key / expired cookie | `403` scope | `404` missing | `429` rate limit | `500` controller error (`requestId`).

## Endpoint Reference

Official v1 paths relative to `$BASE` (`/proxy/network/integration/v1`, `{s}` = `/sites/{siteId}`):

| Domain                       | Endpoints                                                                                                                                                                                                                                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **App / Sites**              | `GET /info`, `GET /sites`, `GET /countries`, `GET /pending-devices`                                                                                                                                                                                                                                     |
| **Devices**                  | `GET/POST {s}/devices`, `GET/DELETE {s}/devices/{id}`, `GET {s}/devices/{id}/statistics/latest`, `GET {s}/device-tags`, `POST {s}/devices/{id}/actions` (`RESTART`), `POST {s}/devices/{id}/interfaces/ports/{idx}/actions` (`POWER_CYCLE`)                                                             |
| **Clients**                  | `GET {s}/clients`, `GET {s}/clients/{id}`, `POST {s}/clients/{id}/actions` (`AUTHORIZE_GUEST_ACCESS`, `UNAUTHORIZE_GUEST_ACCESS`)                                                                                                                                                                       |
| **Networks / WiFi**          | `GET/POST {s}/networks`, `GET/PUT/DELETE {s}/networks/{id}`, `GET {s}/networks/{id}/references`, `GET/POST {s}/wifi/broadcasts`, `GET/PUT/DELETE {s}/wifi/broadcasts/{id}`, `GET {s}/wans`                                                                                                              |
| **Firewall (ZBF) / ACL**     | `GET/POST {s}/firewall/policies`, `GET/PUT {s}/firewall/policies/ordering`, `GET/PUT/PATCH/DELETE {s}/firewall/policies/{id}`, `GET/POST {s}/firewall/zones`, `GET/PUT/DELETE {s}/firewall/zones/{id}`, `GET/POST {s}/acl-rules`, `GET/PUT/DELETE {s}/acl-rules/{id}`, `GET/PUT {s}/acl-rules/ordering` |
| **DNS / VPN / Switch / DPI** | `GET/POST {s}/dns/policies`, `GET/POST/DELETE {s}/hotspot/vouchers`, `GET {s}/vpn/{servers,site-to-site-tunnels}`, `GET {s}/switching/{lags,mc-lag-domains,switch-stacks}`, `GET {s}/radius/profiles`, `GET {s}/traffic-matching-lists`, `GET /dpi/{applications,categories}`                           |

**Classic** (`https://10.0.0.1/api/s/default`): `GET /stat/{device,sta,alluser,rogueap}`, `GET/PUT /rest/wlanconf[/{id}]`, `GET /rest/networkconf`, `POST /cmd/devmgr` (`set-locate`), `POST /cmd/stamgr` (`block-sta`, reconnect). Avoid deprecated `rest/firewallrule` under ZBF.

## SSH Access to Console & Managed Devices

- Resolve dynamic Tailscale console IP fresh via `tailscale status`; prefer `~/.ssh/config` aliases for password-auth APs/switches. Credentials live in `pass` (check project memory for entry names).
- **Never** interpolate `pass show` in SSH command strings. Use a local `0700` `SSH_ASKPASS` script (isolated temp file + `trap`):

```bash
ASKPASS=$(mktemp) && chmod 700 "$ASKPASS"
trap 'rm -f "$ASKPASS"' EXIT INT TERM
cat > "$ASKPASS" << 'EOF'
#!/bin/sh
pass show <your-mgmt-password-entry>
EOF
SSH_ASKPASS="$ASKPASS" SSH_ASKPASS_REQUIRE=force \
  ssh -o PreferredAuthentications=password -o PubkeyAuthentication=no <ap-alias> 'uptime' < /dev/null
```

## Package Safety — Never Run `apt upgrade` on UniFi OS

UniFi OS (Debian trixie + `/etc/apt/sources.list.d/ubiquiti.list`) ships custom vendor builds (`iptables`/`libxtables12`/`libip4tc2`/`libip6tc2` with `dpi128`/`dyn_random`/`geoip`/`ubnt_mark`, `frr`/`/usr/sbin/zebra`, `dnsmasq`, `openvpn`, `ppp`, `keepalived`, `lldpd`, `miniupnpd`, `wireguard-tools`, `xl2tpd`, `xtables-addons-common`, `iproute2`) with higher Debian versions. Plain `apt upgrade`/`apt dist-upgrade` silently replaces them:

1. **ABI split**: Replacing `iptables`/`libxtables.so.12` while leaving vendor `.so` modules under `/usr/lib/aarch64-linux-gnu/xtables/` (or vice versa) causes `iptables-restore` **SIGSEGV (exit 139)** on TCPMSS/GeoIP -> persistent `GatewayConfigurationError` and truncated GeoIP lists.
2. **Full replacement**: Overwriting `frr`/`libyang2` removes `/usr/sbin/zebra` -> OSPF config-apply rollback.

- **Diagnose**: `dpkg -V <pkg>` (`/var/lib/dpkg/info/<pkg>.md5sums`), `grep -B2 -A2 <pkg> /var/log/apt/history.log`, `apt-cache policy <pkg>`.
- **Remediate**: Check existing `/data/` or `/etc/apt/preferences.d/` tooling first; restore drifted files from read-only firmware layer `/mnt/.rofs/...` and repackage for `dpkg`. Never use ad-hoc `Pin-Priority: -10` (starves `apt` of vendor candidates too).

## NIC & Driver Safety — Never Run Live `ethtool -G/-C/-K` on `al_eth`

UDM Pro (`4.19.152-ui-alpine`) uses Annapurna Labs `al_eth` (`eth8`/`eth9`/`eth10`; `eth9` is bridge slave for `br0` + VLANs `eth9.2`/`eth9.3`). On 2026-11-25, live `ethtool -G eth9 tx 4096` after `eth10` caused a fatal UDMA teardown hang, cutting WAN/LAN/SSH/Tailscale and corrupting PostgreSQL/overlayfs (Factory Reset required).

- **Hard prohibition**: NEVER run `ethtool -G`, `-C`, `-K`, or link-resetting mutations on live `eth8`/`eth9`/`eth10`/`switch0`/`br*`.
- **Safe read-only**: `ethtool -g`, `-c`, `-k`, `-S`. Require live drop/error telemetry (`ethtool -S`, `ip -s link`, `/proc/net/softnet_stat`, `conntrack -S`) before proposing NIC tuning.

## Non-Destructive Diagnostics & Direct DB Queries

- **NEVER** run `iptables -F` / `ip6tables -F` (severs NAT, fwmark routing, Tailscale). Test rulesets safely:

```bash
CHECK=$(mktemp) && trap 'rm -f "$CHECK"' EXIT INT TERM
iptables-save -t mangle > "$CHECK"
iptables-restore -w --counters --table mangle --noflush --test "$CHECK"
echo "exit: $?" # 0=clean, 139=SIGSEGV (ABI split), 2=parse error
```

- **Stuck inform/API** (stale `last_seen`, ICMP/ARP ok): `conntrack -L | grep dport=8080` for `SYN_RECV` (L2-adjacent hangup); cross-check DB.
- **Wedged `unifi-core` proxy** (`HTTP:000`/`502`/`503` on `/proxy/network/*`, `401` unauth): **get explicit confirmation** before `systemctl restart unifi-core.service` (can cascade into full self-healing reboot when unhealthy).
- **Direct DB** (check Network version first):
  - **Network `>= 11.0.83` (PostgreSQL)** (`-Dunifi.active.db.mode=postgresql`, socket `/var/run/postgresql`, port `5434`, DB `unifi-network`, `su postgres`, `LC_ALL=C`):

```bash
q() { su postgres -s /bin/sh -c "LC_ALL=C psql -h /var/run/postgresql -p 5434 -d unifi-network -Atc \"$1\""; }
q "select name, purpose, coalesce(enabled::text,'NULL'), wan_type from config.network_conf where purpose='wan'"
q "select name, to_timestamp(last_seen) from config.device order by name"
```

- **Network `< 11.0.83` (MongoDB `27117`, DB `ace`)**: `mongo --quiet --port 27117 --eval 'db.device.find({},{name:1,last_seen:1,_id:0}).toArray()' ace`.
- Missing `enabled` field on WAN `networkconf` triggers `mcad` flood (`UDAPI required field 'status' is missing`) — fix via Classic `PUT /proxy/network/api/s/default/rest/networkconf/{id}` with the **full** document (never partial PUT).

## GeoIP: DS-Lite Underlying-Interface Coverage Gap

On DS-Lite (`wan_type: dslite`), UniFi attaches GeoIP only to `ip6tnl1`, leaving native IPv6 on the physical WAN uncovered. Verify with `ip6tables -L UBIOS_IN_GEOIP -n` and per-path tests. Workaround: standalone systemd path/timer watching `udapi-net-cfg.json` mirroring countries into a **separate iptables chain** on the physical WAN — never modify `UBIOS_IN_GEOIP`/`UBIOS_OUT_GEOIP` or UniFi `ipset`s.
