# Money Flow Testing Guide

Use this guide when changing business logic or UI around the main Money Flow surfaces.

## Remote checks without production

Follow [remote setup](REMOTE_DEVELOPMENT.md) once. On prepared Linux, `npm run test:remote` runs the CI test suites sequentially with Playwright Chromium and a fresh PostgreSQL cluster. Use `MONEY_FLOW_BROWSER=chromium npm run test:browser` for the browser suite alone or `bash scripts/remote.sh postgres` for isolated SQL tests. The regular browser command still uses installed Chrome in CI. Use `npm run dev:remote` separately for manual acceptance, with its own temporary database.

## Expense Capture Reliability

With a THB budget and USD display, save a THB purchase, choose INR in Settings → Budget and currencies → Travel currency and try “кофе 200” in Telegram, Quick Capture and Siri. Check explicit USD, THB and IDR, mixed purchases, and review for “рупий”. Verify the full-month USD estimate in the budget card against stored conversions and the THB fallback. End the trip from the dashboard, reload and check the THB default, existing drafts, earlier purchases and a second user's settings. Simulate a failed save and confirm the picker restores the last saved currency.

For a budget currency switch, run `npm run test:remote`. In a synthetic Bangkok profile, preview THB to USD in December with INR travel enabled. Check the editable limit, cancellation after reload, concurrent confirmation and the transition at 17:00 UTC on December 31. Verify that “кофе 200” stays in INR, a December edit still uses THB, the January budget has no December top-ups, and the shared week uses the saved rate. Check follow-base and custom display preferences, a second profile, unavailable rates and both reserve blockers. For a device check, open the amount keyboard in Telegram and confirm that the explanation, final amount and both actions remain reachable.

In fullscreen Telegram on iPhone, pull down at the top of Plan, scroll Settings to the bottom and swipe between tabs. Check the bottom labels stay above the home indicator and the last row stays reachable. Open a currency search, dismiss the keyboard and check the viewport scale. Verify manual time zone selection after reload, the saved second currency after toggling budget-only display and separate Export and Privacy controls in both themes.

For an immediate switch, pay a January 1 plan in a synthetic Moscow profile and schedule February. Preview moving the switch to January, dismiss and reload. Verify February is intact. Confirm twice and check one change, the converted paid total, daily limit, refreshed History and unchanged December. On day 3 check a top-up, an expense already in the target currency, a changed expense after preview and a concurrent plan edit. At local midnight on day 4 an old immediate preview must fail and only next month should be offered.

Compare the first card across all four tabs at the top of the scroll area. In fullscreen, scroll the dashboard amount past Close and check that it fades under the header without a sharp cutoff. Verify that obscured buttons cannot be tapped and that fields scroll into view below the header. At 320 and 390 CSS pixels, open the Plan explanation, expand the reserve, try different payment schedules and open the last paid item's menu. Check that controls stay inside their card, the reserve amount shows the budget currency, and the edit dialog clears both Telegram controls and the home indicator.

Check “отель 350 индийских рупии”, “кофе триста индонезийских рупий”, “такси ₹80” and a mixed THB/INR/USD message. Bare “рупии” must offer INR and IDR without Smart Save or a model guess. Retry after a simulated provider outage with the same date and verify INR becomes available without restarting the server.

Run the browser regressions for Siri setup with an expired key, missing iCloud link, blocked link opener and a delayed preparation that finishes after closing the sheet. On iPhone also check import with a fresh key and the manual copy path. Never include a key in screenshots.

Run `npm run test:browser` with Google Chrome installed to exercise the production Mini App bundle against synthetic API responses. Cover both currency review forms, retries after losing the initial or final confirmation response, history edits with different device and profile timezones, and a one-off payment on the profile's first day of the month. The CI calendar checks run in UTC, New York and Kathmandu. The PostgreSQL suite checks the stored budget impact, permitted currencies, version conflicts and confirmation replay.

