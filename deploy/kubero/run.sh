#!/bin/sh
# One pod runs migrations, the Temporal worker and the web app. Split them when load requires it.
set -e
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
export NODE_ENV=production NEXT_TELEMETRY_DISABLED=1

# Burned-in subtitles need a font; the slim Node image ships none.
apt-get update -qq && apt-get install -y -qq --no-install-recommends fontconfig fonts-dejavu-core ca-certificates >/dev/null || echo "[run] fonts not installed: subtitles will be blank"

cd "$ROOT/packages/db"
n=0
until node node_modules/drizzle-kit/bin.cjs migrate; do
  n=$((n + 1)); [ "$n" -ge 20 ] && exit 1
  echo "[run] database not ready, retrying"; sleep 3
done

cd "$ROOT/apps/worker"
(
  until ./node_modules/.bin/tsx "$ROOT/packages/storage/src/setup.ts"; do echo "[run] storage not ready, retrying"; sleep 10; done
  # The worker is restarted if it stops, e.g. while Temporal is still starting.
  while true; do ./node_modules/.bin/tsx src/worker.ts || true; echo "[run] worker stopped, restarting"; sleep 5; done
) &

cd "$ROOT/apps/web"
exec ./node_modules/.bin/next start -p 3000
