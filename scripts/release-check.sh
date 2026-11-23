#!/bin/sh
# AI Workforce – release check (2.2, F2). Builds the zip from the committed code, installs it into an EMPTY folder with
# an EMPTY plugin home (like a new developer's computer), runs every test there, and only then writes the zip.
#   sh scripts/release-check.sh [output-folder]        (default: ./release)
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${1:-"$ROOT/release"}
WORK=$(mktemp -d 2>/dev/null || mktemp -d -t aiwrel)
echo "1/5 Packing the committed code (git archive HEAD)…"
git -C "$ROOT" archive --format=zip --prefix=ai-workforce/ -o "$WORK/ai-workforce.zip" HEAD
echo "2/5 Unpacking into an empty folder: $WORK"
(cd "$WORK" && unzip -q ai-workforce.zip)
echo "3/5 Installing and building like a new computer (npm ci, tsc)…"
(cd "$WORK/ai-workforce/service" && npm ci --no-audit --no-fund >/dev/null && npm run build >/dev/null)
echo "4/5 Running every test with an empty plugin home…"
mkdir -p "$WORK/home"
(cd "$WORK/ai-workforce/service" && AIW_HOME="$WORK/home" node --test --test-reporter=dot "dist/test/*.test.js" "dist/test/situations/*.test.js")
echo "5/5 Green – writing the zip"
mkdir -p "$OUT"
cp "$WORK/ai-workforce.zip" "$OUT/ai-workforce.zip"
[ -f "$ROOT/START-HERE.md" ] && cp "$ROOT/START-HERE.md" "$OUT/START-HERE.md"
echo "Done: $OUT/ai-workforce.zip (tested in $WORK)"
