#!/usr/bin/env bash
# Publishes the hosted dashboard to the gh-pages branch, which GitHub Pages serves.
# The site is the web folder plus the pricing module it imports; it needs no backend.
set -euo pipefail
cd "$(dirname "$0")/.."
site=$(mktemp -d)
cp web/* src/pricing.mjs "$site"/
touch "$site/.nojekyll" # plain files, no Jekyll build
git -C "$site" init -q -b gh-pages
git -C "$site" add -A
git -C "$site" commit -q -m "Site built from $(git rev-parse --short HEAD)"
git -C "$site" push -f "$(git remote get-url origin)" gh-pages
rm -rf "$site"
