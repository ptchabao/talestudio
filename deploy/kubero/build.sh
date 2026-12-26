#!/bin/sh
# Kubero « plain » build: Kubero clones the repo into /app, then runs this in a Node image.
set -e
cd "$(dirname "$0")/../.."
export NEXT_TELEMETRY_DISABLED=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NODE_OPTIONS=--max-old-space-size=2048
# npx instead of corepack: the run container is a fresh image and shares only /app.
npx --yes pnpm@10.18.0 install --frozen-lockfile --store-dir /tmp/pnpm-store
cd apps/web && ./node_modules/.bin/next build
