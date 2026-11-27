#!/usr/bin/env bash
# install.sh — machine-global omp-board: @vercel/board + a systemd user service.
# Idempotent: safe to re-run to upgrade or re-configure.
set -euo pipefail

BOARD_DIR="${OMP_BOARD_DIR:-$HOME/.local/share/omp-board}"
TAILSCALE_HOST="${1:-}"   # optional: <machine>.<tailnet>.ts.net to share on the tailnet

# 1. the CLI
if ! command -v pnpm >/dev/null 2>&1; then
  echo "error: pnpm not on PATH; install it first" >&2
  exit 1
fi
pnpm add -g @vercel/board
VB="$(command -v vb || true)"
if [ -z "$VB" ]; then
  VB="$(pnpm bin -g)/vb"
fi
if [ ! -x "$VB" ]; then
  echo "error: vb not found after install (looked in PATH and $(pnpm bin -g))" >&2
  exit 1
fi

# 2. the unit, with the resolved vb path (systemd needs no PATH guessing)
mkdir -p "$BOARD_DIR" "$HOME/.config/systemd/user"
UNIT="$HOME/.config/systemd/user/omp-board.service"
TAILSCALE_ARGS=""
if [ -n "$TAILSCALE_HOST" ]; then
  TAILSCALE_ARGS=" --tailscale $TAILSCALE_HOST"
fi
cat > "$UNIT" <<EOF
[Unit]
Description=omp-board: machine-global board server (@vercel/board vb serve)
After=default.target

[Service]
Type=simple
ExecStart=$VB serve --dir $BOARD_DIR --no-open --no-inspect$TAILSCALE_ARGS
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF

# 3. enable + (re)start
systemctl --user daemon-reload
systemctl --user enable --now omp-board
sleep 1
systemctl --user --no-pager status omp-board | head -5 || true

# 4. lingering, so the board survives logout
if command -v loginctl >/dev/null 2>&1; then
  loginctl enable-linger "$USER" 2>/dev/null || echo "note: could not enable linger (needs root or polkit); the board stops at logout"
fi

echo
echo "board: http://127.0.0.1:4100 (data in $BOARD_DIR)"
echo "check: vb --url http://127.0.0.1:4100 whoami"
if [ -n "$TAILSCALE_HOST" ]; then
  echo "tailnet: ensure 'tailscale serve' proxies https to 127.0.0.1:4100,"
  echo "         other machines use BOARD_URL=https://$TAILSCALE_HOST/api/board"
fi
