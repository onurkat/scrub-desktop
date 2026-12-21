#!/usr/bin/env bash
set -euo pipefail
binary=${SCRUB_BINARY:-src-tauri/target/debug/scrub-desktop}
mkdir -p .artifacts
XDG_RUNTIME_DIR=$(mktemp -d "$PWD/.artifacts/wayland-runtime.XXXXXXXX")
export XDG_RUNTIME_DIR
if [[ -x .artifacts/sysroot/usr/bin/weston ]]; then
  export PATH="$PWD/.artifacts/sysroot/usr/bin:$PATH"
  for lib in "$PWD"/.artifacts/sysroot/usr/lib/*-linux-gnu; do
    [[ -f "$lib/libweston-13/x11-backend.so" ]] || continue
    export LD_LIBRARY_PATH="$lib:$lib/weston${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    export WESTON_MODULE_MAP="x11-backend.so=$lib/libweston-13/x11-backend.so;kiosk-shell.so=$lib/weston/kiosk-shell.so"
    break
  done
fi
weston --backend=x11 --renderer=pixman --shell=kiosk-shell.so --socket=scrub-nested --idle-time=0 > .artifacts/weston-nested.log 2>&1 &
weston_pid=$!
trap 'kill "$weston_pid" 2>/dev/null || true' EXIT
export WAYLAND_DISPLAY=scrub-nested
for ((i=0; i<100; i++)); do
  [[ ! -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ]] || break
  kill -0 "$weston_pid"
  sleep 0.1
done
printf 'wayland@example.com' | timeout 5 wl-copy
mkdir -p .artifacts/wayland-data
printf '%s' '{"language":"en","skipReview":true,"keepMappings":false,"autostart":false,"welcomed":true,"scrubShortcut":"Ctrl+Alt+S","restoreShortcut":"Ctrl+Alt+R","dictionary":[],"detectors":{}}' > .artifacts/wayland-data/settings.json
GDK_BACKEND=wayland XDG_SESSION_TYPE=wayland SCRUB_DATA_DIR="$PWD/.artifacts/wayland-data" WEBKIT_DISABLE_DMABUF_RENDERER=1 "$binary" --scrub-clipboard > .artifacts/wayland.stdout 2> .artifacts/wayland.stderr &
app_pid=$!
trap 'kill "$app_pid" "$weston_pid" 2>/dev/null || true' EXIT
deadline=$((SECONDS + 30))
while true; do
  kill -0 "$app_pid"
  actual=$(timeout 5 wl-paste --no-newline)
  [[ "$actual" = 'wayland@example.com' && $SECONDS -lt $deadline ]] || break
  sleep 0.25
done
printf 'Wayland result: %s\n' "$actual"
[[ "$actual" =~ ^\[EMAIL_1_[A-Z0-9]{6}\]$ ]]
printf '%s %s' "$actual" "$actual" | timeout 5 wl-copy
GDK_BACKEND=wayland XDG_SESSION_TYPE=wayland SCRUB_DATA_DIR="$PWD/.artifacts/wayland-data" "$binary" --restore-clipboard
sleep 1
test "$(timeout 5 wl-paste --no-newline)" = "$actual $actual"
printf 'Nested Weston preserved the masked clipboard while awaiting restore confirmation.\n'