Run focused capture checks with `npm.cmd test -- packages/shared/test/parser.test.js apps/api/test/voiceMoneyNormalization.test.js apps/api/test/voiceTranscriber.test.js apps/api/test/telegram.test.js apps/api/test/repository.test.js apps/api/test/db.test.js`. Cover joined STT number/currency boundaries, spoken decimal wording, true whole-number preservation, Deepgram requests without smart formatting, privacy-minimal voice diagnostics, and loader edit/plain-edit/delete fallback without duplicate terminal messages. Terminal-delivery regressions must cover explicit failure and missing acknowledgements, fresh bounded standalone delivery after the shared edit/delete deadline, queue-level alerts and fresh failure-notification signals, no generic retry prompt after a committed save, no recovery/replay recreation of top-up or planned drafts after delivery exhaustion while completed regular captures remain intact, no duplicate save on replay, and continuation of the next same-user job. PostgreSQL coverage uses only the disposable integration database via `npm.cmd run test:integration:postgres`.

Capture-correlation coverage must prove that the durable capture row keeps one opaque key across initial processing, replay, and restart recovery; a stale-lease reclaim advances the attempt exactly once even under concurrency; large PostgreSQL IDs are formatted without JavaScript number precision loss; and terminal completion records `delivered` or `not_delivered` only after the delivery cascade settles. Logs and analytics must not include raw internal or Telegram IDs, input text, transcripts, or financial data.

Expense-evidence quota coverage must prove that download/validation failures consume nothing, the internal `users.id` reaches the image-analysis paid-provider gate, quota exhaustion prevents the OpenAI request and candidate creation, and concurrent/replayed Telegram message identity produces one durable reservation. Each distinct image call in a catch-up session consumes one image-analysis unit; CSV export is outside this allowance.

CSV export coverage must prove that untrusted text beginning with `=`, `+`, `-`, or `@`, including after leading whitespace or control characters, is emitted as text rather than a spreadsheet formula while ordinary amounts, dates, quoting, and delimiters remain unchanged.

Expense-evidence time coverage must prove that a recognized local date/time is converted with the user's IANA timezone before draft persistence, date-only evidence stays on its local calendar day, invalid or DST-gap/overlap values remain reviewable without an invented instant, previews render in the user's timezone, and duplicate checks use the same timezone for both saved expenses and unresolved drafts.

Expense-evidence review coverage must prove that aggregate photo/session summaries have no save action, legacy summary-save callbacks open visible review without saving, candidate financial actions are shown only with the rendered owned unresolved draft, duplicate reasons are visible, and missing or terminal drafts clear the keyboard instead of leaving a stale confirmation path.

## Exchange Rate Cache

Run `node --test apps/api/test/exchangeRates.test.js` for provider coverage and fallback behavior. A full synthetic provider catalogue must persist all distinct supported pairs in one parameterized write, preserving derived rates and best-effort cache failure handling. The disposable PostgreSQL smoke also checks full-catalogue insertion, conflict refresh, exact cache hits without network access, and historical fallback during a provider outage.

## Always Consider

- In RU and EN, compare the purchase estimate on Home and in Telegram with the same snapshot. Check reserve use, a shortfall and the final day. Confirm that text, voice and malformed questions never become expenses. Repeating opens a current draft and preserves the original.
- Cover small Telegram safe areas, masking, long Quick Capture reviews, mixed and unknown currencies, History filters and report links. A failed draft read must leave saved rows usable. Verify both cancelling a currency change and a server refusal followed by an unrelated settings save.
- On disposable PostgreSQL, test concurrent plan-link clicks, stale callbacks, prior-day linking, schedule protection, Undo, daily and advance reminder timing and trip boundaries. Verify the original expense survives unlinking. Simulate post-commit refresh and summary delivery failures.
- On devices, check iOS and Android keyboard insets, Siri installation on iPhone, real voice transcription, Telegram receipts, summary delivery and reminder actions. Synthetic browser tests and mocked Telegram calls do not cover those integrations.

