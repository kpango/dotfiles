if (($+commands[systemctl])); then
	alias checkkm="sudo systemctl status systemd-modules-load.service"
fi
if (($+commands[chrome])); then
	alias chrome="chrome --audio-buffer-size=4096"
fi
if (($+commands[fwupdtool])); then
	fup() {
		sudo systemctl reload dbus.service
		sudo systemctl restart fwupd.service
		sudo lsusb
		sudo fwupdtool get-devices
		sudo fwupdtool clear-history
		sudo fwupdtool clear-offline
		sudo fwupdtool refresh --force
		sudo fwupdtool get-updates --force
		sudo fwupdtool get-upgrades --force
		sudo fwupdtool update
	}
fi
