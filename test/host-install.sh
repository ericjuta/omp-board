#!/usr/bin/env bash
# Run with: bash test/host-install.sh. No network, user bus, or live unit changes.
set -euo pipefail

installer=$(realpath -- "$(dirname -- "${BASH_SOURCE[0]}")/../install.sh")
real_node=$(node -p 'process.execPath')
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT

export HOME="$sandbox/home"
export XDG_CONFIG_HOME="$sandbox/config %h \$HOME"
export CHECKOUT="$sandbox/checkout %h \$HOME \"quoted\""
export REAL_NODE="$real_node" CALL_LOG="$sandbox/calls"
export TEST_RUNTIME="$sandbox/runtime %h \$HOME/node"
unit=$XDG_CONFIG_HOME/systemd/user/omp-board.service
mkdir -p -- "$HOME" "$CHECKOUT" "$sandbox/bin" "$sandbox/caller" "$(dirname -- "$TEST_RUNTIME")"
cp -- "$installer" "$CHECKOUT/install.sh"
ln -s -- "$CHECKOUT/install.sh" "$sandbox/setup"
printf '{}\n' > "$CHECKOUT/package.json"
printf '{}\n' > "$CHECKOUT/package-lock.json"

cat > "$sandbox/bin/node" <<'EOF'
#!/bin/bash
# Simulate a PATH shim that resolves to a different executable.
[[ $1 == -e ]] || exit 95
[[ ${FAIL_NODE:-} != 1 ]] || exit 1
"$REAL_NODE" "$@" >/dev/null || exit
printf '%s' "$TEST_RUNTIME"
EOF
cat > "$TEST_RUNTIME" <<'EOF'
#!/bin/bash
exec "$REAL_NODE" "$@"
EOF
cat > "$sandbox/bin/npm" <<'EOF'
#!/bin/bash
set -eu
[[ $PWD == "$CHECKOUT" ]]
[[ $* == 'ci --no-global --ignore-scripts --omit=dev --no-audit --no-fund' ]]
printf 'npm ci\n' >> "$CALL_LOG"
[[ ${FAIL_NPM:-} != 1 ]] || exit 25
mkdir -p node_modules/@vercel/board/dist
cat > node_modules/@vercel/board/dist/cli.mjs <<'CLI'
import { appendFileSync } from 'node:fs'
if (process.argv.slice(2).join(' ') !== 'serve --help' || process.env.FAIL_CLI === '1') process.exit(1)
appendFileSync(process.env.CALL_LOG, 'bundled vb serve --help\n')
CLI
EOF
cat > "$sandbox/bin/systemctl" <<'EOF'
#!/bin/bash
set -eu
[[ $1 == --user ]]
case $2 in
  daemon-reload) [[ $# == 2 ]] ;;
  enable) [[ $# == 3 && -f $3 && $3 == "$XDG_CONFIG_HOME/systemd/user/omp-board.service" ]] ;;
  restart) [[ $# == 3 && $3 == omp-board.service ]] ;;
  *) exit 97 ;;
esac
printf 'systemctl %s\n' "$2" >> "$CALL_LOG"
[[ $2 != restart || ${FAIL_RESTART:-} != 1 ]]
EOF
for unexpected in pnpm vb loginctl; do
  printf '#!/bin/bash\nprintf "unexpected %s\\n" >> "$CALL_LOG"\nexit 99\n' "$unexpected" > "$sandbox/bin/$unexpected"
done
chmod +x -- "$sandbox/bin/"* "$TEST_RUNTIME"
export PATH="$sandbox/bin:$PATH"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
assert_calls() { [[ $(cat "$CALL_LOG") == "$1" ]] || fail "unexpected calls: $(cat "$CALL_LOG")"; }
expected=$'npm ci\nbundled vb serve --help\nsystemctl daemon-reload\nsystemctl enable\nsystemctl restart'

cd -- "$sandbox/caller"
export OMP_BOARD_DIR='state %n $HOME "quoted" \data'
exec_line='ExecStart=:"'"$sandbox"'/runtime %%h $HOME/node" "'"$sandbox"'/checkout %%h $HOME \"quoted\"/node_modules/@vercel/board/dist/cli.mjs" serve --dir "'"$PWD"'/state %%n $HOME \"quoted\" \\data" --port 4100 --no-open --no-inspect'
env_line='Environment="XDG_CONFIG_HOME='"$sandbox"'/config %%h $HOME"'
assert_tailnet_install() {
  local input=$1 authority=$2
  : > "$CALL_LOG"
  "$sandbox/setup" "$input" > "$sandbox/out" 2> "$sandbox/err"
  assert_calls "$expected"
  grep -Fxq -- "$exec_line --tailscale \"$authority\"" "$unit" || fail "unexpected ExecStart for $input"
  [[ $(grep '^Environment=' "$unit") == "$env_line" ]] || fail "unexpected Environment for $input"
  grep -Fq -- "/board connect https://$authority/api/board inside OMP" "$sandbox/out" ||
    fail "missing OMP connection guidance for $input"
  ! grep -Fq -- 'BOARD_URL=' "$sandbox/out" || fail 'stale BOARD_URL guidance'
}

assert_tailnet_install host.tailnet.ts.net host.tailnet.ts.net
[[ -d $PWD/$OMP_BOARD_DIR ]] || fail 'relative data directory not created in caller directory'
"$sandbox/setup" --help > "$sandbox/help"
grep -Fq -- '[<machine>.<tailnet>.ts.net[:port]]' "$sandbox/help"
grep -Fq -- 'loginctl enable-linger' "$sandbox/help"
assert_calls "$expected"

assert_tailnet_install host.tailnet.ts.net:443 host.tailnet.ts.net
assert_tailnet_install host.tailnet.ts.net:1 host.tailnet.ts.net:1
assert_tailnet_install host.tailnet.ts.net:65535 host.tailnet.ts.net:65535
assert_tailnet_install host.tailnet.ts.net:0010443 host.tailnet.ts.net:10443
assert_tailnet_install host.tailnet.ts.net:10443 host.tailnet.ts.net:10443

: > "$CALL_LOG"
"$sandbox/setup" > "$sandbox/out" 2> "$sandbox/err"
assert_calls "$expected" # re-run must restart even though already enabled
! grep -Fq -- '--tailscale' "$unit" || fail 'stale tailnet argument'
grep -Fxq -- "$exec_line" "$unit"
grep -Fq -- 'board: http://127.0.0.1:4100/api/board' "$sandbox/out"
! grep -Fq -- '/board connect' "$sandbox/out" || fail 'stale tailnet guidance'
if command -v systemd-analyze >/dev/null 2>&1; then
  systemd-analyze verify --man=no "$unit"
fi

# Failures before unit activation must not overwrite the previous unit or reach systemctl.
cp -- "$unit" "$sandbox/previous.unit"
for kind in NPM CLI NODE; do
  : > "$CALL_LOG"
  if env "FAIL_$kind=1" "$sandbox/setup" > "$sandbox/out" 2> "$sandbox/err"; then
    fail "$kind failure was ignored"
  fi
  case $kind in
    NPM|CLI) assert_calls 'npm ci' ;;
    NODE) assert_calls '' ;;
  esac
  cmp -- "$unit" "$sandbox/previous.unit"
done

for invalid in '' '--no-open' 'https://host.tailnet.ts.net' 'host.tailnet.ts.net --no-open'; do
  if "$sandbox/setup" "$invalid" > "$sandbox/out" 2> "$sandbox/err"; then
    fail "accepted invalid tailnet input: $invalid"
  fi
  assert_calls ''
done

for port in 0 65536 abc '' +10443 10443:443 18446744073709551617; do
  if "$sandbox/setup" "host.tailnet.ts.net:$port" > "$sandbox/out" 2> "$sandbox/err"; then
    fail "accepted invalid tailnet port: '$port'"
  fi
  assert_calls ''
  grep -Fq -- 'expected a tailnet HTTPS port' "$sandbox/err"
  cmp -- "$unit" "$sandbox/previous.unit"
done

mv -- "$CHECKOUT/package-lock.json" "$sandbox/lock"
if "$sandbox/setup" > "$sandbox/out" 2> "$sandbox/err"; then
  fail 'accepted checkout without a lockfile'
fi
assert_calls ''
grep -Fq 'package-lock.json' "$sandbox/err"
mv -- "$sandbox/lock" "$CHECKOUT/package-lock.json"

if FAIL_RESTART=1 "$sandbox/setup" > "$sandbox/out" 2> "$sandbox/err"; then
  fail 'ignored restart failure'
fi
assert_calls "$expected"
grep -Fq 'journalctl --user -u omp-board.service' "$sandbox/err"

printf 'Host installer tests passed.\n'
