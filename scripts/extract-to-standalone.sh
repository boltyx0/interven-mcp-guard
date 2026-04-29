#!/usr/bin/env bash
# extract-to-standalone.sh
#
# Copies this package out of the AIF monorepo into a clean directory ready
# to push as the standalone `interven-mcp-guard` repo.
#
# Usage:
#   ./scripts/extract-to-standalone.sh /tmp/interven-mcp-guard
#
# After this completes:
#   cd /tmp/interven-mcp-guard
#   git init
#   git add -A
#   git commit -m "chore: initial standalone export from AIF monorepo"
#   git remote add origin git@github.com:boltyx0/interven-mcp-guard.git
#   git push -u origin main
set -euo pipefail

if [ $# -ne 1 ]; then
  echo "usage: $0 <target-dir>" >&2
  exit 1
fi

TARGET="$1"
SRC="$(cd "$(dirname "$0")/.." && pwd)"

if [ -e "$TARGET" ]; then
  echo "ERROR: target $TARGET already exists. Move it aside or pick a fresh path." >&2
  exit 1
fi

mkdir -p "$TARGET"

# Copy everything except dist/, node_modules/, and the extraction script itself.
rsync -a \
  --exclude 'dist' \
  --exclude 'node_modules' \
  --exclude 'scripts/extract-to-standalone.sh' \
  --exclude '.npmrc' \
  --exclude '*.log' \
  --exclude '*.tgz' \
  "$SRC"/ "$TARGET"/

# The package.json in the monorepo references @interven/* workspace
# packages. The standalone repo doesn't have a workspace; verify there are
# no remaining workspace deps before publishing.
if grep -q '"workspace:' "$TARGET/package.json"; then
  echo "WARNING: package.json still has workspace: deps; clean these up before publishing." >&2
fi

echo "Extracted to: $TARGET"
echo
echo "Next steps:"
echo "  cd $TARGET"
echo "  npm install"
echo "  npm run build && npm test"
echo "  git init && git add -A && git commit -m 'chore: initial standalone export'"
echo "  git remote add origin git@github.com:boltyx0/interven-mcp-guard.git"
echo "  git push -u origin main"
