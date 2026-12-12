#!/usr/bin/env bash
# Usage: check-release.sh [installed plugin root [tag]]
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p 'require("./package.json").version')
node -e 'const lock=require("./package-lock.json"); if ([lock.version,lock.packages[""].version].some(v=>v!==process.argv[1])) throw Error("release lock mismatch")' "$version"
for file in README.md skills/omp-board/SKILL.md; do
  pins=$(grep -oE '(omp-board.git#|--branch |git checkout )v[0-9]+\.[0-9]+\.[0-9]+' "$file" | sed -E 's/^.*v//')
  [[ $(wc -l <<<"$pins") == 2 && $(sort -u <<<"$pins") == "$version" ]] || { echo "Check $file install pins" >&2; exit 1; }
done
if [[ $# -gt 0 ]]; then
  ref=${2:-v$version}
  [[ $ref == "v$version" ]]
  git rev-parse --verify "$ref^{commit}" >/dev/null
  files=$(git ls-tree -r --name-only "$ref" -- index.ts src skills viewer dispatcher publisher README.md package.json)
  count=0
  while IFS= read -r file; do
    git show "$ref:$file" | cmp - "$1/$file" || { echo "Mismatch: $file" >&2; exit 1; }
    ((count+=1))
  done <<<"$files"
  echo "$count installed files match $ref"
fi
echo "Release pins match v$version"
