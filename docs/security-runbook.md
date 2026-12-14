# Money Flow Security Runbook

## Development and release access

Use [disposable development data](REMOTE_DEVELOPMENT.md) in hosted tasks. Keep SSH keys and server passwords outside the checkout, including ignored env files. Git ignores do not protect files from local tools or remove earlier commits. Review screenshots and exports before sharing.

Before delegating write access, check the GitHub branch rules for `master`, the allowed deployment branches for `production`, and the scope of Actions secrets. Prefer a PR with required CI checks, environment-scoped deploy secrets and a verified `PROD_SSH_KNOWN_HOSTS`. Coordinate changes with the release owner so authorized rollbacks still work.

## Production Layout

- App directory: `/opt/money-flow`
- Runtime env: `/opt/money-flow/.env.production`
- Postgres backups: `/opt/money-flow/backups/postgres` (custom-format `.dump`)
- Backup script: `/opt/money-flow/scripts/backup-postgres.sh` (committed in repo)
- Restore script: `/opt/money-flow/scripts/restore-postgres.sh` (committed in repo)
- Backup cron: `/etc/cron.d/money-flow-backup`
- SSH hardening: `/etc/ssh/sshd_config.d/99-money-flow-hardening.conf`

Do not print `.env.production` in shared logs. Use targeted `grep '^KEY='` only for non-secret flags.

## Rotate Secrets

1. Rotate the provider key in its console:
   - Telegram BotFather: bot token
   - OpenAI: project API key
   - Deepgram: API key
2. Only for an explicitly authorized production operation, use the operator's SSH configuration outside the development environment.

```bash
ssh money-flow-production  # example alias in the operator's private SSH config
```

3. Edit `/opt/money-flow/.env.production` and replace the relevant values:

```bash
nano /opt/money-flow/.env.production
chmod 600 /opt/money-flow/.env.production
```

Production must keep `TELEGRAM_WEBHOOK_SECRET` non-empty and `REQUIRE_TELEGRAM_INIT_DATA=true`.

4. If the Telegram token or webhook secret changed, reset the webhook:

```bash
cd /opt/money-flow
set -a
. ./.env.production
set +a
curl -fsS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -d "url=https://${APP_DOMAIN}/telegram/webhook" \
  -d "secret_token=${TELEGRAM_WEBHOOK_SECRET}"
```

5. Restart the API:

```bash
cd /opt/money-flow
docker compose --env-file .env.production -f compose.prod.yml up -d api
curl -fsS http://127.0.0.1:3000/health
```

## Backup

Backups run daily at `02:15` server time and keep files for 14 days. Dumps are
custom-format (`pg_dump -Fc`), restorable with `pg_restore`, named
`moneyflow-postgres-YYYY-MM-DD_HH-MM-SS.dump` under
`/opt/money-flow/backups/postgres`. Dump files are `0600`; keep that directory
non-broadly-readable.

The deploy creates and validates a fresh dump before it mutates production
containers. If backup creation or validation fails, deploy stops and the
currently running containers remain untouched. The repository and deploy
workflow never modify the production scheduler automatically.

Install and verify the supported cron configuration manually:

```bash
cd /opt/money-flow
sudo ./scripts/install-postgres-backup-cron.sh
sudo ./scripts/install-postgres-backup-cron.sh --check
ls -lht /opt/money-flow/backups/postgres | head
journalctl -u cron --since today --no-pager | grep money-flow
tail -n 100 /opt/money-flow/logs/postgres-backup.log
```

Only after `--check` succeeds and an automatic run is observed may you manually
retire `/opt/money-flow/backup-postgres.sh`. Do not delete or rename that
legacy script automatically.

Create a manual backup (sources `.env.production` + uses `compose.prod.yml`):

```bash
cd /opt/money-flow
ENV_FILE=.env.production COMPOSE_FILE=compose.prod.yml ./scripts/backup-postgres.sh
ls -lh /opt/money-flow/backups/postgres | tail
```

Check backup archive integrity (`pg_restore --list` exits non-zero on a corrupt
archive). The `.dump` is on the host, so copy it into the postgres container
first (custom format requires a seekable file):

```bash
cd /opt/money-flow
set -a; . ./.env.production; set +a
f=/opt/money-flow/backups/postgres/moneyflow-postgres-YYYY-MM-DD_HH-MM-SS.dump
docker compose --env-file .env.production -f compose.prod.yml cp "$f" postgres:/tmp/check.dump
docker compose --env-file .env.production -f compose.prod.yml exec -T postgres pg_restore --list /tmp/check.dump | head
docker compose --env-file .env.production -f compose.prod.yml exec -T postgres rm -f /tmp/check.dump
```

## Restore Drill

Use this to verify a backup without touching the production database. The
committed restore script refuses the application database unless you set
`RESTORE_CONFIRM_PRODUCTION=yes`.

```bash
cd /opt/money-flow
f=/opt/money-flow/backups/postgres/moneyflow-postgres-YYYY-MM-DD_HH-MM-SS.dump
ENV_FILE=.env.production COMPOSE_FILE=compose.prod.yml \
RESTORE_TARGET_DB=money_flow_restore_check \
  ./scripts/restore-postgres.sh "$f"
```

The script drops/recreates `money_flow_restore_check`, runs `pg_restore`, and
prints per-table row counts. Clean up afterwards:

```bash
cd /opt/money-flow
set -a; . ./.env.production; set +a
docker compose --env-file .env.production -f compose.prod.yml exec -T postgres \
  psql -U "$POSTGRES_USER" -d postgres -c 'DROP DATABASE IF EXISTS money_flow_restore_check;'
```

For a fully automated backup→restore→verify drill, run
`scripts/test-postgres-restore.sh` (see `docs/deployment-runbook.md`).

## Security Checks

```bash
cd /opt/money-flow
./scripts/prod-security-check.sh
```

Manual equivalent:

```bash
cd /opt/money-flow
curl -fsS http://127.0.0.1:3000/health
curl -sS -o /tmp/direct-dashboard.out -w '%{http_code}\n' \
  'http://127.0.0.1:3000/api/dashboard?telegramUserId=100001'
curl -sS -o /tmp/webhook-no-secret.out -w '%{http_code}\n' \
  -X POST http://127.0.0.1:3000/telegram/webhook \
  -H 'content-type: application/json' \
  -d '{}'
ss -lntp | grep -E ':(3000|5432) ' || true
```

Expected:

- `/health` returns `{"ok":true}`
- direct dashboard without Telegram `initData` returns `400` when `REQUIRE_TELEGRAM_INIT_DATA=true`
- webhook without Telegram secret returns `401`
- port `3000` is bound to `127.0.0.1`; Postgres is not exposed on the host
- the Docker compose network gateway that the `api` container sees is listed in `TRUSTED_PROXY_IPS` (so the rate limiter trusts `X-Forwarded-For`); the check fails with the discovered gateway if it is missing
