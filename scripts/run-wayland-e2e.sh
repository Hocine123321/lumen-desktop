#!/usr/bin/env bash
set -euo pipefail

work="${RUNNER_TEMP:-/tmp}/lumen-wayland-$$"
mkdir -p "$work/config/xdg-desktop-portal-wlr" "$work/run"
export XDG_RUNTIME_DIR="$work/run"
chmod 700 "$XDG_RUNTIME_DIR"
export XDG_CONFIG_HOME="$work/config"
export XDG_SESSION_TYPE=wayland
export XDG_SESSION_DESKTOP=sway
export XDG_CURRENT_DESKTOP=sway
export WLR_BACKENDS=headless
export WLR_LIBINPUT_NO_DEVICES=1
export WLR_RENDERER=pixman
export WLR_HEADLESS_OUTPUTS=1
export LIBGL_ALWAYS_SOFTWARE=1

cat > "$work/sway.conf" <<'EOF'
output HEADLESS-1 resolution 1280x720 position 0 0
EOF

cat > "$work/config/xdg-desktop-portal-wlr/config" <<'EOF'
[screencast]
output_name=HEADLESS-1
chooser_type=none
max_fps=30
EOF

pids=()
cleanup() {
  for pid in "${pids[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT

sway -c "$work/sway.conf" -d >"$work/sway.log" 2>&1 &
pids+=("$!")

for _ in $(seq 1 50); do
  if ls "$XDG_RUNTIME_DIR"/wayland-* >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
wayland_socket="$(ls "$XDG_RUNTIME_DIR"/wayland-* 2>/dev/null | head -n 1 || true)"
if [ -z "$wayland_socket" ]; then
  echo "sway did not create a Wayland socket" >&2
  cat "$work/sway.log" >&2 || true
  exit 1
fi
export WAYLAND_DISPLAY="$(basename "$wayland_socket")"

for _ in $(seq 1 50); do
  if ls "$XDG_RUNTIME_DIR"/sway-ipc.*.sock >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
sway_socket="$(ls "$XDG_RUNTIME_DIR"/sway-ipc.*.sock 2>/dev/null | head -n 1 || true)"
if [ -n "$sway_socket" ]; then
  export SWAYSOCK="$sway_socket"
fi
dbus-update-activation-environment \
  XDG_CURRENT_DESKTOP XDG_SESSION_DESKTOP XDG_SESSION_TYPE \
  XDG_RUNTIME_DIR XDG_CONFIG_HOME WAYLAND_DISPLAY SWAYSOCK \
  >/dev/null 2>&1 || true

pipewire >"$work/pipewire.log" 2>&1 &
pids+=("$!")
wireplumber >"$work/wireplumber.log" 2>&1 &
pids+=("$!")
/usr/libexec/xdg-desktop-portal >"$work/portal.log" 2>&1 &
pids+=("$!")

export YDOTOOL_SOCKET="$work/ydotool.sock"
ydotoold --socket-path "$YDOTOOL_SOCKET" --socket-perm 0666 >"$work/ydotoold.log" 2>&1 &
pids+=("$!")

sleep 2
pnpm test:e2e:wayland
