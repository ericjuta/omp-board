#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export HOME=$work
root=$HOME/.local/share/omp-board
mkdir -p "$root"/{old,new}/viewer/dist "$HOME/bin" "$HOME/.config/systemd/user/omp-viewer-https.service.d"
ln -s "$root/old" "$root/current"
ln -s "$root/new" "$root/previous"
printf '[Service]\nExecStart=\nExecStart=/usr/bin/node %%h/.local/share/omp-board/current/viewer/serve-socket.ts\n' > "$HOME/.config/systemd/user/omp-viewer-https.service.d/50-release.conf"
# Real switch and recovery logic, stub only external service/health probes.
sed '/^health() {/,/^}/c health() { [[ $(readlink "$root/current") != "$bad" ]]; }' scripts/board > "$work/bin/board"
systemctl() { :; }
sleep() { :; }
export -f systemctl sleep
if bad=$root/new bash "$work/bin/board" rollback; then exit 1; fi
[[ $(readlink "$root/current") == "$root/old" ]]
bad=none bash "$work/bin/board" rollback
[[ $(readlink "$root/current") == "$root/new" && $(readlink "$root/previous") == "$root/old" ]]