- Monthly budget calculation.
- Budget top-up calculation on top of regular budgets, overrides, and partial-month budgets.
- Mid-month onboarding budget behavior.
- Planned payment occurrence logic.
- Planned create/update/disable mutations: live monthly obligations and forecast change immediately, an existing current-local-day opening snapshot and its `dayPlanLimit` remain fixed, a missing same-day snapshot uses the current active plan state, and the next local day creates a fresh snapshot.
- Planned disable lifecycle: transaction rollback safety, first-transition `disabled_at`, idempotent retries, ownership isolation, ordinary PATCH rejection of `active`, preserved payment/expense rows, and no duplicate lifecycle event.
- Planned archive/recreate lifecycle: read-only archive ownership, valid-payment aggregation, exact 404-before-payload error precedence, locked source recheck, reserve validation on the same transaction client, independent new IDs, repeated intentional recreate, no copied payment/expense rows, and unchanged archived source fields.
- Planned `starts_on`: migration `012` is additive and nullable with no backfill; `NULL` preserves legacy occurrences, while a value applies the same user-calendar filter in dashboard, reserve, reports, Pay, and Mini App helpers. Cover PostgreSQL `DATE` objects in a non-UTC process timezone.
- Mini App recreate synchronization: one POST per form session, mutation failure keeps the form retryable, HTTP `201` closes before refresh, and independent dashboard/archive refresh failures show a warning without reopening or retrying creation.
- Planned month summary: valid paid occurrences from active and disabled plans use actual same-user linked expense amounts; remaining includes only active unpaid occurrences; base/display paid, remaining, and total values reconcile after rounding.
- Planned payment undo: exact occurrence selection across weekly/twice-monthly/monthly/one-off plans; same-user link integrity; idempotent retry; closed reserve month rollback; archive-capable repository route; unchanged current-day opening snapshot; post-commit privacy-minimal analytics; exact-date Mini App controls with one-request lifecycle and RU/EN error text.
- User timezone behavior for today/yesterday, weeks, months, daily budget snapshots, planned payment dates, and reminders.
- Daily empty-day reminder guardrails: kill switch, rollout, 48-hour cap, idempotency, no-spending marks, and Telegram blocked/forbidden errors.
- Planned-payment reminder guardrails: production-default kill switch, configured local send hour, exact-occurrence idempotency, snooze-only notification changes, stale callbacks, RU/EN copy and styles, shared saved summary, Mini App best-effort card sync, and same-evening empty-day suppression.
- Quick Capture: durable `user_id + clientRequestId` replay for safe auto-save and review drafts, concurrent claims, parser-outside-transaction behavior, retained parser category provenance, and the final `saveDraftAsExpense()` idempotency boundary.
- iPhone Shortcut: bearer-token auth, durable `token_id + clientRequestId` replay, shared Smart Save classification, immediate safe save, shared-Inbox review results, and one financial fact after lost-response or concurrent retries. First delivery mirrors the existing Telegram saved receipt or draft preview/confirmation controls; a replay emits no second Telegram message. Regress clear RU/EN grocery input (`Кефир 11 рублей` / `Kefir 11 rubles`) from the former `needs_review` parser result to a saved result without weakening real ambiguity safeguards.
- Smart Save: shared eligibility across Mini App Quick Capture, Telegram text/voice, preview, and recovery mutation; durable Telegram `user_id + chat_id + message_id` replay; complete `pending`/`inbox` visibility; per-draft reclassification; preserved historical `spent_at`; closed-month skips; and retry/concurrency idempotency through `saveDraftAsExpense()`.
- Shortcut setup: dedicated Settings sheet, prepare first and copy/activate/open only from a second fresh tap, activation retry, failed copy/network preserving an existing active key, missing-URL retry/support state, and no raw key in initial HTML, persistence, logs, or analytics. A rejected/missing clipboard must not open iCloud; it offers the explicit Show key fallback with a temporary selectable read-only field, then Open Shortcut.
- Disabled planned payments.
- Weekly recurrence deduplication.
- Reserve logic.
- Dashboard cards and budget state display.
- Currency rounding and display currencies.
- Budget top-up confirm/undo idempotency, current-day snapshot invalidation, and reserve budget synchronization.
- Budget top-up month boundaries: current-month confirmation is allowed, previous-month button confirmation is rejected, and no leftover/top-up rolls over automatically.
- Weekly and monthly report period boundaries, delivery idempotency, dry-run backfill, blocked-bot behavior, and stale-`pending` recovery: no reclaim before 15 minutes, one automatic retry outside the normal send window, atomic concurrent claims, and terminal `delivery_outcome_unknown` after two attempts.
- Report accounting: paid planned actual linked amounts, budget top-ups as capacity, large one-offs inside total but outside daily projection, and hidden outside-budget block unless an existing model supplies it.
- Weekly report presentation: localized category names (no internal keys leaked in RU or EN), top-3 categories with percentages, up to five largest expenses, week-over-week comparison only when the previous week had spending, first-week handling, threshold-gated "what changed", needs-attention from unpaid planned payments (with stronger overdue wording), and a data-grounded takeaway that hides when unsupported.
- On a test bot in Telegram Desktop and mobile, open `/last` and save one test expense. Verify two CSS progress bars, a collapsed forecast, and category selection in the widget in light and dark themes. A webhook with an explicit update allowlist must include `widget_query`.
- Tap the name or amount, send the replacement in chat, and check that the same widget refreshes. Choose Keep first in the delete confirmation. On confirmation, check that the widget disappears and the bot replies to the original input when available. Verify that a foreign query cannot edit an expense and an ambiguous delivery does not send a second receipt. Simulate a definite widget rejection and verify that the classic summary keeps its category, edit, delete, and Mini App buttons.
- With the widget unavailable, save one regular INR expense while daily spending is below the limit and the forecast is below budget. Check Smart Save and draft confirmation with USD display before and after switching the budget from THB to USD. Verify the original INR amount, daily spending and limit, monthly spending, planned amount, free balance and forecast. Only the separate USD estimate disappears.

