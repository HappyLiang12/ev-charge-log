#!/bin/sh
set -eu

if [ -f /data/.env ]; then
  set -a
  . /data/.env
  set +a
fi

mkdir -p "${WA_AUTH_DIR:-/data/auth}"
exec node /app/src/index.mjs
