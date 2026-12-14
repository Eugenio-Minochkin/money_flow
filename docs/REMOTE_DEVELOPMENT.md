# Money Flow in Codex Cloud

Use a private, reusable [Codex Cloud environment](https://learn.chatgpt.com/docs/environments/cloud-environments) attached only to `Eugenio-Minochkin/money_flow`. A hosted task can run with the laptop off. The same commands work on a separate disposable Debian or Ubuntu machine. There is no dependency on a developer's MCP servers, chat history, Docker volumes, VPN or SSH configuration.

## Prepare once

1. On the web or desktop choose **Work in → Cloud → Create environment**. Connect GitHub, select this repository and start setup from the reviewed revision on `master`. For a first trial on a published task branch, select that revision explicitly.
2. Use a fresh Linux workspace with Bash, Git, Node.js from [`.nvmrc`](../.nvmrc) and npm. Install the PostgreSQL **server** package and `postgresql-common` for `pg_virtualenv`. Prefer PostgreSQL 17 as in CI. The local Compose version is 16. Use a single server version in the environment. No running database service is required.
3. Leave app variables, HTTP secrets and private networking empty. Keep full internet access off. Allow GitHub for repository operations, package managers for system and npm packages, and the Playwright download hosts during setup. Check redirects in setup logs if downloads are blocked. Do not attach the production machine, local folders, SSH agent or a database. Use synthetic examples in prompts, issues, logs and screenshots.
4. Use the install commands below from the repository root. For an image missing PostgreSQL, install it once during setup, for example `apt-get update && apt-get install -y postgresql-17 postgresql-common` as root on Debian 13. On Ubuntu use the available server package. Browser OS dependencies also need installation privileges. Run npm and the browser installer as the same user that will run tests.

```bash
set -e
node -v
command -v pg_virtualenv
command -v createdb
npm ci
node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium
```

5. Run `npm run test:remote` once. For **Start skill**, tell Codex to start `npm run dev:remote` when a live demo is needed, keep it running in a terminal, then check `/health` and `/dev/state` as below. Stop the demo before publishing the environment. Review setup, save and **Publish** privately. Start a new cloud task to check the saved setup. After runtime, browser or lockfile changes, update the install and republish. A checkout refresh alone may leave old dependencies.

## Run and verify

| Need | Command from the repository root |
| --- | --- |
| Unit tests, no DB or browser | `npm test` |
| One test file | `node --test apps/api/test/devTelegram.test.js` |
| Mini App bundle | `npm run build:miniapp` |
| Browser tests with synthetic API and Telegram SDK | `MONEY_FLOW_BROWSER=chromium npm run test:browser` |
| Real migrations and PostgreSQL smoke only | `bash scripts/remote.sh postgres` |
| Unit, three calendar timezones, browser and SQL checks | `npm run test:remote` |
| API, simulator and populated Mini App | `npm run dev:remote` |

The [launcher](../scripts/remote.sh) starts a new [temporary PostgreSQL cluster](https://manpages.debian.org/trixie/postgresql-common/pg_virtualenv.1.en.html) for SQL tests or the demo. It drops inherited DB and app settings, creates a fresh database and passes its loopback address directly to Node. It does not read `.env`. The demo migrates and seeds fake data. Stop with Ctrl+C to discard the cluster. Stop the demo before a full test run if ports conflict. Never substitute a persistent database, even if its name contains `test`.

In a second terminal inside the same task, verify both the database connection and seed.

```bash
node --input-type=module <<'JS'
import assert from "node:assert/strict";
const get = async path => (await fetch("http://127.0.0.1:3000" + path)).json();
const health = await get("/health");
assert.ok(health.ok && health.db);
const state = await get("/dev/state");
assert.ok(state.recentExpenses.length && state.drafts.length && state.plannedExpenses.length);
JS
```

Open [the simulator](http://127.0.0.1:3000/dev) **in the task browser**. Send `coffee 70 baht`, check the final reply and buttons, then open [the demo Mini App](http://127.0.0.1:3000/?telegramUserId=100001). Verify the new expense in History and check the affected screen at 390 × 844. Report results and share synthetic screenshots in the task. A phone's own localhost points to the phone. Never publish the unsigned demo, tunnel it, or set a real Telegram webhook.

The browser tests intercept all requests. The live demo can try the external Telegram SDK and public FX providers. With restricted networking, test same-currency examples and use mocks for provider-specific cases. Device WebView behavior, real voice transcription, live exchange rates and delivery to Telegram require separate acceptance. See [testing guidance](TESTING_GUIDE.md) and [remaining device checks](operations/2026-10-05-capture-acceptance.md).

## Find the code

| Area | Start here |
| --- | --- |
| Product vocabulary, budget rules and UI | [CONTEXT.md](../CONTEXT.md), [product](PRODUCT_CONTEXT.md), [domain](DOMAIN_RULES.md), [decisions](DECISIONS.md), [UI](UI_PRINCIPLES.md) |
| HTTP, Telegram, simulator | [server.js](../apps/api/src/server.js) wires routes and services. [devRoutes.js](../apps/api/src/devRoutes.js) passes fake updates to [telegram.js](../apps/api/src/telegram.js). |
| Parsing and money calculations | [expenseDraftService.js](../apps/api/src/expenseDraftService.js), [expenseParser.js](../apps/api/src/expenseParser.js) and [shared modules](../packages/shared/src) |
| SQL and migrations | [repository.js](../apps/api/src/repository.js), [db.js](../apps/api/src/db.js) and [ordered migrations](../apps/api/migrations) |
| Mini App | [source modules](../apps/miniapp/src), [esbuild bundle](../apps/miniapp/build.mjs) and [browser tests](../apps/miniapp/integration/editor-browser.js) |

## From phone to release

Open Codex on mobile and select this published cloud environment. Start a new task for a new change. Continue the same task for uncommitted work. For example:

> Read AGENTS.md. Reproduce [issue] on synthetic data, add a regression test, make a focused fix and run npm run test:remote. For UI changes show the affected screen. Report the branch, commit, tests and limitations. Stop before push, merge or deployment.

When publication is authorized, use a short-lived `codex/…` branch and a draft PR into `master`. Review the diff, required PR notes and both GitHub Actions jobs (**Test** and **Postgres integration smoke**). Keep production credentials in the deployment system. Do not run **Run workflow** for verification. A merge is a release decision. A push to `master` starts [CI and Deploy](../.github/workflows/deploy.yml), which can deploy over SSH after both jobs succeed. Follow the [runbook](deployment-runbook.md) for release and rollback.