## Practical Test Pointers

- History feedback: verify search button and keyboard submission, loading/success/error/retry transitions, queued filter changes, empty results, and language changes during loading/error. Previous rows and totals must remain hidden until the final queued response completes, while errors stay in History. Use `node --test apps/miniapp/test/historyLoad.test.js apps/miniapp/test/history.test.js apps/miniapp/test/smokeAssets.test.js apps/miniapp/test/i18n.test.js` and mobile browser checks with synthetic responses.

- Budget and pace logic lives primarily in `packages/shared/src/budget.js` and `packages/shared/test/budget.test.js`.
- Currency support lives in `packages/shared/src/currencies.js`, Mini App currency helpers, and their tests. Cover mandatory ISO codes, exact aliases, unresolved ambiguous families, strict settings validation, and the no-fabricated-rate path for expanded currencies.
- Planned payment behavior is spread across shared parsing, API repository logic, Telegram callbacks, Mini App planned UI, and related tests. Lifecycle changes need canonical occurrence tests, repository and budget/reserve coverage, server archive/recreate/DELETE/PATCH contract coverage, pure Mini App interaction tests in RU and EN, and narrow-width visual verification of archive and recreate states.
- Timezone helpers live in `packages/shared/src/time.js` and are covered by `packages/shared/test/time.test.js`.
- Daily reminder behavior is covered by `apps/api/test/dailyReminderService.test.js`, repository tests, and Telegram callback tests.
- Planned-payment reminder behavior is covered by `apps/api/test/plannedPaymentReminderService.test.js`, `apps/api/test/plannedPaymentReminderCallback.test.js`, `apps/api/test/plannedPaymentReminderSync.test.js`, keyboard/config/repository tests, and the PostgreSQL smoke.
- Telegram editor text-input changes must cover prompt persistence, retry after validation errors, session cleanup on Cancel/Save/terminal actions, and a fresh editor card after successful input.
- Report behavior is covered by `apps/api/test/reportPeriods.test.js`, `apps/api/test/reportService.test.js`, `apps/api/test/reportFormat.test.js`, `apps/api/test/reportAnalytics.test.js`, `apps/api/test/reportKeyboards.test.js`, `apps/api/test/reportScheduler.test.js`, and repository delivery tests. Weekly comparison/changes/takeaway/needs-attention logic is unit-tested in `apps/api/test/reportAnalytics.test.js`, and the bilingual category label resolver in `packages/shared/test/categories.test.js`.
- Dashboard presentation is covered by Mini App dashboard, localization, pager state, and smoke asset tests. Cover all hero states (including a zero daily target), the mobile Budget and plan 2-by-2 grid, weekly remainder independent of the monthly free balance, editable recent-expense rows, and recognizable calendar/gear navigation icons. Verify horizontal drag tracking and commit/snapback across Dashboard, History, Plan, and Settings while vertical scrolling, inputs, sheets, editors, onboarding, deleted state, and edge resistance remain guarded. Visually verify RU and EN at 375, 390, and 430 CSS pixels with no horizontal overflow or clipped long labels, and confirm the themed root remains visible during iOS overscroll.
- Settings behavior, including current-month budget display and timezone controls, is covered by Mini App settings tests. Check the Siri & Shortcut sheet in RU/EN and light/dark at 375, 390, and 430 CSS pixels: it must keep vertical scrolling, preserve safe areas, and not clip its primary, reconfigure, manual-key, or Open Shortcut actions. On an iPhone, verify preparation alone does not open iCloud, Copy key and open Shortcut copies before network activation, and the manual fallback appears only after clipboard failure.
- Shortcut real-device acceptance includes the locked iPhone side-button path: Siri invokes `Занеси расход`, prompts **«Назовите расход»**, sends a clear expense without opening/unlocking the Mini App, says the terminal saved result, and stops listening. Keep every terminal branch free of a follow-up input, alert, or app-opening action; an action that opens an app requires unlock on a locked device.
- Voice budget top-up coverage should use digit transcriptions for MVP behavior; amount-word parsing needs a dedicated parser or LLM fallback test before being claimed.
- Router alias coverage must prove exact RU/EN tokens resolve to `gear`, reject partial-word matches, preserve category conflict precedence and decimal amounts, and run the three-expense Telegram burst without an OpenAI call inside the enabled cohort. `apps/api/test/telegramParserQueue.test.js` verifies mixed LLM-first/local-safe-second independent parsing; bot-level tests require B to finish parsing while A is pending, but save and terminal delivery follow A then B. Cover three captures, parser error, timeout, delayed admission, replay, failed delivery finalization, and restart recovery with an earlier unexpired lease. PostgreSQL smoke verifies retained completed/failed captures, head-only recovery, and stale-claim rejection.
- The offline queue benchmark is `node apps/api/scripts/benchmark-telegram-queue.js --delay-ms 20000`; its regression test is `apps/api/test/telegramQueueBenchmark.test.js`. B must finish parsing before the injected A failure, but its draft, save, and terminal response must follow A's terminal response. A long B mutation wait is expected ordering, not parser latency. Remaining device/data/production acceptance for #210/#235/#237 is tracked in [the capture checklist](operations/2026-10-05-capture-acceptance.md).
- Regular expense parser changes must run the synthetic RU/EN corpus in `packages/shared/testFixtures/expense-parser-regression-corpus.js`. The corpus contains invented phrases only and must cover `local_safe`, `local_reviewable`, diagnostic `local_rejected`, unambiguous multi-expense input, and protected high-risk intents.
- Parser routing tests must prove that `local_safe` stays local primary and category-only `local_reviewable` returns immediate review without OpenAI or paid usage inside the existing enabled rollout. Other review reasons and off/shadow/excluded modes retain their routes. Personal hints use internal `usageUserId`, three distinct explicitly human-confirmed drafts, exact descriptions and no conflicting current category. Cover isolation, edits/deletion, parser-provenance exclusion, 101-row abstention, bounded connection/query failure and unchanged financial fields. `categoryMemory.test.js` tests the lookup lifecycle; PostgreSQL smoke verifies real SQL/index and synthetic overhead. Telegram keeps its Telegram ID as the rollout identity, but paid-provider reservations must use internal `users.id`. High-risk intents keep LLM fallback or controlled reject; parser-provided `other` stays review-only. `J3 30 GEL` must retain `j3` as description and 30 as amount; embedded identifier digits must not become money or hide a second amount.
- Telegram privacy-boundary tests must cover `group` and `supergroup` messages plus callbacks. They must prove that expense parsing, CSV export, and admin-statistics lookup do not run outside a private chat, while the existing private-chat export and admin flows remain available.
- Historical parser audit coverage lives in `apps/api/test/parserAudit.test.js` and `apps/api/test/parserAuditScript.test.js`. It must prove read-only transaction/timeout/rollback behavior, dedicated safe database targeting, threshold floors, confirmed-category truth, RU/EN separation, and suppression of raw or identifying values.
- Historical alias additions require the focused category/parser tests and explicit negative/conflict cases for every alias. The [2026-10-05 review](operations/2026-10-05-parser-alias-review.md) records four exact RU additions, rejected ambiguity and already-supported phrases; it does not justify EN translations, wider stems or a rollout change.
- Historical shadow-adjudication coverage lives in `apps/api/test/shadowAdjudicationAudit.test.js` and `apps/api/test/shadowAdjudicationAuditScript.test.js`. It must prove that uncoupled historical critical disagreements remain `unadjudicable`, output only safe aggregate enums and field counts, use only a local copy/read replica, and enforce read-only transaction/timeout/rollback behavior.
- Synthetic model/prompt benchmark coverage lives in `apps/api/test/parserBenchmark.test.js` and `apps/api/test/parserBenchmarkScript.test.js`. Tests must inject parser/network dependencies; ordinary `npm.cmd test` must never call a real model API. Run the real benchmark only through the explicit `npm.cmd run parser:benchmark:api -- ...` command documented in `docs/expense-parser-audit-benchmark.md`.

