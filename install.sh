#!/usr/bin/env bash
# Install the host service from this checkout. Keep the checkout in place after install.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./install.sh [<machine>.<tailnet>.ts.net[:port]]

Run as the account that will host the board, with Node >=22.18, npm, and
an available systemd user manager. Re-run to apply a checkout update or
configuration change; this restarts the service. Omit the hostname for
local-only use. The optional port is the Tailscale Serve HTTPS port
(1-65535, digits only; omit it or use 443 for default HTTPS).
OMP_BOARD_DIR overrides the persistent data directory (default:
$HOME/.local/share/omp-board).

To keep the service running after logout, optionally run
`loginctl enable-linger` separately (may require administrator approval).
EOF
}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

if [[ $# == 1 && ( $1 == --help || $1 == -h ) ]]; then
  usage
  exit 0
fi
[[ $# -le 1 ]] || { usage >&2; exit 2; }
tailnet=
if [[ $# == 1 ]]; then
  # Pass a DNS hostname with an optional HTTPS port, not a URL.
  tailnet=${1%%:*}
  label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
  [[ $tailnet =~ ^$label\.$label\.ts\.net$ ]] ||
    die 'expected a tailnet hostname like <machine>.<tailnet>.ts.net[:port]'
  if [[ $1 == *:* ]]; then
    port=${1#*:}
    # Strip leading zeros and bound the length before doing arithmetic.
    [[ $port =~ ^0*([1-9][0-9]{0,4})$ ]] && (( BASH_REMATCH[1] <= 65535 )) ||
      die 'expected a tailnet HTTPS port from 1 to 65535 (digits only)'
    port=${BASH_REMATCH[1]}
    if [[ $port != 443 ]]; then
      tailnet+=:$port
    fi
  fi
fi

installer=$(realpath -e -- "${BASH_SOURCE[0]}") || die 'could not resolve the installer path'
checkout=${installer%/*}
[[ -f $checkout/package.json && -f $checkout/package-lock.json ]] ||
  die 'package.json and package-lock.json are required in the checkout'
command -v node >/dev/null 2>&1 || die 'Node.js >=22.18 is required on PATH'
command -v npm >/dev/null 2>&1 || die 'npm is required on PATH'
command -v systemctl >/dev/null 2>&1 || die 'systemctl is required on PATH'

# Ask Node for the executable, not just the PATH entry (which may be a version-manager shim).
if ! node_bin=$(node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) process.exit(1);
  process.stdout.write(process.execPath);
'); then
  die 'a working Node.js >=22.18 is required'
fi
[[ $node_bin == /* && -x $node_bin ]] || die 'could not resolve an absolute Node executable'

IFS= read -r -d '' board_dir < <(realpath -mz -- "${OMP_BOARD_DIR:-$HOME/.local/share/omp-board}") ||
  die 'could not resolve the board data directory'
config_home=${XDG_CONFIG_HOME:-$HOME/.config}
# The XDG spec ignores relative paths. Use the same config home for the unit and the board token.
[[ $config_home == /* ]] || config_home=$HOME/.config
unit_dir=$config_home/systemd/user
unit_name=omp-board.service
unit=$unit_dir/$unit_name

(cd -- "$checkout" && npm ci --no-global --ignore-scripts --omit=dev --no-audit --no-fund)
vb=$checkout/node_modules/@vercel/board/dist/cli.mjs
[[ -f $vb && -r $vb ]] || die 'npm ci did not install the bundled vb CLI'
"$node_bin" "$vb" serve --help >/dev/null || die 'the installed vb CLI cannot run'

# systemd uses double-quoted C-style words, not shell quoting. Double percent signs
# to suppress specifier expansion. The ExecStart ':' prefix disables $ expansion.
unit_word() {
  local value=$1
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  value=${value//%/%%}
  value=${value//$'\n'/\\n}
  value=${value//$'\r'/\\r}
  value=${value//$'\t'/\\t}
  printf '"%s"' "$value"
}

mkdir -p -m 700 -- "$board_dir"
mkdir -p -- "$unit_dir"
unit_tmp=$(mktemp -- "$unit_dir/.omp-board.service.XXXXXX")
trap 'rm -f -- "$unit_tmp"' EXIT
{
  cat <<'EOF'
[Unit]
Description=omp-board: local board server (@vercel/board)

[Service]
Type=exec
UMask=0077
Restart=on-failure
RestartSec=2
EOF
  printf 'Environment=%s\n' "$(unit_word "XDG_CONFIG_HOME=$config_home")"
  printf 'ExecStart=:%s %s serve --dir %s --port 4100 --no-open --no-inspect' \
    "$(unit_word "$node_bin")" "$(unit_word "$vb")" "$(unit_word "$board_dir")"
  if [[ -n $tailnet ]]; then
    # vb matches the proxy's Host header, including any non-default port.
    printf ' --tailscale %s' "$(unit_word "$tailnet")"
  fi
  printf '\n\n[Install]\nWantedBy=default.target\n'
} > "$unit_tmp"
mv -fT -- "$unit_tmp" "$unit"
trap - EXIT

systemctl --user daemon-reload
systemctl --user enable "$unit"
# Unlike enable --now, restart also applies a new ExecStart to an already-running service.
systemctl --user restart "$unit_name" ||
  die "could not restart $unit_name; inspect it with journalctl --user -u $unit_name"

url=http://127.0.0.1:4100/api/board
printf '\nboard: %s (data in %s)\n' "$url" "$board_dir"
printf 'check: %q %q --url %q whoami\n' "$node_bin" "$vb" "$url"
if [[ -n $tailnet ]]; then
  printf 'tailnet: configure Tailscale Serve separately to proxy HTTPS to 127.0.0.1:4100\n'
  printf '         on other machines, run /board connect https://%s/api/board inside OMP\n' "$tailnet"
fi
