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
export WLR_BACKENDS=headless,libinput
export WLR_LIBINPUT_NO_DEVICES=1
export WLR_RENDERER=pixman
export WLR_HEADLESS_OUTPUTS=1
export LIBGL_ALWAYS_SOFTWARE=1

cat > "$work/sway.conf" <<'EOF'
output HEADLESS-1 resolution 1280x720 position 0 0
default_border none
input "type:pointer" accel_profile flat
input "type:pointer" pointer_accel 0
EOF

cat > "$work/config/xdg-desktop-portal-wlr/config" <<'EOF'
[screencast]
output_name=HEADLESS-1
chooser_type=none
max_fps=30
EOF

pids=()
logs="sway pipewire wireplumber portal portal-wlr ydotoold seatd"

dump_logs() {
  for name in $logs; do
    if [ -s "$work/$name.log" ]; then
      echo "::group::$name.log"
      case "$name" in
        sway)
          grep -iE 'error|warn|fail|exit|new xdg_shell toplevel' "$work/$name.log" | tail -n 20 || true
          ;;
        *)
          tail -n 20 "$work/$name.log"
          ;;
      esac
      echo "::endgroup::"
    fi
  done
}

cleanup() {
  for pid in "${pids[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  if [ -n "${SUDO:-}" ] || [ "$(id -u)" -eq 0 ]; then
    $SUDO pkill -x seatd 2>/dev/null || true
  fi
  wait 2>/dev/null || true
}
trap cleanup EXIT

wait_for_name() {
  local name="$1"
  local label="$2"
  for _ in $(seq 1 100); do
    local reply
    reply="$(dbus-send --session --print-reply --dest=org.freedesktop.DBus \
      /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner "string:$name" 2>/dev/null || true)"
    case "$reply" in
      *"boolean true"*) return 0 ;;
    esac
    sleep 0.2
  done
  echo "Timed out waiting for $label ($name) on the session bus." >&2
  return 1
}

ensure_alive() {
  sleep 1
  for pid in "${pids[@]}"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "A Wayland test service exited during startup (pid $pid)." >&2
      dump_logs
      exit 1
    fi
  done
}

SUDO=""
if [ "$(id -u)" -ne 0 ] && sudo -n true 2>/dev/null; then
  SUDO="sudo -n"
fi

# wlroots only loads the libinput backend when it is listed explicitly, and
# libinput needs a seat session (seatd) to open input devices as a non-root user.
SEATD_SOCK_PATH="/run/seatd.sock"
seatd_bin="$(command -v seatd || true)"
if [ -z "$seatd_bin" ] && [ -x /usr/sbin/seatd ]; then
  seatd_bin=/usr/sbin/seatd
fi
if [ -n "$seatd_bin" ] && { [ "$(id -u)" -eq 0 ] || [ -n "$SUDO" ]; }; then
  $SUDO pkill -x seatd >/dev/null 2>&1 || true
  sleep 0.2
  $SUDO rm -f "$SEATD_SOCK_PATH" >/dev/null 2>&1 || true
  $SUDO "$seatd_bin" -u "$(id -un)" -g "$(id -gn)" >"$work/seatd.log" 2>&1 &
  pids+=("$!")
  for _ in $(seq 1 50); do
    if [ -S "$SEATD_SOCK_PATH" ]; then
      break
    fi
    sleep 0.1
  done
  if [ ! -S "$SEATD_SOCK_PATH" ]; then
    echo "seatd did not create $SEATD_SOCK_PATH." >&2
    dump_logs
    exit 1
  fi
  export SEATD_SOCK="$SEATD_SOCK_PATH"
  export LIBSEAT_BACKEND=seatd
else
  echo "seatd is unavailable; sway will not see input devices." >&2
  exit 1
fi

export YDOTOOL_SOCKET="$work/ydotool.sock"
ydotoold --socket-path "$YDOTOOL_SOCKET" --socket-perm 0666 >"$work/ydotoold.log" 2>&1 &
pids+=("$!")
for _ in $(seq 1 50); do
  if [ -S "$YDOTOOL_SOCKET" ]; then
    break
  fi
  sleep 0.1
done
if [ ! -S "$YDOTOOL_SOCKET" ]; then
  echo "ydotoold did not create its socket." >&2
  dump_logs
  exit 1
fi

# Start ydotoold before sway so the virtual input device exists when the
# compositor enumerates its libinput devices.
ydotool_event=""
for _ in $(seq 1 100); do
  ydotool_event="$(awk -v RS='' '/ydotoold virtual device/ { for (i=1;i<=NF;i++) if ($i ~ /^event[0-9]+$/) { print $i; exit } }' /proc/bus/input/devices 2>/dev/null || true)"
  if [ -n "$ydotool_event" ] && [ -e "/dev/input/$ydotool_event" ]; then
    break
  fi
  sleep 0.1
done
if [ -z "$ydotool_event" ] || [ ! -e "/dev/input/$ydotool_event" ]; then
  echo "The ydotoold virtual input device did not appear in /dev/input." >&2
  id >&2 || true
  cat /proc/bus/input/devices >&2 || true
  ls -l /dev/input >&2 || true
  dump_logs
  exit 1
fi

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

# GTK3 only exposes its AT-SPI tree when toolkit accessibility is enabled.
timeout 5s gsettings set org.gnome.desktop.interface toolkit-accessibility true \
  >/dev/null 2>&1 || true

pipewire >"$work/pipewire.log" 2>&1 &
pids+=("$!")
for _ in $(seq 1 100); do
  if [ -S "$XDG_RUNTIME_DIR/pipewire-0" ]; then
    break
  fi
  sleep 0.1
done
if [ ! -S "$XDG_RUNTIME_DIR/pipewire-0" ]; then
  echo "PipeWire did not create its socket." >&2
  dump_logs
  exit 1
fi

wireplumber >"$work/wireplumber.log" 2>&1 &
pids+=("$!")
if command -v wpctl >/dev/null 2>&1; then
  for _ in $(seq 1 100); do
    if wpctl status >/dev/null 2>&1; then
      break
    fi
    sleep 0.1
  done
  if ! wpctl status >/dev/null 2>&1; then
    echo "WirePlumber did not become ready." >&2
    dump_logs
    exit 1
  fi
else
  sleep 1
fi

portal_wlr="$(command -v xdg-desktop-portal-wlr || true)"
for candidate in /usr/libexec/xdg-desktop-portal-wlr /usr/lib/xdg-desktop-portal-wlr; do
  if [ -z "$portal_wlr" ] && [ -x "$candidate" ]; then
    portal_wlr="$candidate"
  fi
done
if [ -z "$portal_wlr" ]; then
  echo "xdg-desktop-portal-wlr is not installed." >&2
  exit 1
fi
"$portal_wlr" >"$work/portal-wlr.log" 2>&1 &
pids+=("$!")
if ! wait_for_name org.freedesktop.impl.portal.desktop.wlr "xdg-desktop-portal-wlr"; then
  dump_logs
  exit 1
fi

/usr/libexec/xdg-desktop-portal >"$work/portal.log" 2>&1 &
pids+=("$!")
if ! wait_for_name org.freedesktop.portal.Desktop "xdg-desktop-portal"; then
  dump_logs
  exit 1
fi

ensure_alive

status=0
pnpm test:e2e:wayland || status=$?
if [ "$status" -ne 0 ]; then
  dump_logs
  if [ -f test-results-wayland/live-diagnostics.txt ]; then
    echo "::group::live-diagnostics"
    cat test-results-wayland/live-diagnostics.txt
    echo "::endgroup::"
  fi
fi
exit "$status"
