#!/usr/bin/env bash
# After npm ci: bash scripts/smoke.sh (requires Node, Bun, and GNU timeout).
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
for binary in node bun timeout; do
  command -v "$binary" >/dev/null || { echo "smoke: $binary is required" >&2; exit 1; }
done
omp="$root/node_modules/.bin/omp"
vb="$root/node_modules/.bin/vb"
[[ -x "$omp" && -x "$vb" ]] || { echo 'smoke: run npm ci first' >&2; exit 1; }

# Work outside the checkout, with no inherited OMP, board, or provider credentials.
work=$(mktemp -d /tmp/omp-board-smoke.XXXXXXXX)
server_pid=
cleanup() {
  local status=$?
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    for ((i = 0; i < 20; i++)); do
      kill -0 "$server_pid" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  if ((status != 0)) && [[ -s "$work/vb.log" ]]; then
    echo '--- vb serve log ---' >&2
    cat "$work/vb.log" >&2
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p "$work"/{home,config,cache,data,state,tmp,writer,reader}
cd -- "$work"
clean=(env -i "PATH=$PATH" "HOME=$work/home" "TMPDIR=$work/tmp" \
  "XDG_CONFIG_HOME=$work/config" "XDG_CACHE_HOME=$work/cache" \
  "XDG_DATA_HOME=$work/data" "XDG_STATE_HOME=$work/state")

"${clean[@]}" timeout -k 2s 30s "$omp" plugin link "$root"
"${clean[@]}" node "$vb" serve --port 0 --dir "$work/board" --no-inspect --no-open >"$work/vb.log" 2>&1 &
server_pid=$!

# The CLI announces its URL only after the board and its per-run token file are ready.
url=
for ((i = 0; i < 100; i++)); do
  url=$(grep -Eom1 'http://127\.0\.0\.1:[1-9][0-9]*/api/board' "$work/vb.log" || true)
  [[ -z "$url" ]] || break
  kill -0 "$server_pid" 2>/dev/null || { echo 'smoke: vb serve exited during startup' >&2; exit 1; }
  sleep 0.1
done
[[ -n "$url" ]] || { echo 'smoke: timed out waiting for vb serve' >&2; exit 1; }

# The URL is a command argument for the writer and an assertion value for the reader,
# never a routing override. Both processes use the same disposable HOME and XDG paths.
for role in writer reader; do
  (
    cd -- "$work/$role"
    "${clean[@]}" timeout -k 2s 45s bun "$root/test/smoke-host.ts" "$role" "$work/handoff.json" "$url"
  )
done
printf '%s\n' 'PASS: native OMP discovery, saved board connection, and shared board tools in two independent hosts (no model calls)'