## Postgres Integration Smoke Tests

Postgres integration tests are smoke tests for real SQL and migrations. They intentionally cover only critical repository flows, not every repository method.

Run them separately from the unit suite:

```powershell
docker run --rm --name money-flow-postgres-smoke `
  -e POSTGRES_DB=money_flow_test `
  -e POSTGRES_USER=postgres `
  -e POSTGRES_PASSWORD=postgres `
  -p 127.0.0.1:5432:5432 `
  postgres:17
```

Only proceed after the new container has started on that exact port. A bind failure could mean an existing database is listening. In another shell:

```powershell
$env:NODE_ENV = "test"
$env:DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:5432/money_flow_test"
npm.cmd run test:integration:postgres
```

The runner lives at `apps/api/integration/postgres-smoke.js` so `npm.cmd test` does not discover it by accident.

The suite refuses to run unless `DATABASE_URL` points at localhost/127.0.0.1 and the database name contains `test`. It resets the disposable database schema, applies the real migration runner, checks that a second migration pass is safe with the migration ledger, and then runs smoke coverage for:

- new Telegram user persistence and defaults;
- confirmed draft expense save/read;
- Telegram capture replay plus mixed Smart Save recovery, including ambiguous and closed-month drafts, repeat mutation, and preserved historical dates;
- explicit review acceptance for parser `needs_review`, parser `other`, historical multi-currency dates, batch retry/concurrency, and draft/item recovery counts without weakening strict Smart Save;
- dashboard budget summary over real rows;
- planned payment create/list/pay/undo/deactivate/archive/recreate/reminder state, including migrations `011`–`013`, `disabled_at`, nullable `starts_on`, durable exact-occurrence delivery and snooze, exact payment-link undo with closed-month rollback and idempotent retry, transactional and idempotent disable, archive aggregates, independent recreate with transaction-client reserve validation, preserved paid history, PostgreSQL calendar-date semantics, same-day snapshot stability, immediate live month recalculation, and next-local-day snapshot creation;
- reserve create/read through dashboard state;
- expense edit/delete and recalculated totals;
- transactional account deletion, privacy-sensitive row cleanup, safe audit metadata, and global exchange-rate preservation;
- timezone day/month boundaries with fixed dates.
- Telegram input-session atomic completion, rollback, prompt persistence, and target-specific terminal cleanup.

GitHub Actions runs the same command in the `Postgres integration smoke` job with a disposable `postgres` service and this test-only URL:

```text
DATABASE_URL=postgres://postgres:postgres@localhost:5432/money_flow_test
```

## Before Marking Business Logic Ready

Run the relevant focused tests first, then run the full test suite:

```powershell
npm.cmd test
```

For UI work, also use the local acceptance sandbox described in `README.md` and check the affected dashboard/settings/planned-payment flows on narrow mobile widths. Archive/recreate changes require RU and EN screenshots of the expanded archive and recreate form at iPhone 11 and iPhone 14 Pro widths, including long synthetic text, a large synthetic amount, multiple saved payments, and a legacy null disable date. Verify no horizontal scroll, clipped text, overflowing buttons, or active controls on archived rows.

## Mini App Startup Performance

- Keep ordinary Dashboard startup independent from History. The first History request belongs to the first History tab activation; deep-linked History waits for that one request and concurrent activations reuse the same in-flight promise.
- `index.html` must acknowledge Telegram with `WebApp.ready()` and `expand()` before the main ES module graph evaluates. The module owns the remaining safe-area, theme, fullscreen, swipe, and event-listener setup and must not repeat those bootstrap calls.
- `/api/dashboard` exposes privacy-safe phase durations through `Server-Timing`. A request over the startup threshold emits one structured warning containing only the route, status, and aggregate timings; never add init data, Telegram IDs, tokens, or user/financial payloads.
- After Dashboard becomes usable, the Mini App sends one best-effort authenticated `/api/startup-timing` report. Slow client logs contain only allowlisted numeric durations for Telegram SDK, SDK resource download, app bootstrap, navigation TTFB, app/CSS resources, Dashboard request/render, and total startup; reporting must never delay or fail Dashboard.
- Preserve reserve reconciliation and financial-month locks while profiling. `Server-Timing` must distinguish `reserve_user_lock`, `reserve_past_lock`, `financial_month_lock`, `reserve_rollover`, `reserve_current_lock`, and `reserve_template_lock` so the aggregate `reserve` duration cannot hide a blocking row lock. Any later lock-strategy change requires a real PostgreSQL concurrency regression in addition to unit coverage.
- Production serves the Mini App from `apps/miniapp/dist`: `npm run build:miniapp` must collapse the source module graph into one versioned `app.js` bundle. Local development and unit tests continue to use the modules in `apps/miniapp/src`.
- Static HTML and unversioned development modules must revalidate. Only assets with an explicit deployment version query may receive immutable one-year caching, and the root JS/CSS versions must advance together.
- Start the versioned CSS and root module fetches before the blocking external Telegram SDK, but keep root module execution after `WebApp.ready()`/`expand()` so authentication and Telegram lifecycle ordering remain unchanged.
- For browser diagnostics, append `debugStartup=1` and inspect `window.__moneyFlowStartupTimings`. Record the environment with before/after numbers; local browser timings are not a substitute for a real Telegram mobile launch.

## Product Analytics Contracts

- Test new-user funnels with `users.created_at` as the cohort anchor and require entry events at or after account creation.
- Test activation against the first `expense_saved`, including event ordering after `bot_started` or `miniapp_opened`.
- Cover mature D1 `[24h, 48h)` and D7 `[6d, 8d)` denominators, meaningful return activity, and empty-cohort rendering.
- Cover Habit grouping with the current `users.timezone`, report-click delivery validation, unique-user CTR, anonymous deletion counts, and missing legacy attribution.
- `## User Release Notes` contains only user-visible changes; exclude internal SQL, index implementation, and event taxonomy details.

