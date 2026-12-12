#!/usr/bin/env bash
# Hyprland screenshot menu (bound to SHIFT+Print in desktop/hyprland/hyprland.lua).
# Needs: wofi grim slurp jq hyprctl wl-copy notify-send. Saves to $XDG_PICTURES_DIR (default ~/Pictures)
# and copies the image to the clipboard.
set -euo pipefail

dir=${XDG_PICTURES_DIR:-$HOME/Pictures}
mkdir -p "$dir"
file="$dir/$(date +%F-%T)-screenshot.png"

choice=$(printf '%s\n' Active Screen Output Area Window | wofi --dmenu --insensitive --prompt screenshot) || exit 0

args=()
case ${choice,,} in
active)
	geom=$(hyprctl activewindow -j | jq -r 'select(.address != null) | "\(.at[0]),\(.at[1]) \(.size[0])x\(.size[1])"')
	[[ -n $geom ]] || { notify-send "Screenshot" "No active window"; exit 1; }
	args=(-g "$geom")
	;;
screen) ;;
output)
	args=(-o "$(hyprctl monitors -j | jq -r '.[] | select(.focused) | .name')")
	;;
area)
	geom=$(slurp) || exit 0
	args=(-g "$geom")
	;;
window)
	geom=$(hyprctl clients -j | jq -r --argjson ws "$(hyprctl monitors -j | jq '[.[].activeWorkspace.id]')" \
		'.[] | select(.mapped and (.workspace.id as $w | $ws | index($w))) | "\(.at[0]),\(.at[1]) \(.size[0])x\(.size[1])"' |
		slurp -r) || exit 0
	args=(-g "$geom")
	;;
*) exit 0 ;;
esac

grim "${args[@]}" "$file"
wl-copy <"$file"
notify-send "Screenshot saved" "$file"
