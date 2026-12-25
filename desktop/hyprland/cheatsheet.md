# Hyprland CheatSheet

Source of truth: `desktop/hyprland/hyprland.lua`. `Super` = SUPER key. Open this sheet with `Super Shift i`.

# common operations

| Keys               | Action                            |
| ------------------ | --------------------------------- |
| Super Return       | terminal (`ghostty` + tmux)       |
| Super Ctrl Return  | small-font terminal               |
| Super Shift q      | close focused window              |
| Super p            | pin window                        |
| Super u            | focus urgent / last window        |
| Super d            | app launcher (`wofi --show drun`) |
| Super Shift c      | reload config (`hyprctl reload`)  |
| Super Shift e      | exit Hyprland                     |
| Super Shift Return | DPMS on                           |
| Super Shift Delete | DPMS off                          |
| Super Shift i      | this cheat sheet                  |

# application shortcuts

| Keys     | Action                       |
| -------- | ---------------------------- |
| Super F2 | Chrome                       |
| Super F3 | Slack                        |
| Super F4 | Discord                      |
| Super F5 | Google Calendar (Chrome app) |
| Super F6 | Gmail (Chrome app)           |
| Super F7 | GitHub (Chrome app)          |

# focus / move windows

| Keys                         | Action                         |
| ---------------------------- | ------------------------------ |
| Super h j k l / arrows       | focus left / down / up / right |
| Super Shift h j k l / arrows | move window in that direction  |
| Super Alt h j k l            | nudge window by 20px (repeats) |
| Super Space                  | cycle to next window           |
| Super Shift Space            | toggle floating                |
| Super f                      | toggle fullscreen              |
| Super m                      | swap with master               |
| Super Mouse-Left (drag)      | move window                    |
| Super Mouse-Right (drag)     | resize window                  |
| Super wheel / Shift wheel    | resize height / width          |

# layout (dwindle)

| Keys    | Action                          |
| ------- | ------------------------------- |
| Super b | split horizontally on next open |
| Super v | split vertically on next open   |
| Super e | toggle split direction          |

# resize mode

`Super r` enters the mode; `h j k l` / arrows resize by 10px (repeats); `Return` or `Escape` leaves it.

# workspaces

| Keys                      | Action                                |
| ------------------------- | ------------------------------------- |
| Super 1..9, 0             | go to workspace 1..10                 |
| Super Shift 1..9, 0       | move window to workspace and follow   |
| Super Ctrl 1..9, 0        | move window to workspace, stay        |
| Super Tab                 | previous workspace                    |
| Super Page_Up / Page_Down | previous / next workspace             |
| Super Minus               | toggle scratchpad (special workspace) |
| Super Shift Minus         | move window to scratchpad             |
| 3-finger swipe            | workspace switch (touchpad)           |

# groups (tabbed)

| Keys                     | Action              |
| ------------------------ | ------------------- |
| Super g                  | toggle group        |
| Super Shift g            | lock group          |
| Super Ctrl h / l / ← / → | previous / next tab |

# screenshots

| Keys          | Action                                                           |
| ------------- | ---------------------------------------------------------------- |
| Print         | full screenshot to `~/Pictures`                                  |
| Shift Print   | menu: active / screen / output / area / window (`screenshot.sh`) |
| Super Shift p | area screenshot to `~/Pictures`                                  |
| Super Ctrl p  | area screenshot to clipboard                                     |

# media / hardware keys

| Keys                          | Action                    |
| ----------------------------- | ------------------------- |
| XF86AudioRaise/LowerVolume    | volume +/- 5% (max 150%)  |
| XF86AudioMute                 | toggle volume 0 / restore |
| XF86AudioPlay/Pause/Next/Prev | `playerctl`               |
| XF86MonBrightnessUp/Down      | brightness +/- 5%         |
