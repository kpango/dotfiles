if (($+commands[nmcli])); then
	_nmcli_refresh() {
		nmcli d
		nmcli r wifi
		nmcli d wifi list
	}

	_get_wifi_ifname() {
		nmcli d | rg wifi | head -1 | awk '{print $1}'
	}

	nmcliwifie() {
		if [ $# -eq 3 ]; then
			sudo nmcli c delete "$1"
			_nmcli_refresh
			sudo nmcli c add type wifi ifname "$(_get_wifi_ifname)" con-name "$1" ssid "$1" -- \
				connection.autoconnect yes \
				ipv4.method auto \
				802-11-wireless.ssid "$1" \
				802-11-wireless-security.key-mgmt wpa-eap \
				802-1x.eap peap \
				802-1x.anonymous-identity "$2" \
				802-1x.identity "$2" \
				802-1x.password "$3" \
				802-1x.phase2-auth mschapv2
			sudo nmcli c up "$1"
		else
			echo "invalid argument, SSID and PSK is required"
		fi
	}
	nmcliwifi() {
		if [ $# -eq 2 ]; then
			local SSID=$1
			local PSK=$2
			local SECURITY KEY_MGMT

			# nmcli -t escapes ':' and '\\' in SSIDs; split the first unescaped colon
			# and unescape before comparing so colons in SSIDs still match exactly.
			SECURITY=$(nmcli -t -f SSID,SECURITY dev wifi | SSID="$SSID" command awk '
function unesc(s,   out, i, c) {
	for (i = 1; i <= length(s); i++) {
		c = substr(s, i, 1)
		if (c == "\\") { i++; c = substr(s, i, 1) }
		out = out c
	}
	return out
}
{
	i = 1
	while (i <= length($0)) {
		c = substr($0, i, 1)
		if (c == "\\") { i += 2; continue }
		if (c == ":") break
		i++
	}
	if (i <= length($0) && unesc(substr($0, 1, i-1)) == ENVIRON["SSID"]) {
		print substr($0, i+1)
		exit
	}
}')
			KEY_MGMT="wpa-psk"
			if [[ "$SECURITY" == *"WPA3"* ]]; then
				KEY_MGMT="sae"
			elif [[ "$SECURITY" == *"WPA2"* ]]; then
				KEY_MGMT="wpa-psk"
			fi
			sudo nmcli c delete "$SSID"
			_nmcli_refresh
			sudo nmcli c add type wifi ifname "$(_get_wifi_ifname)" con-name "$SSID" ssid "$SSID" -- \
				connection.autoconnect yes \
				ipv4.method auto \
				802-11-wireless.ssid "$SSID" \
				802-11-wireless-security.key-mgmt "$KEY_MGMT" \
				802-11-wireless-security.psk-flags 0 \
				802-11-wireless-security.psk "$PSK"
			sudo nmcli c up "$SSID"
		else
			echo "invalid argument, SSID and PSK is required"
		fi
	}
	nmclr() {
		if [ $# -eq 1 ]; then
			_nmcli_refresh
			nmcli c show
			sudo nmcli c down "$1"
			# radio off/on toggle is the actual reset. Report failures but don't
			# abort on them: "c down" above has already dropped the connection,
			# so skipping the final "c up" on an off/on failure would leave the
			# user disconnected with no recovery attempt at all -- worse than
			# trying "c up" anyway against a possibly-stale radio state.
			sudo nmcli r wifi off || echo "ERROR: nmcli radio off failed" >&2
			sudo nmcli r wifi on || echo "ERROR: nmcli radio on failed — wifi radio may still be off" >&2
			sudo nmcli c up "$1"
		else
			echo "invalid argument, SSID and PSK is required"
		fi
	}
fi
if (($+commands[osascript])); then
	ciscovpn() {
		osascript $DOTFILES_DIR/macos/AnyConnect.scpt
	}
fi
if (($+commands[whois])); then
	TRACECMD="traceroute"
	TRACE_ARGS=""
	if (($+commands[mtr])); then
		TRACECMD="mtr"
		TRACE_ARGS="-wbc 4"
	fi
	checkcountry() {
		if [ $# -eq 1 ]; then
			echo "$TRACECMD $TRACE_ARGS $1"
			sudo $TRACECMD $TRACE_ARGS $1 |
				rg -wo -e '[0-9]+(\.[0-9]+){3}' |
				xargs -I {} whois {} |
				rg -i country |
				awk '{print $(NF)}' |
				sort | uniq
		else
			echo "invalid argument, Domain or IP is required"
		fi
	}
	alias ccnt=checkcountry
fi
if (($+commands[wakeonlan])); then
	alias p1up="wakeonlan -p 9 -i 10.0.0.255 48:2a:e3:8c:80:90"
	alias trup="wakeonlan -p 9 -i 10.0.0.255 f0:2f:74:d4:37:35"
fi
if (($+commands[tailscale])); then
	tailscaleup() {
		local tailscale="$commands[tailscale]"
		"$tailscale" "down"
		"$tailscale" "up" "$@"
	}
	if (($+commands[ubnt-systool])); then
		export PATH=/usr/lib/unifi/bin:/usr/share/sensible-utils/bin:/usr/share/ubios-udapi-server/ips/bin:/usr/share/ubios-udapi-server/utm/bin:/usr/share/unifi-core/bin:$PATH
		alias tailup="tailscaleup --hostname=udm-pro --advertise-routes=10.0.0.0/24,10.0.1.0/29,10.0.3.0/26 --accept-dns=false --accept-routes=false --stateful-filtering=true --advertise-exit-node --ssh --reset"
	else
		case ${OSTYPE} in
		darwin*)
			alias tailup="tailscaleup --reset --accept-routes"
			;;
		linux*)
			alias tailup="tailscaleup --ssh --reset --accept-routes --accept-dns --advertise-routes=10.0.0.0/24 --stateful-filtering=false"
			;;
		esac
	fi
fi

if (($+commands[rg])); then
	if (($+commands[curl])); then
		listdomains() {
			if [ $# -eq 1 ]; then
				curl --retry 3 --retry-all-errors --retry-delay 3 -fs $1 |
					rg -Po '.*?//\K.*?(?=/)' |
					rg -v "@" |
					rg -v "\+" |
					sort | uniq
			else
				echo "invalid argument, Domain or url is required"
			fi
		}
		alias lsdomain=listdomains
	fi
fi

if (($+commands[axel])); then
	alias wget='axel -a -n 10'
else
	alias wget='wget --no-cookies --no-dns-cache -4'
fi

if (($+commands[trans])); then
	alias gtrans='trans -b -e google'
fi