## Independent Telegram parsing (#233)

Run `node --test apps/api/test/telegramJobQueue.test.js apps/api/test/telegramParserQueue.test.js apps/api/test/telegramIndependentCapture.test.js apps/api/test/telegramStatefulQueue.test.js apps/api/test/telegram.test.js apps/api/test/expenseDraftService.test.js apps/api/test/expenseParser.test.js`. A slow A holds an injected parse delay while local-safe B becomes parsed-ready but cannot persist or deliver a terminal result. Releasing A must produce save A, terminal A, save B, terminal B. Cover barriers, capture replay/restart, cancellation settlement, active timeout excluding ordered wait, capacity reservations and unchanged parser policies.

Run `node apps/api/scripts/benchmark-telegram-queue.js` for the 20-second synthetic provider-delay experiment. Report parse wait, mutation wait, delivery and end-to-end durations separately, without input text, user identifiers or money values. This is a lab check with mocked fast persistence/Telegram, not a latency promise.

The disposable PostgreSQL smoke suite also covers concurrent ready draft saves, reserve/snapshot integrity and closed-month or conversion-input changes during delayed exchange-rate preparation. Never run it against a persistent database.

Timing compatibility: `processingTotalMs` / `activeProcessingMs` remain worker time; `endToEndTotalMs` remains queue wait plus worker time. `parseWaitMs` is the queue wait before starting the worker, `mutationWaitMs` measures the serialization wait, and `telegramResponseMs` covers Telegram requests. New `admissionMs` exposes pre-queue checks (including local eligibility evaluation); `captureEndToEndMs` includes those checks and reports the whole update duration. The benchmark measures dispatch-to-terminal time separately.
