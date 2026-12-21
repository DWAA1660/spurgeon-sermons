#!/bin/sh
set -e

npm ci --omit=dev

export HOST="${HOST:-0.0.0.0}"
export PORT="${SERVER_PORT:-${PORT:-4175}}"
export SPURGEON_ORIGIN="${SPURGEON_ORIGIN:-https://spurgeon.faithcentral.app}"
exec node server.mjs
