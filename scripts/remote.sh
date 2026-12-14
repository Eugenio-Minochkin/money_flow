#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  dev|postgres) ;;
  test)
    npm test
    for zone in UTC America/New_York Asia/Kathmandu; do
      TZ="$zone" node --test apps/miniapp/test/{history,planned,formatters}.test.js
    done
    MONEY_FLOW_BROWSER=chromium npm run test:browser
    ;;
  *) echo "Usage: bash scripts/remote.sh dev|test|postgres" >&2; exit 2 ;;
esac

# Only the temporary cluster supplies connection settings. Never source .env or
# inherit credentials (even a localhost DATABASE_URL could be an SSH tunnel).
exec env -i PATH="$PATH" LANG=C.UTF-8 pg_virtualenv -t -o listen_addresses=localhost bash -euc '
  export PGHOST=127.0.0.1 NODE_ENV=test
  createdb money_flow_test
  export DATABASE_URL="postgres://127.0.0.1:${PGPORT:?}/money_flow_test"
  if [[ "$1" == dev ]]; then
    export MINI_APP_URL=http://127.0.0.1:3000
    node apps/api/scripts/dev-reset.js
    exec node apps/api/src/server.js
  fi
  exec node --test apps/api/integration/postgres-smoke.js
' remote "$1"
