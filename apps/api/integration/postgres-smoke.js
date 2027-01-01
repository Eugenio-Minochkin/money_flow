import { monthlyPeriodForSend, weeklyPeriodForSend } from "../src/reportPeriods.js";
import test from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

import { migrate } from "../src/db.js";
import { normalizePlannedDateKey } from "../src/plannedOccurrenceDates.js";
import { createRepository, DraftCanceledError } from "../src/repository.js";
import { createMiniAppQuickCaptureDraft, createShortcutExpenseDraft, createTelegramExpenseDraft } from "../src/expenseDraftService.js";
import { createExchangeRateProvider } from "../src/exchangeRates.js";
import { SUPPORTED_CURRENCY_CODES } from "../../../packages/shared/src/currencies.js";
import { createExpenseParser } from "../src/expenseParser.js";
import { createExpenseEvidenceAnalyzer } from "../src/expenseEvidenceAnalyzer.js";
import { createExpenseEvidenceImportService } from "../src/expenseEvidenceImportService.js";
import { createExpenseEvidenceSessionService } from "../src/expenseEvidenceSessionService.js";
import { createCategoryMemoryLookup } from "../src/categoryMemory.js";
import { createPaidProviderUsageGate } from "../src/paidProviderUsage.js";
import { createPlannedPaymentReminderService } from "../src/plannedPaymentReminderService.js";
import { processMiniAppQuickCapture } from "../src/quickCapture.js";
import { createReportService } from "../src/reportService.js";
import { processShortcutCapture } from "../src/shortcutCapture.js";
import { acceptReviewRecovery, previewSmartSaveRecovery, saveSmartSaveRecovery } from "../src/smartSaveRecovery.js";
import { createTelegramBot } from "../src/telegram.js";
import { createVoiceTranscriber } from "../src/voiceTranscriber.js";

const { Pool } = pg;
const __dirname = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(__dirname, "../migrations");
const databaseUrl = process.env.DATABASE_URL;

assertSafeTestDatabase(databaseUrl);

const pool = new Pool({ connectionString: databaseUrl });
const repo = createRepository(pool);

test.before(async () => {
  await resetPublicSchema();
  await migrate({ pool, migrationsDir, logger: quietLogger });
  await migrate({ pool, migrationsDir, logger: quietLogger });

  const applied = await pool.query("SELECT filename FROM schema_migrations ORDER BY filename");
  assert.deepEqual(
    applied.rows.map((row) => row.filename),
    ["001_initial.sql", "002_draft_confirm_flow.sql", "003_budget_topups.sql", "004_report_deliveries.sql", "005_exchange_rates.sql", "006_feedback.sql", "007_account_deletion.sql", "008_product_analytics.sql", "009_telegram_expense_editor.sql", "010_telegram_editor_prompt_message.sql", "011_planned_expense_disabled_at.sql", "012_planned_expense_starts_on.sql", "013_planned_payment_reminders.sql", "014_quick_access_tokens.sql", "015_quick_capture_safety.sql", "016_quick_access_token_single_active.sql", "017_telegram_expense_capture_safety.sql", "018_display_currency_follows_base.sql", "019_paid_provider_usage.sql", "020_expense_evidence_imports.sql", "021_expense_evidence_sessions.sql", "022_telegram_capture_inbox.sql", "023_telegram_capture_terminal_failures.sql", "024_paid_provider_image_analysis.sql", "025_report_delivery_recovery.sql", "026_category_memory_lookup.sql", "027_travel_currency.sql", "028_plan_link.sql", "029_travel_periods.sql", "030_reminder_preferences.sql", "031_budget_currency_changes.sql"]
  );

  const sessions = await pool.query(`
    SELECT user_id, target_type, target_id, item_index, field, status,
           chat_id, message_id, language, expires_at, late_input_consumed_at
    FROM telegram_input_sessions WHERE false
  `);
  assert.equal(sessions.fields.length, 11);

  const sessionConstraint = await pool.query(`
    SELECT pg_get_constraintdef(oid) AS definition
    FROM pg_constraint
    WHERE conrelid = 'telegram_input_sessions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%status%'
  `);
  assert.ok(sessionConstraint.rows.some((row) => row.definition.includes("processing")));
  const busyIndex = await pool.query(`
    SELECT indexdef
    FROM pg_indexes
    WHERE tablename = 'telegram_input_sessions'
      AND indexname = 'telegram_input_sessions_one_busy_user_idx'
  `);
  assert.match(busyIndex.rows[0]?.indexdef ?? "", /processing/);

  const expenses = await pool.query("SELECT updated_at FROM expenses WHERE false");
  assert.equal(expenses.fields.length, 1);
});

test.beforeEach(async () => {
  await truncateDomainTables();
});

test.after(async () => {
  await pool.end();
});

test("category memory trusts three distinct user-confirmed drafts, normalizes exact text, and uses its index", async (t) => {
  const user = await createSmokeUser(990216);
  const description = "Coffee   Shop";
  for (let index = 0; index < 3; index += 1) {
    await saveExpense(user.id, 990216, { description, category_slug: "food_cafe", category_source: "user" });
  }
  const lookup = createCategoryMemoryLookup(pool);

  assert.equal(await lookup({ userId: user.id, description: "  coffee shop " }), "food_cafe");
  assert.equal(await lookup({ userId: user.id, description: "coffee shoppe" }), null);

  const index = await pool.query(`
    SELECT indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'expenses'
      AND indexname = 'expenses_user_description_memory_idx'
  `);
  assert.match(index.rows[0]?.indexdef ?? "", /md5\(lower\(btrim\(regexp_replace\(description/);
  const client = await pool.connect();
  let plan;
  try {
    await client.query("BEGIN");
    // The fixture has only three rows, where PostgreSQL normally prefers a sequential scan.
    // Disable it locally so this smoke check verifies that the expression can use the intended index.
    await client.query("SET LOCAL enable_seqscan = off");
    const explained = await client.query({
      text: `EXPLAIN (COSTS OFF) SELECT id FROM expenses
        WHERE user_id = $1
          AND md5(lower(btrim(regexp_replace(description, '[[:space:]]+', ' ', 'g'))))
            = md5(lower(btrim(regexp_replace($2::text, '[[:space:]]+', ' ', 'g'))))`,
      values: [user.id, description]
    });
    plan = explained.rows.map((row) => row["QUERY PLAN"]).join("\n");
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }
  assert.match(plan, /expenses_user_description_memory_idx/);

  const timings = [];
  for (let index = 0; index < 30; index += 1) {
    const started = performance.now();
    assert.equal(await lookup({ userId: user.id, description }), "food_cafe");
    timings.push(performance.now() - started);
  }
  timings.sort((left, right) => left - right);
  const p50 = timings[Math.floor((timings.length - 1) * 0.5)];
  const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
  t.diagnostic(`category memory warm synthetic lookups: n=30 p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms`);
});

test("category memory needs three distinct drafts and replay does not add evidence", async () => {
  const user = await createSmokeUser(990217);
  const first = await saveExpense(user.id, 990217, { description: "Coffee", category_slug: "food_cafe", category_source: "user" });
  const second = await saveExpense(user.id, 990217, { description: "Coffee", category_slug: "food_cafe", category_source: "user" });
  const lookup = createCategoryMemoryLookup(pool);

  assert.equal(await lookup({ userId: user.id, description: "Coffee" }), null);
  const replay = await repo.saveDraftAsExpense(first.draft_id, 990217);
  assert.equal(replay.alreadySaved, true);
  assert.equal(await lookup({ userId: user.id, description: "Coffee" }), null);

  await saveExpense(user.id, 990217, { description: "Coffee", category_slug: "food_cafe", category_source: "user" });
  assert.equal(await lookup({ userId: user.id, description: "Coffee" }), "food_cafe");
  assert.notEqual(first.draft_id, second.draft_id);
});

test("category memory is isolated by user and ignores parser-selected categories", async () => {
  const owner = await createSmokeUser(990218);
  const other = await createSmokeUser(990219);
  for (let index = 0; index < 3; index += 1) {
    await saveExpense(owner.id, 990218, { description: "Taxi", category_slug: "transport", category_source: "user" });
    await saveExpense(other.id, 990219, { description: "Taxi", category_slug: "transport", category_source: "parser" });
  }
  const lookup = createCategoryMemoryLookup(pool);

  assert.equal(await lookup({ userId: owner.id, description: "Taxi" }), "transport");
  assert.equal(await lookup({ userId: other.id, description: "Taxi" }), null);
});

test("category memory lets even ineligible conflicting rows veto a hint", async () => {
  const user = await createSmokeUser(990220);
  for (let index = 0; index < 3; index += 1) {
    await saveExpense(user.id, 990220, { description: "Groceries", category_slug: "food_groceries", category_source: "user" });
  }
  await saveExpense(user.id, 990220, { description: "Groceries", category_slug: "transport", category_source: "parser" });

  assert.equal(await createCategoryMemoryLookup(pool)({ userId: user.id, description: "Groceries" }), null);
});

test("deleting an expense removes its category-memory evidence", async () => {
  const user = await createSmokeUser(990221);
  const expenses = [];
  for (let index = 0; index < 3; index += 1) {
    expenses.push(await saveExpense(user.id, 990221, { description: "Lunch", category_slug: "food_cafe", category_source: "user" }));
  }
  const lookup = createCategoryMemoryLookup(pool);

  assert.equal(await lookup({ userId: user.id, description: "Lunch" }), "food_cafe");
  await repo.deleteExpenseForTelegramUser(expenses[0].id, 990221, new Date("2026-06-25T12:00:00Z"));
  assert.equal(await lookup({ userId: user.id, description: "Lunch" }), null);
});

test("saved category edits immediately veto stale personal hints", async () => {
  const user = await createSmokeUser(990223);
  const rows = [];
  for (let i = 0; i < 3; i += 1) rows.push(await saveExpense(user.id, 990223, { description: "J3", category_slug: "sport_activities" }));
  const lookup = createCategoryMemoryLookup(pool);
  assert.equal(await lookup({ userId: user.id, description: "j3" }), "sport_activities");
  await repo.updateExpenseForTelegramUser(rows[0].id, 990223, { category_slug: "gear" }, new Date("2026-06-25T12:00:00Z"));
  assert.equal(await lookup({ userId: user.id, description: "j3" }), null);
});

test("category memory abstains when an exact phrase has more than 100 matching rows", async () => {
  const user = await createSmokeUser(990222);
  const item = {
    amount: 100,
    currency: "THB",
    description: "Bulk synthetic phrase",
    category_slug: "food_cafe",
    category_source: "user",
    needs_review: false,
    tags: [],
    spent_at: "2026-06-24T05:00:00.000Z",
    budget_impact: "regular"
  };
  await pool.query(`
    WITH inserted_drafts AS (
      INSERT INTO drafts (user_id, status, source_text, items, confirmed_at)
      SELECT $1, 'confirmed', 'synthetic category-memory fixture', jsonb_build_array($2::jsonb), now()
      FROM generate_series(1, 101)
      RETURNING id
    )
    INSERT INTO expenses (
      user_id, draft_id, amount_original, currency_original, amount_base, base_currency,
      converted_amounts, exchange_rate_date, description, category_slug, tags, spent_at
    )
    SELECT $1, id, 100, 'THB', 100, 'THB', '{}'::jsonb, DATE '2026-06-24',
      'Bulk synthetic phrase', 'food_cafe', ARRAY[]::text[], TIMESTAMPTZ '2026-06-24 05:00:00+00'
    FROM inserted_drafts
  `, [user.id, JSON.stringify(item)]);

  const count = await pool.query("SELECT count(*)::int AS count FROM expenses WHERE user_id = $1", [user.id]);
  assert.equal(count.rows[0].count, 101);
  assert.equal(await createCategoryMemoryLookup(pool)({ userId: user.id, description: "Bulk synthetic phrase" }), null);
});

test("bulk FX cache preserves all provider pairs, refreshes conflicts, and serves offline fallback", async () => {
  const usdRates = Object.fromEntries(SUPPORTED_CURRENCY_CODES.map((code, index) => [code, 1 + index / 10]));
  usdRates.USD = 1;
  usdRates.THB = 35;
  let providerDate = "2026-06-01";
  const fetchImpl = async () => smokeJsonResponse({
    time_last_update_utc: providerDate,
    rates: usdRates
  });
  const refresh = () => createExchangeRateProvider({ pool, fetchImpl, logger: quietLogger }).ratesFor("2026-06-02");
  const expectedCount = SUPPORTED_CURRENCY_CODES.length * (SUPPORTED_CURRENCY_CODES.length - 1);

  const verifyRows = async () => {
    const stored = await pool.query("SELECT rate_date::text AS rate_date, base_currency, quote_currency, rate, provider FROM exchange_rates WHERE rate_date = $1", ["2026-06-02"]);
    assert.equal(stored.rowCount, expectedCount);
    for (const row of stored.rows) {
      assert.equal(row.rate_date, "2026-06-02");
      assert.notEqual(row.base_currency, row.quote_currency);
      assert.equal(Number(row.rate), Number((usdRates[row.quote_currency] / usdRates[row.base_currency]).toFixed(8)));
      assert.equal(row.provider, "open-er-api:" + providerDate);
    }
  };

  await refresh();
  await verifyRows();
  usdRates.THB = 36;
  providerDate = "2026-06-02";
  await refresh();
  await verifyRows();

  let fetches = 0;
  const offline = createExchangeRateProvider({
    pool,
    logger: quietLogger,
    manualFallbackEnabled: false,
    fetchImpl: async () => { fetches += 1; throw new Error("synthetic provider outage"); }
  });
  const exact = await offline.getExchangeRate({ date: "2026-06-02", baseCurrency: "USD", quoteCurrency: "THB" });
  assert.equal(exact.rate, 36);
  assert.equal(exact.source, "exchange-rate-cache:open-er-api:2026-06-02");
  assert.equal(fetches, 0);
  const fallback = await offline.getExchangeRate({ date: "2026-06-03", baseCurrency: "USD", quoteCurrency: "THB" });
  assert.equal(fallback.rate, 36);
  assert.equal(fallback.rateDate, exact.rateDate);
  assert.equal(fallback.source, "exchange-rate-fallback:open-er-api:2026-06-02");
  assert.equal(fetches, 2);
});

test("creates a Telegram user with persisted defaults", async () => {
  const user = await repo.upsertTelegramUser({
    id: 990001,
    firstName: "Smoke",
    username: "pg_smoke"
  });

  assert.equal(user.telegram_user_id, "990001");
  assert.equal(user.onboarding_step, "language");

  const stored = await pool.query("SELECT * FROM users WHERE telegram_user_id = $1", [990001]);
  assert.equal(stored.rowCount, 1);
  assert.equal(stored.rows[0].base_currency, "THB");
  assert.equal(stored.rows[0].display_currency, "USD");
  assert.equal(stored.rows[0].timezone, "Asia/Bangkok");
  assert.equal(stored.rows[0].interface_language, "en");
  assert.equal(stored.rows[0].budget_advice_enabled, true);
});

test("reserves paid-provider usage once for the same durable request key", async () => {
  const user = await createSmokeUser(990201);
  const input = {
    userId: user.id,
    provider: "deepgram_transcription",
    windowMs: 86_400_000,
    maxRequests: 50,
    maxAudioSeconds: 900,
    audioSeconds: 42,
    requestKey: "telegram:990201:880201:77"
  };

  assert.deepEqual(await repo.reservePaidProviderUsage(input), { allowed: true });
  assert.deepEqual(await repo.reservePaidProviderUsage(input), { allowed: true, replayed: true });

  const stored = await pool.query(
    "SELECT request_count, audio_seconds FROM paid_provider_usage_windows WHERE user_id = $1 AND provider = $2",
    [user.id, input.provider]
  );
  assert.deepEqual(stored.rows, [{ request_count: 1, audio_seconds: 42 }]);
});

test("voice transcription accumulates Telegram duration and blocks Deepgram at the audio limit", async () => {
  const user = await createSmokeUser(990207);
  let deepgramCalls = 0;
  const transcriber = createVoiceTranscriber({
    telegramBotToken: "telegram-token",
    deepgramApiKey: "deepgram-key",
    consumeVoiceUsage: createPaidProviderUsageGate({
      repository: repo,
      provider: "deepgram_transcription",
      windowMs: 86_400_000,
      maxRequests: 50,
      maxAudioSeconds: 90
    }),
    fetchImpl: async (url) => {
      const requestUrl = String(url);
      if (requestUrl.includes("/getFile")) {
        return smokeJsonResponse({ ok: true, result: { file_path: "voice/file.oga" } });
      }
      if (requestUrl.includes("/file/bot")) {
        return {
          ok: true,
          status: 200,
          async arrayBuffer() { return new Uint8Array([1]).buffer; },
          async text() { return ""; }
        };
      }
      deepgramCalls += 1;
      return smokeJsonResponse({ results: { channels: [{ alternatives: [{ transcript: "coffee 70" }] }] } });
    }
  });

  assert.equal(await transcriber.transcribeTelegramVoice(
    { file_id: "voice-1", duration: 60 },
    { userId: user.id, requestKey: "telegram:990207:880207:1" }
  ), "coffee 70");
  await assert.rejects(
    () => transcriber.transcribeTelegramVoice(
      { file_id: "voice-2", duration: 31 },
      { userId: user.id, requestKey: "telegram:990207:880207:2" }
    ),
    { code: "paid_provider_limit_reached", provider: "deepgram_transcription" }
  );

  const stored = await pool.query(
    "SELECT request_count, audio_seconds FROM paid_provider_usage_windows WHERE user_id = $1 AND provider = 'deepgram_transcription'",
    [user.id]
  );
  assert.deepEqual(stored.rows, [{ request_count: 1, audio_seconds: 60 }]);
  assert.equal(deepgramCalls, 1);
});

test("stale report delivery retries once and terminalizes an exhausted unknown outcome", async () => {
  const current = new Date("2026-07-07T02:30:00Z");
  const retryUser = await createSmokeUser(990208);
  await saveExpense(retryUser.id, 990208, { spent_at: "2026-07-01T05:00:00Z" });
  const period = {
    periodKey: "2026-W27",
    periodStartUtc: new Date("2026-06-28T17:00:00Z"),
    periodEndUtc: new Date("2026-07-05T17:00:00Z"),
    timezoneUsed: "Asia/Bangkok"
  };
  await repo.createReportDelivery({
    userId: retryUser.id,
    reportType: "weekly",
    ...period,
    status: "pending",
    generatedAt: new Date("2026-07-06T02:30:00Z")
  });
  await pool.query(
    "UPDATE report_deliveries SET updated_at = $2 WHERE user_id = $1",
    [retryUser.id, new Date(current.getTime() - 20 * 60_000)]
  );

  const exhaustedUser = await createSmokeUser(990209);
  await pool.query(
    "UPDATE users SET onboarding_step = 'completed' WHERE id = ANY($1::bigint[])",
    [[retryUser.id, exhaustedUser.id]]
  );
  await repo.createReportDelivery({
    userId: exhaustedUser.id,
    reportType: "weekly",
    ...period,
    status: "pending",
    generatedAt: new Date("2026-07-06T02:30:00Z")
  });
  await pool.query(
    "UPDATE report_deliveries SET attempt_count = 2, updated_at = $2 WHERE user_id = $1",
    [exhaustedUser.id, new Date(current.getTime() - 20 * 60_000)]
  );

  const recoverable = await repo.listStalePendingReportDeliveries({
    staleBefore: new Date(current.getTime() - 15 * 60_000),
    maxAttempts: 2,
    limit: 100
  });
  assert.equal(recoverable.length, 1);
  assert.equal(String(recoverable[0].user.id), String(retryUser.id));
  const reportData = await repo.buildReportDataForDelivery(retryUser, "weekly", {
    ...period,
    localStartDate: "2026-06-29",
    localEndDate: "2026-07-05"
  }, current);
  assert.ok(reportData.metrics.totalSpent > 0);

  let sends = 0;
  const service = createReportService({
    repository: repo,
    miniAppUrl: "http://localhost:3000",
    now: () => current,
    sendMessage: async () => {
      sends += 1;
      return { message_id: 700 + sends };
    }
  });
  const summary = await service.runDueReports();

  const stored = await pool.query(
    `SELECT user_id, status, attempt_count, error_code, telegram_message_id
     FROM report_deliveries ORDER BY user_id`
  );
  const diagnostic = JSON.stringify({ summary, sends, rows: stored.rows });
  assert.equal(summary.sent, 1, diagnostic);
  assert.equal(sends, 1, diagnostic);
  assert.deepEqual(stored.rows, [
    { user_id: retryUser.id, status: "sent", attempt_count: 2, error_code: null, telegram_message_id: "701" },
    { user_id: exhaustedUser.id, status: "failed", attempt_count: 2, error_code: "delivery_outcome_unknown", telegram_message_id: null }
  ]);
});

test("Telegram parsing reserves OpenAI usage for the internal user without changing rollout identity", async () => {
  const telegramUserId = 990202;
  const user = await createSmokeUser(telegramUserId);
  const expenseParser = createExpenseParser({
    apiKey: "test-key",
    fastPathMode: "enabled",
    localFirstUserIds: [String(telegramUserId)],
    parserTextHashSecret: "test-secret",
    consumeLlmUsage: createPaidProviderUsageGate({
      repository: repo,
      provider: "openai_parser",
      windowMs: 86_400_000,
      maxRequests: 50
    }),
    fetchImpl: async () => ({
      ok: true,
      async text() {
        return JSON.stringify({ output_text: JSON.stringify({ expenses: [{
          amount: 80,
          currency: "THB",
          description: "thing",
          category_slug: "other",
          tags: [],
          spent_at: "2026-09-01T10:00:00.000Z",
          budget_impact: "regular",
          confidence: 0.6,
          needs_review: true
        }], notes: [] }) });
      }
    })
  });
  const input = {
    user,
    chatId: 880202,
    messageId: 77,
    text: "coffee 80 taxi 120",
    expenseParser,
    repository: repo,
    parserOptions: { rolloutUserId: telegramUserId }
  };

  const first = await createTelegramExpenseDraft(input);
  const replay = await createTelegramExpenseDraft(input);

  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  assert.equal(replay.draft.id, first.draft.id);
  const stored = await pool.query(
    "SELECT user_id, request_count FROM paid_provider_usage_windows WHERE provider = 'openai_parser'"
  );
  assert.deepEqual(stored.rows, [{ user_id: user.id, request_count: 1 }]);
});

test("image import reserves once for the internal user and blocks an exhausted replay-safe quota", async () => {
  const telegramUserId = 990203;
  const user = await createSmokeUser(telegramUserId);
  let fetchCalls = 0;
  let releaseFetch;
  let markFetchStarted;
  const fetchStarted = new Promise((resolveStarted) => { markFetchStarted = resolveStarted; });
  const fetchReleased = new Promise((resolveFetch) => { releaseFetch = resolveFetch; });
  const analyzer = createExpenseEvidenceAnalyzer({
    apiKey: "test-key",
    hmacSecret: "test-hmac",
    consumeAnalysisUsage: createPaidProviderUsageGate({
      repository: repo,
      provider: "openai_image_analysis",
      windowMs: 86_400_000,
      maxRequests: 1
    }),
    fetchImpl: async () => {
      fetchCalls += 1;
      markFetchStarted();
      await fetchReleased;
      return {
        ok: true,
        async text() {
          return JSON.stringify({ output_text: JSON.stringify({ evidence_type: "unknown", candidates: [] }) });
        }
      };
    }
  });
  const quotaImportRepository = {
    ...repo,
    async completeExpenseEvidenceImport({ userId, chatId, messageId, claimVersion }) {
      const completed = await pool.query(
        `UPDATE expense_evidence_imports
         SET status = 'ready', lease_expires_at = NULL, completed_at = now(), updated_at = now()
         WHERE user_id = $1 AND source_chat_id = $2 AND source_message_id = $3
           AND status = 'processing' AND claim_version = $4
         RETURNING id`,
        [userId, chatId, messageId, claimVersion]
      );
      return completed.rows[0] ?? null;
    }
  };
  const importService = createExpenseEvidenceImportService({
    repository: quotaImportRepository,
    analyzer,
    imageDownloader: { async download() { return { bytes: Buffer.from([1, 2]), mimeType: "image/jpeg" }; } },
    hmac: () => "smoke-hmac"
  });
  const input = {
    user,
    chatId: 880203,
    messageId: 77,
    fileId: "not-persisted",
    declaredMimeType: "image/jpeg"
  };

  const firstPromise = importService.importImage(input);
  await fetchStarted;
  assert.deepEqual(await importService.importImage(input), { state: "processing" });
  releaseFetch();
  assert.equal((await firstPromise).state, "ready");
  assert.equal((await importService.importImage(input)).state, "ready");
  assert.equal(fetchCalls, 1);

  const usage = await pool.query(
    `SELECT user_id, request_count
     FROM paid_provider_usage_windows
     WHERE provider = 'openai_image_analysis'`
  );
  assert.deepEqual(usage.rows, [{ user_id: user.id, request_count: 1 }]);
  assert.equal((await pool.query(
    `SELECT COUNT(*)::int AS count
     FROM paid_provider_usage_reservations
     WHERE user_id = $1 AND provider = 'openai_image_analysis'`,
    [user.id]
  )).rows[0].count, 1);

  await assert.rejects(
    () => importService.importImage({ ...input, messageId: 78 }),
    (error) => error?.code === "paid_provider_limit_reached"
  );
  assert.equal(fetchCalls, 1);
  assert.deepEqual((await pool.query(
    `SELECT status, failure_code
     FROM expense_evidence_imports
     WHERE user_id = $1 AND source_message_id = 78`,
    [user.id]
  )).rows, [{ status: "failed", failure_code: "analysis_failed" }]);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM drafts WHERE user_id = $1", [user.id])).rows[0].count, 0);
});

test("already-accounted evidence closes its draft and legacy rows cannot reenter recovery", async () => {
  const telegramUserId = 990205;
  const user = await createSmokeUser(telegramUserId);
  const currentDraft = await repo.createDraft(user.id, "accounted receipt", [expenseItem({ description: "accounted receipt", needs_review: true })]);
  const currentImport = (await pool.query(
    `INSERT INTO expense_evidence_imports
       (user_id, source_chat_id, source_message_id, image_bytes_hmac, status, completed_at)
     VALUES ($1, 880205, 77, 'accounted-current', 'ready', now())
     RETURNING id`,
    [user.id]
  )).rows[0];
  const currentCandidate = (await pool.query(
    `INSERT INTO expense_evidence_candidates
       (import_id, ordinal, evidence_type, draft_id, status, dedupe_classification)
     VALUES ($1, 0, 'receipt', $2, 'ready', 'likely_duplicate')
     RETURNING id`,
    [currentImport.id, currentDraft.id]
  )).rows[0];

  const resolved = await repo.resolveExpenseEvidenceCandidate({
    userId: user.id,
    importId: currentImport.id,
    candidateId: currentCandidate.id,
    action: "already_accounted"
  });
  assert.equal(resolved.state, "already_accounted");
  const currentState = await pool.query(
    `SELECT candidates.status AS candidate_status, drafts.status AS draft_status, drafts.version
     FROM expense_evidence_candidates AS candidates
     JOIN drafts ON drafts.id = candidates.draft_id
     WHERE candidates.id = $1`,
    [currentCandidate.id]
  );
  assert.deepEqual(currentState.rows[0], { candidate_status: "already_accounted", draft_status: "cancelled", version: 2 });
  assert.equal((await repo.resolveExpenseEvidenceCandidate({
    userId: user.id,
    importId: currentImport.id,
    candidateId: currentCandidate.id,
    action: "already_accounted"
  })).state, "already_accounted");
  assert.equal((await pool.query("SELECT version FROM drafts WHERE id = $1", [currentDraft.id])).rows[0].version, 2);

  const legacyDraft = await repo.createDraft(user.id, "legacy accounted receipt", [expenseItem({ description: "legacy accounted receipt", needs_review: true })]);
  const legacyImport = (await pool.query(
    `INSERT INTO expense_evidence_imports
       (user_id, source_chat_id, source_message_id, image_bytes_hmac, status, completed_at)
     VALUES ($1, 880205, 78, 'accounted-legacy', 'ready', now())
     RETURNING id`,
    [user.id]
  )).rows[0];
  await pool.query(
    `INSERT INTO expense_evidence_candidates
       (import_id, ordinal, evidence_type, draft_id, status, dedupe_classification, resolved_at)
     VALUES ($1, 0, 'receipt', $2, 'already_accounted', 'likely_duplicate', now())`,
    [legacyImport.id, legacyDraft.id]
  );

  const preview = await previewSmartSaveRecovery({ telegramUserId, repository: repo });
  assert.equal(preview.draftCount, 0);
  await assert.rejects(
    () => repo.confirmDraftWithExplicitAcceptance(legacyDraft.id, telegramUserId),
    (error) => error instanceof DraftCanceledError
  );
  const recovery = await acceptReviewRecovery({ telegramUserId, draftIds: [legacyDraft.id], repository: repo });
  assert.deepEqual(recovery.results, [{ draftId: Number(legacyDraft.id), state: "not_found" }]);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE user_id = $1", [user.id])).rows[0].count, 0);
});

test("concurrent draft confirmation wins safely over already-accounted resolution", { timeout: 10_000 }, async () => {
  const telegramUserId = 990206;
  const user = await createSmokeUser(telegramUserId);
  const draft = await repo.createDraft(user.id, "concurrent receipt", [
    expenseItem({ description: "concurrent receipt", needs_review: false })
  ]);
  const evidenceImport = (await pool.query(
    `INSERT INTO expense_evidence_imports
       (user_id, source_chat_id, source_message_id, image_bytes_hmac, status, completed_at)
     VALUES ($1, 880206, 77, 'accounted-race', 'ready', now())
     RETURNING id`,
    [user.id]
  )).rows[0];
  const candidate = (await pool.query(
    `INSERT INTO expense_evidence_candidates
       (import_id, ordinal, evidence_type, draft_id, status, dedupe_classification)
     VALUES ($1, 0, 'receipt', $2, 'ready', 'likely_duplicate')
     RETURNING id`,
    [evidenceImport.id, draft.id]
  )).rows[0];

  let releaseConfirmation;
  let markConfirmationLocked;
  const confirmationLocked = new Promise((resolveLocked) => { markConfirmationLocked = resolveLocked; });
  const confirmationReleased = new Promise((resolveRelease) => { releaseConfirmation = resolveRelease; });
  const confirmation = repo.saveDraftAsExpense(draft.id, telegramUserId, {
    beforeSave: async () => {
      markConfirmationLocked();
      await confirmationReleased;
    }
  });
  await confirmationLocked;

  let resolutionSettled = false;
  const resolution = repo.resolveExpenseEvidenceCandidate({
    userId: user.id,
    importId: evidenceImport.id,
    candidateId: candidate.id,
    action: "already_accounted"
  }).finally(() => { resolutionSettled = true; });
  await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
  assert.equal(resolutionSettled, false);

  releaseConfirmation();
  const [saved, resolved] = await Promise.all([confirmation, resolution]);
  assert.equal(saved.alreadySaved, false);
  assert.deepEqual(resolved, { state: "saved", draftId: draft.id, alreadySaved: true });

  const state = await pool.query(
    `SELECT candidates.status AS candidate_status, drafts.status AS draft_status
     FROM expense_evidence_candidates AS candidates
     JOIN drafts ON drafts.id = candidates.draft_id
     WHERE candidates.id = $1`,
    [candidate.id]
  );
  assert.deepEqual(state.rows[0], { candidate_status: "saved", draft_status: "confirmed" });
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE draft_id = $1", [draft.id])).rows[0].count, 1);
  assert.equal((await repo.resolveExpenseEvidenceCandidate({
    userId: user.id,
    importId: evidenceImport.id,
    candidateId: candidate.id,
    action: "already_accounted"
  })).state, "saved");
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE draft_id = $1", [draft.id])).rows[0].count, 1);
});

test("Telegram catch-up start links a ready import through the session service and PostgreSQL repository", async () => {
  const telegramUserId = 990207;
  const chatId = 880207;
  const user = await createSmokeUser(telegramUserId);
  const draft = await repo.createDraft(user.id, "catch-up coffee", [expenseItem({ description: "catch-up coffee", needs_review: true })]);
  const imported = (await pool.query(
    `INSERT INTO expense_evidence_imports
       (user_id, source_chat_id, source_message_id, image_bytes_hmac, telegram_file_hmac, candidate_set_hmac, status, completed_at)
     VALUES ($1, $2, 77, 'catch-up-image', 'catch-up-file', 'catch-up-candidates', 'ready', now())
     RETURNING id`,
    [user.id, chatId]
  )).rows[0];
  await pool.query(
    `INSERT INTO expense_evidence_candidates
       (import_id, ordinal, evidence_type, draft_id, status, dedupe_classification)
     VALUES ($1, 0, 'receipt', $2, 'ready', 'new')`,
    [imported.id, draft.id]
  );
  const messages = [];
  const telegramClient = {
    async answerCallbackQuery() { return { ok: true }; },
    async editMessageText(message) { messages.push(message); return { ok: true }; }
  };
  const importService = {};
  const bot = createTelegramBot({
    token: "test-token",
    miniAppUrl: "http://localhost:3000",
    repository: repo,
    expenseEvidenceImportService: importService,
    expenseEvidenceSessionService: createExpenseEvidenceSessionService({ repository: repo, importService }),
    telegramClient,
    now: () => new Date("2026-09-05T12:00:00.000Z")
  });

  await bot.handleUpdate({ callback_query: {
    id: "catch-up-start",
    data: `es:${imported.id}:start`,
    from: { id: telegramUserId },
    message: { chat: { id: chatId, type: "private" }, message_id: 21 }
  } });

  assert.equal(messages.at(-1).text, "Add photos, then tap Finish.");
  const linked = await pool.query(
    `SELECT sessions.user_id, sessions.source_chat_id, links.import_id
     FROM expense_evidence_sessions AS sessions
     JOIN expense_evidence_session_imports AS links ON links.session_id = sessions.id`
  );
  assert.deepEqual(linked.rows, [{ user_id: user.id, source_chat_id: String(chatId), import_id: imported.id }]);
});

test("image evidence duplicate rows use one user timezone across stored expenses and drafts", async () => {
  const telegramUserId = 990204;
  const user = await createSmokeUser(telegramUserId);
  await saveExpense(user.id, telegramUserId, {
    amount: 321,
    description: "confirmed boundary",
    spent_at: "2026-08-31T16:30:00.000Z"
  });
  await repo.createDraft(user.id, "pending boundary", [expenseItem({
    amount: 322,
    description: "pending boundary",
    spent_at: "2026-08-31T16:30:00.000Z"
  })]);

  const rows = await repo.listExpenseEvidenceDuplicateCandidates(user.id, { timeZone: "Asia/Bangkok" });
  const boundaryRows = rows.filter((row) => [321, 322].includes(Number(row.amount)));

  assert.deepEqual(boundaryRows.map((row) => ({
    amount: Number(row.amount),
    spentOn: row.spentOn,
    spentAt: row.spentAt
  })).sort((left, right) => left.amount - right.amount), [
    { amount: 321, spentOn: "2026-08-31", spentAt: "23:30" },
    { amount: 322, spentOn: "2026-08-31", spentAt: "23:30" }
  ]);
});

test("enforces singleton onboarding events without limiting repeatable events", async () => {
  const user = await createSmokeUser(990010);

  assert.deepEqual(
    await repo.recordAppEventOnce(user.id, "onboarding_started"),
    { recorded: true }
  );
  assert.deepEqual(
    await repo.recordAppEventOnce(user.id, "onboarding_started"),
    { recorded: false }
  );
  assert.deepEqual(
    await repo.recordAppEventOnce(user.id, "currency_selected", { currency: "THB" }),
    { recorded: true }
  );
  await repo.recordAppEvent(user.id, "bot_started", { source: "direct" });
  await repo.recordAppEvent(user.id, "bot_started", { source: "direct" });

  const events = await pool.query(
    "SELECT event_name, COUNT(*)::int AS count FROM app_events WHERE user_id = $1 GROUP BY event_name ORDER BY event_name",
    [user.id]
  );
  assert.deepEqual(events.rows, [
    { event_name: "bot_started", count: 2 },
    { event_name: "currency_selected", count: 1 },
    { event_name: "onboarding_started", count: 1 }
  ]);
});

test("saves a confirmed draft expense and reads it back", async () => {
  const user = await createSmokeUser(990002);
  const draft = await repo.createDraft(user.id, "coffee 120", [
    expenseItem({
      amount: 120,
      description: "coffee",
      category_slug: "food_cafe",
      tags: ["latte"],
      spent_at: "2026-06-24T03:00:00.000Z"
    })
  ]);

  const saved = await repo.saveDraftAsExpense(draft.id, 990002);

  assert.equal(saved.alreadySaved, false);
  assert.equal(saved.expenses.length, 1);
  assert.equal(Number(saved.expenses[0].amount_base), 120);
  assert.equal(saved.expenses[0].currency_original, "THB");
  assert.equal(saved.expenses[0].category_slug, "food_cafe");
  assert.equal(saved.expenses[0].budget_impact, "regular");

  const expenses = await repo.listExpensesForTelegramUser(990002, {
    period: "month",
    now: new Date("2026-06-24T12:00:00+07:00")
  });
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].description, "coffee");
  assert.deepEqual(expenses[0].tags, ["latte"]);
});

test("serializes concurrent ready saves without losing expenses or reserve snapshot state", { timeout: 10_000 }, async () => {
  const telegramUserId = 990233;
  const user = await createSmokeUser(telegramUserId);
  const localDay = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Bangkok", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date());
  const period = localDay.slice(0, 7);
  await pool.query(
    `INSERT INTO monthly_reserve_instances
       (user_id, period, timezone, currency, budget_amount, reserve_amount, status)
     VALUES ($1, $2, 'Asia/Bangkok', 'THB', 45000, 5000, 'active')`,
    [user.id, period]
  );
  const drafts = await Promise.all([120, 230].map((amount) => repo.createDraft(
    user.id,
    `ready ${amount}`,
    [expenseItem({ amount, description: `ready ${amount}`, spent_at: `${localDay}T05:00:00.000Z` })]
  )));

  const saved = await Promise.all(drafts.map((draft) => repo.saveDraftAsExpense(draft.id, telegramUserId)));
  assert.deepEqual(saved.map((result) => result.alreadySaved), [false, false]);
  const stored = await pool.query(
    `SELECT COUNT(*)::int AS count, SUM(amount_base)::numeric AS total
     FROM expenses WHERE user_id = $1`,
    [user.id]
  );
  assert.equal(stored.rows[0].count, 2);
  assert.equal(Number(stored.rows[0].total), 350);
  const reserve = await pool.query(
    `SELECT period, budget_amount::numeric, reserve_amount::numeric, status
     FROM monthly_reserve_instances WHERE user_id = $1`,
    [user.id]
  );
  assert.deepEqual(reserve.rows[0], {
    period, budget_amount: "45000.00", reserve_amount: "5000.00", status: "active"
  });
  const dayDashboard = await repo.dashboard(telegramUserId, new Date(`${localDay}T12:00:00+07:00`));
  const snapshots = await pool.query(
    `SELECT day_key::text, budget_amount_base::numeric
     FROM daily_budget_snapshots WHERE user_id = $1 AND day_key = $2`,
    [user.id, localDay]
  );
  assert.equal(snapshots.rowCount, 1);
  assert.equal(snapshots.rows[0].day_key, localDay);
  assert.equal(Number(snapshots.rows[0].budget_amount_base), dayDashboard.snapshot.dayPlanLimit);
});

test("rechecks a closed source month after exchange-rate preparation is delayed", { timeout: 10_000 }, async (t) => {
  const telegramUserId = 990234;
  const user = await createSmokeUser(telegramUserId);
  const draft = await repo.createDraft(user.id, "delayed July expense", [expenseItem({
    amount: 10,
    currency: "USD",
    description: "delayed July expense",
    spent_at: "2026-07-10T05:00:00.000Z"
  })]);
  let releaseRates;
  let markRatesRequested;
  const ratesRequested = new Promise((resolveRequested) => { markRatesRequested = resolveRequested; });
  const ratesReleased = new Promise((resolveRelease) => { releaseRates = resolveRelease; });
  const delayedRepo = createRepository(pool, { exchangeRates: {
    async ratesFor() {
      markRatesRequested();
      await ratesReleased;
      return { USD: { THB: 35 }, THB: { USD: 1 / 35 }, source: "smoke" };
    }
  } });
  t.after(releaseRates);
  const save = delayedRepo.saveDraftAsExpense(draft.id, telegramUserId);
  const saveOutcome = save.then((value) => ({ value }), (error) => ({ error }));
  try {
    await ratesRequested;
    await pool.query(
      `INSERT INTO monthly_reserve_instances
         (user_id, period, timezone, currency, budget_amount, reserve_amount, status, closed_at)
       VALUES ($1, '2026-07', 'Asia/Bangkok', 'THB', 45000, 1000, 'closed', now())`,
      [user.id]
    );
  } finally {
    releaseRates();
  }

  const outcome = await saveOutcome;
  assert.equal(outcome.error?.code, "expense_source_month_closed");
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE draft_id = $1", [draft.id])).rows[0].count, 0);
  assert.equal((await repo.getDraftForTelegramUser(draft.id, telegramUserId)).status, "pending");
  const reserve = await pool.query(
    "SELECT status, reserve_amount::numeric FROM monthly_reserve_instances WHERE user_id = $1 AND period = '2026-07'",
    [user.id]
  );
  assert.deepEqual(reserve.rows[0], { status: "closed", reserve_amount: "1000.00" });
});

test("rejects prepared conversion amounts when the user's base currency changes", { timeout: 10_000 }, async (t) => {
  const telegramUserId = 990235;
  const user = await createSmokeUser(telegramUserId);
  const draft = await repo.createDraft(user.id, "currency changed during preparation", [expenseItem({
    amount: 10,
    currency: "USD",
    description: "currency changed during preparation"
  })]);
  let releaseRates;
  let markRatesRequested;
  const ratesRequested = new Promise((resolveRequested) => { markRatesRequested = resolveRequested; });
  const ratesReleased = new Promise((resolveRelease) => { releaseRates = resolveRelease; });
  const delayedRepo = createRepository(pool, { exchangeRates: {
    async ratesFor() {
      markRatesRequested();
      await ratesReleased;
      return { USD: { THB: 35 }, THB: { USD: 1 / 35 }, source: "smoke" };
    }
  } });
  t.after(releaseRates);
  const save = delayedRepo.saveDraftAsExpense(draft.id, telegramUserId);
  const saveOutcome = save.then((value) => ({ value }), (error) => ({ error }));
  try {
    await ratesRequested;
    await repo.completeOnboardingBudgetSetup(telegramUserId, { baseCurrency: "USD", monthlyBudgetAmount: 1500 });
  } finally {
    releaseRates();
  }

  const outcome = await saveOutcome;
  assert.equal(outcome.error?.code, "draft_changed_retry");
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE draft_id = $1", [draft.id])).rows[0].count, 0);
  const retried = await delayedRepo.saveDraftAsExpense(draft.id, telegramUserId);
  assert.equal(retried.alreadySaved, false);
  assert.equal(Number(retried.expenses[0].amount_base), 10);
  await assert.rejects(repo.updateUserSettings(telegramUserId, { baseCurrency: "THB", displayCurrency: "THB" }),
    { code: "base_currency_has_history" });
  assert.equal((await repo.updateUserSettings(telegramUserId, { baseCurrency: "USD", displayCurrency: "EUR" })).base_currency, "USD");
  assert.equal(retried.expenses[0].base_currency, "USD");
  assert.equal(Number((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE draft_id = $1", [draft.id])).rows[0].count), 1);
});

test("rejects prepared conversion amounts when the draft changes during rate lookup", { timeout: 10_000 }, async (t) => {
  const telegramUserId = 990236;
  const user = await createSmokeUser(telegramUserId);
  const draft = await repo.createDraft(user.id, "amount changed during preparation", [expenseItem({
    amount: 10,
    currency: "USD",
    description: "amount changed during preparation"
  })]);
  let releaseRates;
  let markRatesRequested;
  const ratesRequested = new Promise((resolveRequested) => { markRatesRequested = resolveRequested; });
  const ratesReleased = new Promise((resolveRelease) => { releaseRates = resolveRelease; });
  let rateCalls = 0;
  const delayedRepo = createRepository(pool, { exchangeRates: {
    async ratesFor() {
      rateCalls += 1;
      if (rateCalls === 1) {
        markRatesRequested();
        await ratesReleased;
      }
      return { USD: { THB: 35 }, THB: { USD: 1 / 35 }, source: "smoke" };
    }
  } });
  t.after(releaseRates);
  const save = delayedRepo.saveDraftAsExpense(draft.id, telegramUserId);
  const saveOutcome = save.then((value) => ({ value }), (error) => ({ error }));
  try {
    await ratesRequested;
    await repo.updateDraftItemForTelegramUser(draft.id, 0, telegramUserId, { amount: 12 });
  } finally {
    releaseRates();
  }

  const outcome = await saveOutcome;
  assert.equal(outcome.error?.code, "draft_changed_retry");
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE draft_id = $1", [draft.id])).rows[0].count, 0);
  const retried = await delayedRepo.saveDraftAsExpense(draft.id, telegramUserId);
  assert.equal(retried.alreadySaved, false);
  assert.equal(Number(retried.expenses[0].amount_original), 12);
  assert.equal(Number(retried.expenses[0].amount_base), 420);
  const stored = await pool.query(
    "SELECT amount_original::numeric, amount_base::numeric FROM expenses WHERE draft_id = $1",
    [draft.id]
  );
  assert.deepEqual(stored.rows[0], { amount_original: "12.00", amount_base: "420.00" });
});

test("Quick Access token status and concurrent request idempotency are durable", async () => {
  const user = await createSmokeUser(990014);
  const token = await repo.prepareQuickAccessToken(user.id, "smoke-token-hash");
  assert.deepEqual(await repo.getQuickAccessStatus(user.id), { configured: false, lastUsedAt: null });
  assert.deepEqual(
    await repo.activatePreparedQuickAccessToken(user.id, token.id),
    { state: "activated" }
  );
  assert.deepEqual(await repo.getQuickAccessStatus(user.id), { configured: true, lastUsedAt: null });
  const firstClaim = await repo.claimShortcutRequest(token.id, user.id, "durable-race-request");
  const competingClaim = await repo.claimShortcutRequest(token.id, user.id, "durable-race-request");
  assert.equal(firstClaim.state, "claimed");
  assert.equal(competingClaim.state, "processing");
  const created = await repo.completeShortcutRequest({
    tokenId: token.id, userId: user.id, clientRequestId: "durable-race-request", claimVersion: firstClaim.claimVersion, sourceText: "coffee 120",
    items: [expenseItem({ description: "durable race coffee", amount: 120 })]
  });
  const replay = await repo.waitForShortcutRequest(token.id, user.id, "durable-race-request");
  assert.equal(replay.state, "completed");
  assert.equal(replay.draft.id, created.draft.id);
  const staleClaim = await repo.claimShortcutRequest(token.id, user.id, "stale-claim-request");
  await pool.query(
    "UPDATE quick_access_requests SET lease_expires_at = now() - interval '1 second' WHERE token_id = $1 AND client_request_id = $2",
    [token.id, "stale-claim-request"]
  );
  const reclaimedClaim = await repo.claimShortcutRequest(token.id, user.id, "stale-claim-request");
  assert.equal(reclaimedClaim.state, "claimed");
  assert.notEqual(reclaimedClaim.claimVersion, staleClaim.claimVersion);
  assert.equal(await repo.completeShortcutRequest({
    tokenId: token.id, userId: user.id, clientRequestId: "stale-claim-request", claimVersion: staleClaim.claimVersion, sourceText: "coffee 120",
    items: [expenseItem({ description: "stale worker coffee", amount: 120 })]
  }), null);
  const reclaimedDraft = await repo.completeShortcutRequest({
    tokenId: token.id, userId: user.id, clientRequestId: "stale-claim-request", claimVersion: reclaimedClaim.claimVersion, sourceText: "coffee 120",
    items: [expenseItem({ description: "reclaimed coffee", amount: 120 })]
  });
  assert.ok(reclaimedDraft?.draft?.id);
  let parserCalls = 0;
  const expenseParser = { parse: async () => {
    parserCalls += 1;
    return { expenses: [expenseItem({ description: "shortcut coffee", amount: 120 })] };
  } };
  const [first, second] = await Promise.all([
    createShortcutExpenseDraft({ user, tokenId: token.id, clientRequestId: "shortcut-request-1", text: "coffee 120", expenseParser, repository: repo }),
    createShortcutExpenseDraft({ user, tokenId: token.id, clientRequestId: "shortcut-request-1", text: "coffee 120", expenseParser, repository: repo })
  ]);
  assert.equal(parserCalls, 1);
  assert.equal(first.draft.id, second.draft.id);
  assert.deepEqual([first.replayed, second.replayed], [false, true]);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM drafts WHERE user_id = $1", [user.id])).rows[0].count, 3);
  const otherUser = await createSmokeUser(990015);
  assert.equal(await repo.claimShortcutRequest(token.id, otherUser.id, "foreign-request"), null);
  assert.equal(await repo.revokeQuickAccessTokens(user.id), true);
  assert.equal(await repo.findQuickAccessToken("smoke-token-hash"), null);
  assert.deepEqual(await repo.getQuickAccessStatus(user.id), { configured: false, lastUsedAt: null });
});

test("Shortcut Smart Save survives concurrent and lost-response replay with one financial fact", async () => {
  const user = await createSmokeUser(990019);
  const token = await repo.prepareQuickAccessToken(user.id, "smart-save-shortcut-token-hash");
  assert.deepEqual(await repo.activatePreparedQuickAccessToken(user.id, token.id), { state: "activated" });
  let parserCalls = 0;
  const input = {
    user,
    tokenId: token.id,
    clientRequestId: "shortcut-smart-save-replay",
    text: "coffee 180",
    expenseParser: { parse: async () => {
      parserCalls += 1;
      return { expenses: [expenseItem({ description: "shortcut coffee", amount: 180 })] };
    } },
    repository: repo,
    now: new Date("2026-06-24T12:00:00.000Z")
  };

  const concurrent = await Promise.all([
    processShortcutCapture(input),
    processShortcutCapture(input)
  ]);
  const replay = await processShortcutCapture(input);

  assert.equal(parserCalls, 1);
  assert.deepEqual([...concurrent, replay].map((result) => result.state), ["saved", "saved", "saved"]);
  assert.equal(new Set([...concurrent, replay].map((result) => String(result.expense.id))).size, 1);
  assert.equal([...concurrent, replay].filter(result => !result.replayed).length, 1);
  assert.equal(replay.replayed, true);
  assert.equal(replay.alreadySaved, true);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM drafts WHERE user_id = $1", [user.id])).rows[0].count, 1);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE user_id = $1", [user.id])).rows[0].count, 1);
});

test("concurrent Quick Access activations leave only the final key active", async () => {
  const user = await createSmokeUser(990017);
  const first = await repo.prepareQuickAccessToken(user.id, "concurrent-first-token-hash");
  const second = await repo.prepareQuickAccessToken(user.id, "concurrent-second-token-hash");

  const results = await Promise.all([
    repo.activatePreparedQuickAccessToken(user.id, first.id),
    repo.activatePreparedQuickAccessToken(user.id, second.id)
  ]);
  assert.deepEqual(results.map((result) => result.state).sort(), ["activated", "activated"]);
  const active = await pool.query(
    `SELECT id, token_hash FROM quick_access_tokens
     WHERE user_id = $1 AND activated_at IS NOT NULL AND revoked_at IS NULL`,
    [user.id]
  );
  assert.equal(active.rowCount, 1);
  assert.ok(await repo.findQuickAccessToken(active.rows[0].token_hash));
  const inactiveHash = active.rows[0].token_hash === "concurrent-first-token-hash"
    ? "concurrent-second-token-hash"
    : "concurrent-first-token-hash";
  assert.equal(await repo.findQuickAccessToken(inactiveHash), null);
});

test("Mini App Quick Capture keeps one durable draft and expense across concurrent replays", async () => {
  const user = await createSmokeUser(990016);
  let parserCalls = 0;
  const expenseParser = { parse: async () => {
    parserCalls += 1;
    return { expenses: [expenseItem({ description: "quick capture coffee", amount: 120, category_source: "parser" })] };
  } };
  const request = {
    user,
    clientRequestId: "mini-app-safe-replay-0001",
    text: "coffee 120",
    expenseParser,
    repository: repo
  };
  const [first, second] = await Promise.all([
    processMiniAppQuickCapture(request),
    processMiniAppQuickCapture(request)
  ]);
  assert.equal(parserCalls, 1);
  assert.equal(first.saved.expenses[0].id, second.saved.expenses[0].id);
  assert.equal(
    (await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE user_id = $1", [user.id])).rows[0].count,
    1
  );

  const reviewParser = { parse: async () => ({
    expenses: [expenseItem({ description: "uncertain capture", category_slug: "other", category_source: "parser", needs_review: true })]
  }) };
  const review = await createMiniAppQuickCaptureDraft({
    user,
    clientRequestId: "mini-app-review-replay-0001",
    text: "something uncertain",
    expenseParser: reviewParser,
    repository: repo
  });
  const reviewReplay = await createMiniAppQuickCaptureDraft({
    user,
    clientRequestId: "mini-app-review-replay-0001",
    text: "something uncertain",
    expenseParser: { parse: async () => { throw new Error("parser must not run on replay"); } },
    repository: repo
  });
  assert.equal(review.draft.id, reviewReplay.draft.id);
  assert.equal(reviewReplay.replayed, true);
  assert.equal(reviewReplay.draft.items[0].category_source, "parser");
});

test("Telegram capture correlation survives a concurrent stale reclaim", async () => {
  const user = await createSmokeUser(990219);
  const chatId = 880219;
  const messageId = 79;
  const payload = { text: "coffee 70" };

  const initial = await repo.claimTelegramExpenseCapture(user.id, chatId, messageId, payload);
  assert.equal(initial.state, "claimed");
  assert.equal(initial.attemptNumber, 1);
  await pool.query(
    `UPDATE telegram_expense_captures
     SET lease_expires_at = now() - interval '1 second'
     WHERE user_id = $1 AND chat_id = $2 AND message_id = $3`,
    [user.id, chatId, messageId]
  );

  const reclaimed = await Promise.all([
    repo.claimTelegramExpenseCapture(user.id, chatId, messageId, payload),
    repo.claimTelegramExpenseCapture(user.id, chatId, messageId, payload)
  ]);
  const claimed = reclaimed.find((capture) => capture.state === "claimed");
  const processing = reclaimed.find((capture) => capture.state === "processing");

  assert.ok(claimed);
  assert.ok(processing);
  assert.equal(claimed.captureId, initial.captureId);
  assert.equal(processing.captureId, initial.captureId);
  assert.equal(claimed.attemptNumber, 2);
  assert.equal(processing.attemptNumber, 2);
  const stored = await pool.query(
    `SELECT attempt_count FROM telegram_expense_captures
     WHERE user_id = $1 AND chat_id = $2 AND message_id = $3`,
    [user.id, chatId, messageId]
  );
  assert.equal(stored.rows[0].attempt_count, 1);

  await repo.failTelegramExpenseCapture(user.id, chatId, messageId, claimed.claimVersion, "smoke_terminal_failure");
  const failed = await repo.readTelegramExpenseCapture(user.id, chatId, messageId);
  assert.equal(failed.state, "failed");
  assert.equal(failed.captureId, initial.captureId);
  assert.equal(failed.attemptNumber, 2);
});

test("Smart Save replays Telegram delivery and safely recovers every unresolved draft", async () => {
  const telegramUserId = 990018;
  const user = await createSmokeUser(telegramUserId);
  let parserCalls = 0;
  const expenseParser = { parse: async () => {
    parserCalls += 1;
    return { expenses: [expenseItem({ description: "telegram coffee", amount: 125, category_source: "parser", spent_at: "2026-08-14T05:00:00.000Z" })] };
  } };
  const capture = { user, chatId: 880018, messageId: 77, text: "coffee 125", expenseParser, repository: repo };
  const [first, second] = await Promise.all([
    createTelegramExpenseDraft(capture),
    createTelegramExpenseDraft(capture)
  ]);
  assert.equal(parserCalls, 1);
  assert.equal(first.draft.id, second.draft.id);
  assert.deepEqual([first.replayed, second.replayed], [false, true]);

  const ambiguous = await repo.createDraft(user.id, "unclear 80", [
    expenseItem({ description: "unclear", amount: 80, category_slug: "other", category_source: "parser", needs_review: true, spent_at: "2026-08-14T06:00:00.000Z" })
  ]);
  const closed = await repo.createDraft(user.id, "old coffee 90", [
    expenseItem({ description: "old coffee", amount: 90, category_source: "parser", spent_at: "2026-07-10T05:00:00.000Z" })
  ]);
  await pool.query(
    `INSERT INTO monthly_reserve_instances
       (user_id, period, timezone, currency, budget_amount, reserve_amount, status, closed_at)
     VALUES ($1, '2026-07', 'Asia/Bangkok', 'THB', 45000, 1000, 'closed', now())`,
    [user.id]
  );

  const now = new Date("2026-08-14T12:00:00.000Z");
  const preview = await previewSmartSaveRecovery({ telegramUserId, repository: repo, now });
  assert.deepEqual(
    { total: preview.totalUnresolved, safe: preview.safeCount, review: preview.reviewCount },
    { total: 3, safe: 1, review: 2 }
  );
  const [direct, saved] = await Promise.all([
    repo.saveDraftAsExpense(first.draft.id, telegramUserId),
    saveSmartSaveRecovery({
      telegramUserId,
      draftIds: [first.draft.id, ambiguous.id, closed.id],
      repository: repo,
      now
    })
  ]);
  assert.ok([true, false].includes(direct.alreadySaved));
  assert.ok(["saved", "already_saved"].includes(saved.results[0].state));
  assert.deepEqual(saved.results.slice(1).map((item) => item.state), ["review", "review"]);
  const retry = await saveSmartSaveRecovery({ telegramUserId, draftIds: [first.draft.id], repository: repo, now });
  assert.equal(retry.results[0].state, "already_saved");
  const stored = await pool.query("SELECT spent_at FROM expenses WHERE user_id = $1", [user.id]);
  assert.equal(stored.rowCount, 1);
  assert.equal(stored.rows[0].spent_at.toISOString(), "2026-08-14T05:00:00.000Z");
});

test("saveDraftAsExpense completes with a one-connection pool", async () => {
  const telegramUserId = 990043;
  const user = await createSmokeUser(telegramUserId);
  const limitedPool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 500 });
  const limitedRepo = createRepository(limitedPool);

  try {
    const draft = await limitedRepo.createDraft(user.id, "coffee 125", [
      expenseItem({ description: "coffee", amount: 125, spent_at: "2026-08-14T05:00:00.000Z" })
    ]);

    const saved = await limitedRepo.saveDraftAsExpense(draft.id, telegramUserId);

    assert.equal(saved.alreadySaved, false);
    assert.equal(saved.expenses.length, 1);
    assert.equal(saved.dashboardSnapshot.baseCurrency, "THB");
    assert.equal(limitedPool.waitingCount, 0);
    assert.equal(limitedPool.idleCount, 1);
  } finally {
    await limitedPool.end();
  }
});

test("travel mode is personal and preserves a mixed month, drafts and budget when switched off", async () => {
  const owner = await createSmokeUser(990821);
  const other = await createSmokeUser(990822);
  const travelRepo = createRepository(pool, { exchangeRates: {
    async ratesFor() { return { INR: { THB: 0.4 }, USD: { THB: 32 }, source: "smoke" }; }
  } });
  const now = new Date("2026-06-24T08:00:00Z");
  assert.equal(owner.travel_currency, null);
  await saveExpense(owner.id, owner.telegram_user_id, { amount: 653 });
  await travelRepo.updateTravelCurrency(owner.telegram_user_id, "INR");
  const active = await travelRepo.getUserByTelegramId(owner.telegram_user_id);
  assert.equal(active.travel_currency, "INR");
  assert.equal((await travelRepo.getUserByTelegramId(other.telegram_user_id)).travel_currency, null);
  const draft = await travelRepo.createDraft(owner.id, "coffee 200", [
    expenseItem({ amount: 200, currency: active.travel_currency })
  ]);
  await travelRepo.updateTravelCurrency(owner.telegram_user_id, null);
  const saved = await travelRepo.saveDraftAsExpense(draft.id, owner.telegram_user_id);
  assert.equal(saved.expenses[0].currency_original, "INR");
  assert.equal(Number(saved.expenses[0].amount_base), 80);
  const usd = await travelRepo.createDraft(owner.id, "taxi 5 USD", [expenseItem({ amount: 5, currency: "USD" })]);
  await travelRepo.saveDraftAsExpense(usd.id, owner.telegram_user_id);
  for (const currency of [null, "IDR", null]) {
    await travelRepo.updateTravelCurrency(owner.telegram_user_id, currency);
    const { user, snapshot } = await travelRepo.dashboard(owner.telegram_user_id, now);
    assert.equal(user.travel_currency, currency);
    assert.equal(snapshot.travelCurrency ?? null, currency);
    assert.equal(user.timezone, owner.timezone);
    assert.equal(snapshot.baseCurrency, "THB");
    assert.equal(snapshot.monthlyBudget, 45000);
    assert.equal(snapshot.month, 893);
    assert.equal(snapshot.display.currency, "USD");
    assert.equal(snapshot.display.month, 27.5);
    assert.notEqual(snapshot.display.monthEstimateAvailable, false);
  }
});

test("one trip survives currency changes, closes once and compares only fully covered non-travel days", async () => {
  const user = await createSmokeUser(990823);
  const other = await createSmokeUser(990824);
  const id = user.telegram_user_id;
  await pool.query("UPDATE users SET created_at = '2026-05-01T00:00:00Z' WHERE id = $1", [user.id]);
  await repo.updateTravelCurrency(id, "INR");
  const period = (await pool.query(
    "UPDATE travel_periods SET started_at = '2026-06-24T05:00:00Z' WHERE user_id = $1 RETURNING id", [user.id]
  )).rows[0];
  await repo.updateTravelCurrency(id, "USD");
  await repo.updateTravelCurrency(id, "USD");
  const closed = await Promise.all([repo.updateTravelCurrency(id, null), repo.updateTravelCurrency(id, null)]);
  assert.deepEqual(closed.map((row) => row.endedTripId).filter(Boolean), [period.id]);
  assert.equal((await pool.query("SELECT * FROM travel_periods WHERE user_id = $1", [user.id])).rows.length, 1);
  await pool.query("UPDATE travel_periods SET ended_at = '2026-06-25T05:00:00Z' WHERE id = $1", [period.id]);
  await saveExpense(user.id, id, { spent_at: "2026-06-24T04:59:59Z", amount: 1000 });
  await saveExpense(user.id, id, { spent_at: "2026-06-24T05:00:00Z", amount: 150 });
  await saveExpense(user.id, id, { spent_at: "2026-06-25T04:59:59Z", amount: 250 });
  await saveExpense(user.id, id, { spent_at: "2026-06-25T05:00:00Z", amount: 2000 });
  await saveExpense(other.id, other.telegram_user_id, { amount: 9000 });
  assert.equal(await repo.getTravelSummary(other.telegram_user_id, period.id), null);
  const summary = await repo.getTravelSummary(id, period.id);
  assert.equal(summary.total, 400);
  assert.equal(summary.days, 2);
  assert.equal(summary.homeDaily, null);

  await saveExpense(user.id, id, { spent_at: "2026-06-23T02:00:00Z", amount: 700 });
  await pool.query(`INSERT INTO no_spending_marks (user_id, local_date, timezone_used)
    SELECT $1, '2026-06-17'::date + value, 'Asia/Bangkok' FROM generate_series(0, 5) AS value`, [user.id]);
  assert.equal((await repo.getTravelSummary(id, period.id)).homeDaily, 100);
  await pool.query(`INSERT INTO travel_periods (user_id, started_at, ended_at)
    VALUES ($1, '2026-06-17T00:00:00Z', '2026-06-18T00:00:00Z')`, [user.id]);
  assert.equal((await repo.getTravelSummary(id, period.id)).homeDaily, null);

  await pool.query("UPDATE users SET travel_currency = 'INR' WHERE id = $1", [other.id]);
  await repo.updateTravelCurrency(other.telegram_user_id, "USD");
  const legacy = await repo.updateTravelCurrency(other.telegram_user_id, null);
  assert.equal((await repo.getTravelSummary(other.telegram_user_id, legacy.endedTripId)).startedAt, null);
});

test("persists ambiguous currency review without a default and saves only after an allowed choice", async () => {
  const repo = createRepository(pool, { exchangeRates: {
    async ratesFor() { return { INR: { THB: 0.4 }, THB: { INR: 2.5 }, source: "smoke" }; }
  } });
  const telegramUserId = 990041;
  const user = await createSmokeUser(telegramUserId);
  const ambiguousItem = expenseItem({ amount: 1000, description: "taxi", needs_review: true });
  ambiguousItem.currency = null;
  ambiguousItem.currency_candidates = ["INR", "IDR"];
  ambiguousItem.review_reason = "currency_ambiguous";
  const draft = await repo.createDraft(user.id, "taxi 1000 rupees", [ambiguousItem]);

  const persisted = await repo.getDraftForTelegramUser(draft.id, telegramUserId);
  assert.equal(persisted.items[0].currency, null);
  assert.deepEqual(persisted.items[0].currency_candidates, ["INR", "IDR"]);
  await assert.rejects(
    () => repo.saveDraftAsExpense(draft.id, telegramUserId),
    { code: "currency_selection_required" }
  );
  const selected = await repo.updateDraftItemForTelegramUser(draft.id, 0, telegramUserId, {
    currency: "INR",
    currency_candidates: undefined,
    review_reason: undefined,
    needs_review: false
  });
  assert.equal(selected.items[0].currency, "INR");
  const saved = await repo.saveDraftAsExpense(draft.id, telegramUserId);
  assert.equal(saved.expenses[0].currency_original, "INR");
});

test("Mini App validates an ambiguous currency against the stored version before updating", async () => {
  const user = await createSmokeUser(990041);
  const item = { ...expenseItem(), currency: null, currency_candidates: ["ARS", "MXN"],
    review_reason: "currency_ambiguous", needs_review: true };
  const draft = await repo.createDraft(user.id, "coffee 100 pesos", [item]);
  const invalid = [{ ...item, currency: "AED", currency_candidates: ["AED"] }];
  await assert.rejects(() => repo.updateMiniAppDraftItems(draft.id, 990041, invalid, draft.version),
    { code: "currency_selection_required" });
  const unchanged = await repo.getDraftForTelegramUser(draft.id, 990041);
  assert.equal(unchanged.version, draft.version);
  assert.deepEqual(unchanged.items, draft.items);
  const categoryEdit = { ...item, category_slug: "transport", needs_review: false, currency_candidates: ["AED"] };
  const reviewed = await repo.updateMiniAppDraftItems(draft.id, 990041, [categoryEdit], draft.version);
  assert.equal(reviewed.items[0].category_slug, "transport");
  assert.equal(reviewed.items[0].currency, null);
  assert.equal(reviewed.items[0].needs_review, true);
  assert.deepEqual(reviewed.items[0].currency_candidates, ["ARS", "MXN"]);
  await assert.rejects(() => repo.confirmDraftWithExplicitAcceptance(draft.id, 990041, { expectedVersion: reviewed.version }),
    { code: "currency_selection_required" });
  const selected = await repo.updateMiniAppDraftItems(draft.id, 990041, [{ ...reviewed.items[0], currency: "MXN" }], reviewed.version);
  assert.equal(selected.items[0].currency, "MXN");
  assert.equal(await repo.updateMiniAppDraftItems(draft.id, 990041, invalid, draft.version), null);
  const changed = await repo.updateMiniAppDraftItems(draft.id, 990041, [{ ...selected.items[0], currency: "THB" }], selected.version);
  await assert.rejects(() => repo.confirmDraftWithExplicitAcceptance(draft.id, 990041, { expectedVersion: selected.version }),
    { code: "draft_version_conflict" });
  const saved = await repo.confirmDraftWithExplicitAcceptance(draft.id, 990041, { expectedVersion: changed.version });
  assert.equal(saved.expenses[0].currency_original, "THB");
  const replay = await repo.confirmDraftWithExplicitAcceptance(draft.id, 990041, { expectedVersion: changed.version });
  assert.equal(replay.alreadySaved, true);
  assert.equal(replay.expenses[0].id, saved.expenses[0].id);
});

test("history preserves the stored budget impact of large and planned expenses", async () => {
  const user = await createSmokeUser(990006);
  for (const impact of ["large_oneoff", "planned"]) {
    await saveExpense(user.id, 990006, { budget_impact: impact, spent_at: "2026-06-24T05:00:00Z" });
  }
  const rows = await repo.listExpensesForTelegramUser(990006, { fromDate: "2026-06-24", toDate: "2026-06-24" });
  assert.deepEqual(rows.map(row => row.budget_impact).sort(), ["large_oneoff", "planned"]);
});

test("explicit review acceptance saves the historical IDR backlog atomically and idempotently", async () => {
  const telegramUserId = 990019;
  const user = await createSmokeUser(telegramUserId);
  await repo.completeOnboardingBudgetSetup(telegramUserId, {
    monthlyBudgetAmount: 45000000,
    baseCurrency: "IDR",
    displayCurrency: "USD"
  });
  const fixtures = [
    { description: "breakfast, fairyteller print", amount: 170000, spent_at: "2026-08-03T05:00:00.000Z", category_slug: "food_cafe", needs_review: true },
    { description: "shop", amount: 220000, spent_at: "2026-07-20T05:00:00.000Z", category_slug: "groceries", needs_review: true },
    { description: "shop", amount: 60000, spent_at: "2026-06-29T05:00:00.000Z", category_slug: "other", needs_review: true }
  ];
  const drafts = [];
  for (const item of fixtures) {
    drafts.push(await repo.createDraft(user.id, item.description, [expenseItem({
      ...item,
      currency: "IDR",
      category_source: "parser"
    })]));
  }

  const preview = await previewSmartSaveRecovery({ telegramUserId, repository: repo, now: new Date("2026-08-17T00:00:00.000Z") });
  assert.deepEqual(
    { draftCount: preview.draftCount, itemCount: preview.itemCount, acceptItemCount: preview.acceptItemCount, requiresInputItemCount: preview.requiresInputItemCount },
    { draftCount: 3, itemCount: 3, acceptItemCount: 3, requiresInputItemCount: 0 }
  );
  const accepted = await acceptReviewRecovery({
    telegramUserId,
    draftIds: drafts.map((draft) => draft.id),
    repository: repo,
    now: new Date("2026-08-17T00:00:00.000Z")
  });
  assert.equal(accepted.savedCount, 3);

  const retry = await Promise.all([
    repo.confirmDraftWithExplicitAcceptance(drafts[0].id, telegramUserId),
    repo.confirmDraftWithExplicitAcceptance(drafts[0].id, telegramUserId)
  ]);
  assert.deepEqual(retry.map((result) => result.alreadySaved), [true, true]);
  const expenses = await pool.query(
    "SELECT amount_original, currency_original, category_slug, spent_at FROM expenses WHERE user_id = $1 ORDER BY spent_at DESC",
    [user.id]
  );
  assert.equal(expenses.rowCount, 3);
  assert.deepEqual(expenses.rows.map((row) => [Number(row.amount_original), row.currency_original, row.category_slug, row.spent_at.toISOString()]), [
    [170000, "IDR", "food_cafe", "2026-08-03T05:00:00.000Z"],
    [220000, "IDR", "groceries", "2026-07-20T05:00:00.000Z"],
    [60000, "IDR", "other", "2026-06-29T05:00:00.000Z"]
  ]);
  const acceptedDrafts = await pool.query("SELECT items FROM drafts WHERE user_id = $1 ORDER BY id", [user.id]);
  assert.ok(acceptedDrafts.rows.every((row) => row.items.every((item) => item.category_source === "user" && item.needs_review === false)));
});

test("saves feedback with source metadata", async () => {
  const user = await createSmokeUser(990008);

  const feedback = await repo.createFeedback({
    userId: user.id,
    telegramUserId: 990008,
    message: "Please make category editing clearer",
    source: "bot"
  });

  assert.equal(feedback.user_id, user.id.toString());
  assert.equal(feedback.telegram_user_id, "990008");
  assert.equal(feedback.message, "Please make category editing clearer");
  assert.equal(feedback.status, "new");
  assert.equal(feedback.source, "bot");

  const stored = await pool.query("SELECT * FROM feedback WHERE id = $1", [feedback.id]);
  assert.equal(stored.rowCount, 1);
  assert.equal(stored.rows[0].source, "bot");
  assert.equal(stored.rows[0].status, "new");
});

test("deletes user-owned data and leaves only a safe audit event", async () => {
  const telegramUserId = 990009;
  const now = new Date("2026-07-09T10:00:00.000Z");
  const user = await createSmokeUser(telegramUserId);

  await repo.recordAppEvent(user.id, "message_received", { source_text: "coffee 120" });
  await repo.createFeedback({
    userId: user.id,
    telegramUserId,
    message: "Delete this feedback too",
    source: "miniapp"
  });
  const releaseNote = await pool.query(
    `INSERT INTO release_notes (version, title_ru, body_ru)
     VALUES ('v.1.990009', 'Smoke', 'Smoke')
     RETURNING id`
  );
  await pool.query(
    "INSERT INTO release_note_deliveries (release_note_id, user_id) VALUES ($1, $2)",
    [releaseNote.rows[0].id, user.id]
  );
  await pool.query(
    `INSERT INTO exchange_rates (rate_date, base_currency, quote_currency, rate, provider)
     VALUES ('2026-07-09', 'USD', 'THB', 32.65, 'smoke')`
  );

  await repo.requestAccountDeletion(telegramUserId, { source: "miniapp", now });
  await repo.advanceAccountDeletion(telegramUserId, { source: "miniapp", now });
  const result = await repo.confirmAccountDeletion({
    telegramUserId,
    source: "miniapp",
    confirmationText: "DELETE",
    now
  });

  assert.deepEqual(result, { status: "deleted" });
  assert.equal(await repo.getUserByTelegramId(telegramUserId), null);
  assert.equal((await pool.query("SELECT * FROM feedback WHERE telegram_user_id = $1", [telegramUserId])).rowCount, 0);
  assert.equal((await pool.query("SELECT * FROM release_note_deliveries WHERE user_id = $1", [user.id])).rowCount, 0);
  assert.equal((await pool.query("SELECT * FROM account_deletion_requests WHERE user_id = $1", [user.id])).rowCount, 0);

  const events = await pool.query("SELECT user_id, event_name, metadata FROM app_events ORDER BY id");
  assert.deepEqual(events.rows, [{ user_id: null, event_name: "account_deleted", metadata: { source: "miniapp" } }]);
  assert.equal((await pool.query("SELECT * FROM exchange_rates WHERE provider = 'smoke'")).rowCount, 1);
});

test("recalculates dashboard budget summary from real expense rows", async () => {
  const user = await createSmokeUser(990003);
  await repo.updateMonthlyBudget(990003, 45000, new Date("2026-06-01T00:00:00+07:00"));
  await saveExpense(user.id, 990003, {
    amount: 1000,
    description: "groceries",
    category_slug: "food_groceries",
    spent_at: "2026-06-03T05:00:00.000Z"
  });
  await saveExpense(user.id, 990003, {
    amount: 500,
    description: "lunch",
    category_slug: "food_cafe",
    spent_at: "2026-06-24T05:00:00.000Z"
  });

  const dashboard = await repo.dashboard(990003, new Date("2026-06-24T12:00:00+07:00"));

  assert.equal(dashboard.snapshot.monthlyBudget, 45000);
  assert.equal(dashboard.snapshot.month, 1500);
  assert.equal(dashboard.snapshot.today, 500);
  assert.equal(dashboard.snapshot.freeRemaining, 43500);
  assert.equal(dashboard.latestExpenses.length, 2);
  assert.equal(dashboard.topCategories[0].category_slug, "food_groceries");
});

test("uses the current non-UTC timezone for a planned payment after the user changes it", async () => {
  const telegramUserId = 990024;
  const user = await createSmokeUser(telegramUserId);
  await pool.query(
    "UPDATE users SET timezone = 'America/Chicago', onboarding_step = 'completed' WHERE id = $1",
    [user.id]
  );
  const planned = await repo.createPlannedExpense(telegramUserId, {
    amount: 1700,
    currency: "THB",
    description: "local rent",
    category_slug: "home",
    recurrence: "monthly",
    due_day: 31
  }, new Date("2026-09-01T00:30:00.000Z"));
  await pool.query(
    "UPDATE users SET timezone = 'America/New_York' WHERE id = $1",
    [user.id]
  );
  const sent = [];
  const beforeLocalHour = createPlannedPaymentReminderService({
    repository: repo,
    sendMessage: async (message) => sent.push(message),
    globalEnabled: true,
    sendHour: 21,
    miniAppUrl: "https://money.example.com",
    now: () => new Date("2026-09-01T00:59:00.000Z")
  });
  const atLocalHour = createPlannedPaymentReminderService({
    repository: repo,
    sendMessage: async (message) => {
      sent.push(message);
      return { result: { message_id: 91 } };
    },
    globalEnabled: true,
    sendHour: 21,
    miniAppUrl: "https://money.example.com",
    now: () => new Date("2026-09-01T01:00:00.000Z")
  });

  assert.equal((await beforeLocalHour.runOnce()).sent, 0);
  assert.equal((await atLocalHour.runOnce()).sent, 1);
  assert.equal(sent.length, 1);

  const paidAt = new Date("2026-09-01T01:05:00.000Z");
  const paid = await repo.payPlannedExpenseForTelegramUser(
    planned.id,
    telegramUserId,
    paidAt,
    { occurrenceDate: "2026-08-31" }
  );
  const payment = await pool.query(
    `SELECT occurrence_date::text, paid_month
     FROM planned_expense_payments
     WHERE planned_expense_id = $1`,
    [planned.id]
  );

  assert.equal(paid.spent_at.toISOString(), paidAt.toISOString());
  assert.deepEqual(payment.rows, [{ occurrence_date: "2026-08-31", paid_month: "2026-08" }]);
});

test("archives and recreates a partially paid weekly plan without rewriting history or today's snapshot", async () => {
  const now = new Date("2026-07-22T10:00:00+07:00");
  await createSmokeUser(990004);
  const planned = await repo.createPlannedExpense(990004, {
    amount: 1000,
    currency: "THB",
    description: "weekly lesson",
    category_slug: "home",
    recurrence: "weekly",
    weekday: 3,
    tags: ["fixed"]
  }, new Date("2026-07-01T00:00:00+07:00"));

  assert.equal(Number(planned.amount_base), 1000);
  assert.equal(planned.disabled_at, null);

  let plannedRows = await repo.listPlannedExpensesForTelegramUser(990004, now);
  assert.equal(plannedRows.length, 1);
  assert.equal(plannedRows[0].description, "weekly lesson");

  const firstPaid = await repo.payPlannedExpenseForTelegramUser(
    planned.id,
    990004,
    new Date("2026-07-01T10:00:00+07:00"),
    { occurrenceDate: "2026-07-01" }
  );
  const secondPaid = await repo.payPlannedExpenseForTelegramUser(
    planned.id,
    990004,
    new Date("2026-07-08T10:00:00+07:00"),
    { occurrenceDate: "2026-07-08" }
  );
  assert.equal(firstPaid.budget_impact, "planned");
  assert.equal(secondPaid.budget_impact, "planned");

  plannedRows = await repo.listPlannedExpensesForTelegramUser(990004, now);
  assert.equal(plannedRows[0].paid_count, 2);
  assert.deepEqual(plannedRows[0].paid_occurrence_dates, ["2026-07-01", "2026-07-08"]);

  const beforeDisableDashboard = await repo.dashboard(990004, now);
  assert.equal(beforeDisableDashboard.snapshot.plannedRemaining, 3000);
  assert.equal(beforeDisableDashboard.snapshot.freeRemaining, 40000);
  assert.equal(beforeDisableDashboard.snapshot.forecastMonthTotal, 5000);
  const beforeRows = {
    expenses: Number((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE user_id = $1", [planned.user_id])).rows[0].count),
    payments: Number((await pool.query("SELECT COUNT(*)::int AS count FROM planned_expense_payments WHERE planned_expense_id = $1", [planned.id])).rows[0].count)
  };

  const firstDisable = await repo.deactivatePlannedExpense(990004, planned.id, now);
  const secondDisable = await repo.deactivatePlannedExpense(990004, planned.id, new Date("2026-07-22T12:00:00+07:00"));

  assert.deepEqual(firstDisable.impact, {
    paidOccurrencesKept: 2,
    paidAmountKept: 2000,
    unpaidOccurrencesRemoved: 3,
    unpaidAmountRemoved: 3000,
    currency: "THB"
  });
  assert.deepEqual(secondDisable, firstDisable);
  assert.equal(firstDisable.plannedExpense.active, false);
  assert.equal(firstDisable.plannedExpense.disabled_at.toISOString(), now.toISOString());

  plannedRows = await repo.listPlannedExpensesForTelegramUser(990004, now);
  assert.equal(plannedRows.length, 0);

  const storedPlan = await pool.query("SELECT active, disabled_at FROM planned_expenses WHERE id = $1", [planned.id]);
  assert.equal(storedPlan.rows[0].active, false);
  assert.equal(storedPlan.rows[0].disabled_at.toISOString(), now.toISOString());
  assert.deepEqual({
    expenses: Number((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE user_id = $1", [planned.user_id])).rows[0].count),
    payments: Number((await pool.query("SELECT COUNT(*)::int AS count FROM planned_expense_payments WHERE planned_expense_id = $1", [planned.id])).rows[0].count)
  }, beforeRows);

  const afterDisableDashboard = await repo.dashboard(990004, now);
  assert.equal(afterDisableDashboard.snapshot.dayPlanLimit, beforeDisableDashboard.snapshot.dayPlanLimit);
  assert.equal(afterDisableDashboard.snapshot.plannedRemaining, 0);
  assert.equal(afterDisableDashboard.snapshot.freeRemaining, 43000);
  assert.equal(afterDisableDashboard.snapshot.forecastMonthTotal, 2000);

  const archived = await repo.listArchivedPlannedExpensesForTelegramUser(990004);
  assert.equal(archived.length, 1);
  assert.equal(archived[0].id, planned.id);
  assert.equal(archived[0].active, false);
  assert.equal(archived[0].disabled_at.toISOString(), now.toISOString());
  assert.equal(archived[0].paid_count, 2);
  assert.equal(archived[0].paid_amount_base, 2000);

  await repo.upsertCurrentReserve(990004, {
    amount: 42000,
    title: "buffer",
    scope: "current"
  }, now);
  const beforeRecreateDashboard = await repo.dashboard(990004, now);
  assert.equal(beforeRecreateDashboard.snapshot.plannedRemaining, 0);

  const recreated = await repo.recreatePlannedExpense(990004, planned.id, {
    amount: 1000,
    currency: "THB",
    description: "weekly lesson restarted",
    category_slug: "home",
    recurrence: "weekly",
    weekday: 3,
    tags: ["fixed"]
  }, "2026-07-23", now);
  assert.notEqual(recreated.id, planned.id);
  assert.equal(recreated.active, true);
  assert.equal(normalizePlannedDateKey(recreated.starts_on), "2026-07-23");

  const activeAfterRecreate = await repo.listPlannedExpensesForTelegramUser(990004, now);
  assert.equal(activeAfterRecreate.length, 1);
  assert.equal(activeAfterRecreate[0].id, recreated.id);
  assert.equal(activeAfterRecreate[0].paid_count, 0);
  assert.deepEqual(activeAfterRecreate[0].paid_occurrence_dates, []);
  assert.equal((await pool.query(
    "SELECT COUNT(*)::int AS count FROM planned_expense_payments WHERE planned_expense_id = $1",
    [recreated.id]
  )).rows[0].count, 0);
  assert.deepEqual({
    expenses: Number((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE user_id = $1", [planned.user_id])).rows[0].count),
    sourcePayments: Number((await pool.query("SELECT COUNT(*)::int AS count FROM planned_expense_payments WHERE planned_expense_id = $1", [planned.id])).rows[0].count)
  }, { expenses: beforeRows.expenses, sourcePayments: beforeRows.payments });

  const sourceAfterRecreate = await repo.listArchivedPlannedExpensesForTelegramUser(990004);
  assert.equal(sourceAfterRecreate.length, 1);
  assert.equal(sourceAfterRecreate[0].id, planned.id);
  assert.equal(sourceAfterRecreate[0].disabled_at.toISOString(), now.toISOString());
  assert.equal(sourceAfterRecreate[0].paid_count, 2);
  assert.equal(sourceAfterRecreate[0].paid_amount_base, 2000);

  const afterRecreateDashboard = await repo.dashboard(990004, now);
  assert.equal(afterRecreateDashboard.plannedMonthSummary.remaining, 1000);
  assert.equal(afterRecreateDashboard.snapshot.plannedRemaining, 1000);
  assert.equal(afterRecreateDashboard.snapshot.forecastMonthTotal, 3000);
  assert.equal(afterRecreateDashboard.snapshot.dayPlanLimit, beforeRecreateDashboard.snapshot.dayPlanLimit);

  const nextDayDashboard = await repo.dashboard(990004, new Date("2026-07-23T10:00:00+07:00"));
  assert.equal(nextDayDashboard.snapshot.plannedRemaining, 1000);
  assert.equal(nextDayDashboard.snapshot.dayPlanLimit, 0);
  assert.ok(nextDayDashboard.snapshot.dayPlanLimit < afterRecreateDashboard.snapshot.dayPlanLimit);
  const dailySnapshots = await pool.query(
    `SELECT day_key::text, budget_amount_base
     FROM daily_budget_snapshots
     WHERE user_id = $1
     ORDER BY day_key`,
    [planned.user_id]
  );
  assert.deepEqual(dailySnapshots.rows.map((row) => row.day_key), ["2026-07-22", "2026-07-23"]);
  assert.equal(Number(dailySnapshots.rows[0].budget_amount_base), beforeRecreateDashboard.snapshot.dayPlanLimit);
  assert.equal(Number(dailySnapshots.rows[1].budget_amount_base), nextDayDashboard.snapshot.dayPlanLimit);
  assert.equal((await pool.query(
    "SELECT COUNT(*)::int AS count FROM app_events WHERE user_id = $1 AND event_name = 'planned_expense_deleted'",
    [planned.user_id]
  )).rows[0].count, 1);
});

test("reminder preferences persist, and tomorrow's notice neither creates nor consumes a payment action", async () => {
  const telegramUserId = 990312;
  const user = await createSmokeUser(telegramUserId);
  assert.equal(user.daily_reminder_hour, 22);
  assert.equal(user.planned_reminder_ahead, false);
  await pool.query("UPDATE users SET onboarding_step = 'completed' WHERE id = $1", [user.id]);
  const planned = await repo.createPlannedExpense(telegramUserId, {
    amount: 1000, currency: "THB", description: "Preview smoke", category_slug: "education",
    recurrence: "monthly", due_day: 27
  }, new Date("2026-07-01T00:00:00+07:00"));
  const settings = { baseCurrency: "THB", displayCurrency: "USD", timezone: "Asia/Bangkok" };
  const claim = {
    userId: user.id, plannedExpenseId: planned.id, occurrenceDate: "2026-07-27",
    localDate: "2026-07-26", timezoneUsed: "Asia/Bangkok", ahead: true
  };
  assert.equal(await repo.claimPlannedPaymentReminder(claim), null);
  await repo.updateUserSettings(telegramUserId, {
    ...settings, dailyEntryReminderEnabled: false, dailyReminderHour: 18, plannedReminderAhead: true
  });
  const saved = await repo.updateUserSettings(telegramUserId, settings);
  assert.equal(saved.daily_reminder_hour, 18);
  assert.equal(saved.planned_reminder_ahead, true);
  assert.equal((await repo.listDailyReminderCandidates()).length, 0);
  assert.equal(await repo.claimPlannedPaymentReminder({ ...claim, userId: 0 }), null);
  const claims = await Promise.all([repo.claimPlannedPaymentReminder(claim), repo.claimPlannedPaymentReminder(claim)]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.ok(await repo.releasePlannedPaymentReminderClaim(claim));
  let current = "2026-07-26T14:00:00Z";
  const sent = [];
  const service = createPlannedPaymentReminderService({
    repository: repo,
    globalEnabled: true,
    now: () => new Date(current),
    sendMessage: async (message) => {
      sent.push(message);
      return { result: { message_id: 100 + sent.length } };
    }
  });
  assert.equal((await service.runOnce()).sent, 1);
  assert.equal((await service.runOnce()).sent, 0);
  assert.equal(sent[0].replyMarkup, undefined);
  assert.equal(await repo.getPlannedPaymentReminderForTelegramUser(planned.id, telegramUserId, claim.occurrenceDate), null);
  assert.equal(await repo.snoozePlannedPaymentReminderForTelegramUser(
    planned.id, telegramUserId, claim.occurrenceDate, "2026-07-28", claim.timezoneUsed
  ), null);
  assert.equal((await repo.listOutstandingPlannedPaymentReminders(planned.id)).length, 0);
  current = "2026-07-27T14:00:00Z";
  assert.equal((await service.runOnce()).sent, 1);
  assert.equal((await service.runOnce()).sent, 0);
  assert.ok(sent[1].replyMarkup.inline_keyboard);
  const due = await repo.getPlannedPaymentReminderForTelegramUser(planned.id, telegramUserId, claim.occurrenceDate);
  assert.equal(due.sent_count, 1);
  assert.equal(Number(due.tg_message_id), 102);
  assert.ok(await repo.snoozePlannedPaymentReminderForTelegramUser(
    planned.id, telegramUserId, claim.occurrenceDate, "2026-07-28", claim.timezoneUsed
  ));
  current = "2026-07-28T14:00:00Z";
  assert.equal((await service.runOnce()).sent, 1);
  assert.equal(sent.length, 3);
});

test("persists idempotent planned reminder delivery, snooze, pay, and disable state", async () => {
  const telegramUserId = 990013;
  const user = await createSmokeUser(telegramUserId);
  const planned = await repo.createPlannedExpense(telegramUserId, {
    amount: 1000,
    currency: "THB",
    description: "reminder smoke",
    category_slug: "education",
    recurrence: "monthly",
    due_day: 27
  }, new Date("2026-07-01T00:00:00+07:00"));
  await pool.query(
    "UPDATE users SET onboarding_step = 'completed' WHERE id = $1",
    [user.id]
  );

  const candidates = await repo.listPlannedPaymentReminderCandidates();
  assert.equal(candidates.some((candidate) => candidate.id === planned.id), true);

  const claim = {
    userId: user.id,
    plannedExpenseId: planned.id,
    occurrenceDate: "2026-07-27",
    localDate: "2026-07-27",
    timezoneUsed: "Asia/Bangkok"
  };
  assert.ok(await repo.claimPlannedPaymentReminder(claim));
  assert.equal(await repo.claimPlannedPaymentReminder(claim), null);
  assert.ok(await repo.releasePlannedPaymentReminderClaim({
    ...claim,
    previousLastSentLocalDate: null,
    previousNextReminderLocalDate: null
  }));
  assert.ok(await repo.claimPlannedPaymentReminder(claim));
  assert.equal(await repo.claimPlannedPaymentReminder(claim), null);
  await repo.recordPlannedPaymentReminderMessage({
    ...claim,
    telegramChatId: telegramUserId,
    telegramMessageId: 77,
    sentAt: new Date("2026-07-27T14:00:00Z")
  });
  assert.ok(await repo.snoozePlannedPaymentReminderForTelegramUser(
    planned.id,
    telegramUserId,
    "2026-07-27",
    "2026-07-28",
    "Asia/Bangkok"
  ));
  assert.ok(await repo.claimPlannedPaymentReminder({ ...claim, localDate: "2026-07-28" }));
  const secondClaim = {
    ...claim,
    occurrenceDate: "2026-08-27",
    localDate: "2026-08-27"
  };
  assert.ok(await repo.claimPlannedPaymentReminder(secondClaim));
  await repo.recordPlannedPaymentReminderMessage({
    ...secondClaim,
    telegramChatId: telegramUserId,
    telegramMessageId: 78,
    sentAt: new Date("2026-08-27T14:00:00Z")
  });
  assert.equal((await repo.listOutstandingPlannedPaymentReminders(planned.id)).length, 2);

  const paid = await repo.payPlannedExpenseForTelegramUser(
    planned.id,
    telegramUserId,
    new Date("2026-07-28T14:00:00+07:00"),
    { occurrenceDate: "2026-07-27" }
  );
  assert.equal(paid.budget_impact, "planned");
  const afterPay = await repo.listPlannedPaymentReminderCandidates();
  assert.deepEqual(
    afterPay.find((candidate) => candidate.id === planned.id).paid_occurrence_dates,
    ["2026-07-27"]
  );

  const disabled = await repo.deactivatePlannedExpense(
    telegramUserId,
    planned.id,
    new Date("2026-07-28T15:00:00+07:00")
  );
  assert.equal(disabled.plannedExpense.active, false);
  const disabledReminders = await repo.markAllPlannedPaymentRemindersTerminal(planned.id, "disabled");
  assert.equal(disabledReminders.length, 2);
  assert.equal(disabledReminders.every((reminder) => reminder.status === "disabled"), true);
  assert.equal((await repo.listOutstandingPlannedPaymentReminders(planned.id)).length, 0);
  assert.equal(
    (await repo.listPlannedPaymentReminderCandidates()).some((candidate) => candidate.id === planned.id),
    false
  );
});

test("a non-zero opening balance alone prevents relabelling a budget's currency", async () => {
  const telegramUserId = 990332;
  await createSmokeUser(telegramUserId);
  await repo.setMonthBaseline(telegramUserId, { amount: 500, currency: "THB" });
  await assert.rejects(repo.updateUserSettings(telegramUserId, { baseCurrency: "USD", displayCurrency: "THB" }),
    { code: "base_currency_has_history" });
  assert.equal((await repo.getUserByTelegramId(telegramUserId)).base_currency, "THB");
});

test("linking yesterday's expense releases a double hold from today's opening budget", async () => {
  const telegramUserId = 990331;
  const user = await createSmokeUser(telegramUserId);
  const now = new Date("2026-07-16T06:00:00Z");
  const item = expenseItem({ amount: 1200, description: "Internet", spent_at: "2026-07-15T06:00:00Z" });
  const plan = await repo.createPlannedExpense(telegramUserId, { ...item, recurrence: "monthly", due_day: 15 }, now);
  const draft = await repo.createDraft(user.id, "Internet 1200", [item]);
  const saved = await repo.saveDraftAsExpense(draft.id, telegramUserId, { planLinkAt: now });
  await repo.linkExpenseToPlan(telegramUserId, saved.planLink.callbackData, now);
  assert.ok((await repo.dashboard(telegramUserId, now)).snapshot.dayPlanLimit > saved.dashboardSnapshot.dayPlanLimit);
  await repo.undoPlannedExpensePaymentForTelegramUser(plan.id, telegramUserId, "2026-07-15", now);
  assert.equal((await repo.dashboard(telegramUserId, now)).snapshot.dayPlanLimit, saved.dashboardSnapshot.dayPlanLimit);
});

test("links a saved Telegram expense once, protects it and restores the same expense on undo", async () => {
  const telegramUserId = 990330;
  const user = await createSmokeUser(telegramUserId);
  const now = new Date("2026-07-15T18:30:00Z");
  const item = expenseItem({ amount: 15000, category_slug: "home", description: "Аренда", spent_at: now.toISOString() });
  const plan = await repo.createPlannedExpense(telegramUserId, { ...item, recurrence: "monthly", due_day: 16 }, now);
  const draft = await repo.createDraft(user.id, "аренда 15000", [item]);
  const saved = await repo.saveDraftAsExpense(draft.id, telegramUserId, { planLinkAt: now });
  const { callbackData } = saved.planLink;
  const expenseId = saved.expenses[0].id;
  assert.equal(saved.dashboardSnapshot.plannedRemaining, 15000);
  assert.equal((await repo.linkExpenseToPlan(telegramUserId + 1, callbackData, now)).status, "unavailable");
  const linked = await Promise.all([1, 2].map(() => repo.linkExpenseToPlan(telegramUserId, callbackData, now)));
  assert.deepEqual(linked.map(r => r.status).sort(), ["already_linked", "linked"]);
  const dashboard = await repo.dashboard(telegramUserId, now);
  assert.equal(dashboard.snapshot.month, 15000);
  assert.equal(dashboard.snapshot.plannedRemaining, 0);
  assert.equal(dashboard.snapshot.dayPlanLimit, saved.dashboardSnapshot.dayPlanLimit);
  assert.equal(dashboard.plannedMonthSummary.paid, 15000);
  assert.equal(dashboard.plannedExpenses[0].paid_occurrences["2026-07-16"].linked_existing, true);
  await assert.rejects(repo.updatePlannedExpense(telegramUserId, plan.id, {
    ...item, recurrence: "monthly", due_day: 17
  }, now), { code: "planned_schedule_linked" });
  await assert.rejects(repo.payPlannedExpenseForTelegramUser(plan.id, telegramUserId, now), { code: "already_paid" });
  await assert.rejects(repo.updateExpenseForTelegramUser(expenseId, telegramUserId, { amount: 1 }, now), { code: "expense_linked_to_plan" });
  await assert.rejects(repo.deleteExpenseForTelegramUser(expenseId, telegramUserId, now), { code: "expense_linked_to_plan" });
  const undo = await repo.undoPlannedExpensePaymentForTelegramUser(plan.id, telegramUserId, "2026-07-16", now);
  assert.equal(undo.expensePreserved, true);
  assert.equal((await repo.linkExpenseToPlan(telegramUserId, callbackData, now)).status, "unavailable");
  const expenses = await repo.listExpensesForTelegramUser(telegramUserId, { now });
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].id, expenseId);
  assert.equal(expenses[0].budget_impact, "regular");
  assert.deepEqual(expenses[0].spent_at, now);
  assert.equal((await repo.dashboard(telegramUserId, now)).snapshot.plannedRemaining, 15000);
  const replay = await repo.saveDraftAsExpense(draft.id, telegramUserId, { planLinkAt: now });
  assert.equal((await repo.linkExpenseToPlan(telegramUserId, replay.planLink.callbackData, now)).status, "linked");
  const disabled = await repo.deactivatePlannedExpense(telegramUserId, plan.id, now);
  assert.equal(disabled.impact.paidAmountKept, 15000);
  assert.equal((await repo.dashboard(telegramUserId, now)).plannedMonthSummary.paid, 15000);
  const archivedUndo = await repo.undoPlannedExpensePaymentForTelegramUser(plan.id, telegramUserId, "2026-07-16", now);
  assert.equal(archivedUndo.expensePreserved, true);
  assert.equal((await repo.getExpenseForTelegramUser(expenseId, telegramUserId)).budget_impact, "regular");
});

test("undoes one exact planned payment without changing today's opening snapshot", async () => {
  const telegramUserId = 990010;
  const user = await createSmokeUser(telegramUserId);
  const planned = await repo.createPlannedExpense(telegramUserId, {
    amount: 1000,
    currency: "THB",
    description: "weekly undo smoke",
    category_slug: "home",
    recurrence: "weekly",
    weekday: 3
  }, new Date("2026-07-01T00:00:00+07:00"));

  await repo.payPlannedExpenseForTelegramUser(planned.id, telegramUserId, new Date("2026-07-01T10:00:00+07:00"), { occurrenceDate: "2026-07-01" });
  await repo.payPlannedExpenseForTelegramUser(planned.id, telegramUserId, new Date("2026-07-08T10:00:00+07:00"), { occurrenceDate: "2026-07-08" });
  const now = new Date("2026-07-22T10:00:00+07:00");
  const before = await repo.dashboard(telegramUserId, now);
  const snapshotBefore = await pool.query(
    "SELECT day_key::text, budget_amount_base FROM daily_budget_snapshots WHERE user_id = $1",
    [user.id]
  );

  const undone = await repo.undoPlannedExpensePaymentForTelegramUser(planned.id, telegramUserId, "2026-07-08", now);
  const repeated = await repo.undoPlannedExpensePaymentForTelegramUser(planned.id, telegramUserId, "2026-07-08", now);
  assert.deepEqual(undone, { status: "undone", occurrenceDate: "2026-07-08" });
  assert.deepEqual(repeated, { status: "already_unpaid", occurrenceDate: "2026-07-08" });
  assert.equal(Number((await pool.query("SELECT COUNT(*)::int AS count FROM planned_expense_payments WHERE planned_expense_id = $1", [planned.id])).rows[0].count), 1);
  assert.equal(Number((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE user_id = $1", [user.id])).rows[0].count), 1);

  const after = await repo.dashboard(telegramUserId, now);
  assert.equal(after.plannedMonthSummary.paid, 1000);
  assert.equal(after.plannedMonthSummary.remaining, 4000);
  assert.equal(after.snapshot.dayPlanLimit, before.snapshot.dayPlanLimit);
  const snapshotAfter = await pool.query(
    "SELECT day_key::text, budget_amount_base FROM daily_budget_snapshots WHERE user_id = $1",
    [user.id]
  );
  assert.deepEqual(snapshotAfter.rows, snapshotBefore.rows);

  await pool.query(
    `INSERT INTO monthly_reserve_instances (
       user_id, period, timezone, currency, budget_amount, reserve_amount, status, closed_at
     ) VALUES ($1, '2026-07', 'Asia/Bangkok', 'THB', 45000, 1000, 'closed', now())`,
    [user.id]
  );
  await assert.rejects(
    () => repo.undoPlannedExpensePaymentForTelegramUser(planned.id, telegramUserId, "2026-07-01", now),
    { code: "planned_payment_undo_blocked" }
  );
  assert.equal(Number((await pool.query("SELECT COUNT(*)::int AS count FROM planned_expense_payments WHERE planned_expense_id = $1", [planned.id])).rows[0].count), 1);
  assert.equal(Number((await pool.query("SELECT COUNT(*)::int AS count FROM expenses WHERE user_id = $1", [user.id])).rows[0].count), 1);
});

test("creates and reads a current reserve through dashboard state", async () => {
  await createSmokeUser(990005);
  await repo.updateMonthlyBudget(990005, 45000, new Date("2026-06-01T00:00:00+07:00"));

  const reserve = await repo.upsertCurrentReserve(990005, {
    amount: 5000,
    title: "camera",
    scope: "current_and_future"
  }, new Date("2026-06-24T12:00:00+07:00"));

  assert.equal(Number(reserve.reserve.reserve_amount), 5000);
  assert.equal(reserve.reserve.period, "2026-06");
  assert.equal(Number(reserve.template.amount), 5000);

  const dashboard = await repo.dashboard(990005, new Date("2026-06-24T12:00:00+07:00"));
  assert.equal(dashboard.snapshot.reserve.amount, 5000);
  assert.equal(dashboard.reserveInstance.status, "active");
  assert.equal(dashboard.reserveTemplate.is_active, true);
});

test("edits and deletes an expense so it no longer participates in totals", async () => {
  const user = await createSmokeUser(990006);
  const created = await saveExpense(user.id, 990006, {
    amount: 250,
    description: "snack",
    category_slug: "food_cafe",
    spent_at: "2026-06-24T05:00:00.000Z"
  });

  const updated = await repo.updateExpenseForTelegramUser(created.id, 990006, expenseItem({
    amount: 400,
    description: "pharmacy",
    category_slug: "health",
    tags: ["medicine"],
    spent_at: "2026-06-24T06:00:00.000Z"
  }));
  assert.equal(Number(updated.amount_original), 400);
  assert.equal(updated.category_slug, "health");
  assert.deepEqual(updated.tags, ["medicine"]);

  let dashboard = await repo.dashboard(990006, new Date("2026-06-24T12:00:00+07:00"));
  assert.equal(dashboard.snapshot.month, 400);

  const deleted = await repo.deleteExpenseForTelegramUser(created.id, 990006);
  assert.equal(Number(deleted.amount_original), 400);

  dashboard = await repo.dashboard(990006, new Date("2026-06-24T12:00:00+07:00"));
  assert.equal(dashboard.snapshot.month, 0);
  assert.equal(dashboard.latestExpenses.length, 0);
});

test("uses user timezone boundaries for day and month expense queries", async () => {
  const user = await createSmokeUser(990007);
  await repo.updateUserSettings(990007, {
    monthlyBudgetAmount: 45000,
    weeklyBudgetAmount: null,
    usdThbRate: 32.65,
    baseCurrency: "THB",
    displayCurrency: "USD",
    interfaceLanguage: "en",
    interfaceTheme: "light",
    timezone: "Asia/Bangkok"
  }, new Date("2026-07-01T00:00:00+07:00"));

  await saveExpense(user.id, 990007, {
    amount: 700,
    description: "local July breakfast",
    category_slug: "food_cafe",
    spent_at: "2026-06-30T18:30:00.000Z"
  });
  await saveExpense(user.id, 990007, {
    amount: 300,
    description: "late June dinner",
    category_slug: "food_cafe",
    spent_at: "2026-06-30T15:30:00.000Z"
  });

  const julyDay = await repo.listExpensesForTelegramUser(990007, {
    period: "today",
    now: new Date("2026-07-01T12:00:00+07:00")
  });
  assert.equal(julyDay.length, 1);
  assert.equal(julyDay[0].description, "local July breakfast");

  const dashboard = await repo.dashboard(990007, new Date("2026-07-01T12:00:00+07:00"));
  assert.equal(dashboard.snapshot.today, 700);
  assert.equal(dashboard.snapshot.month, 700);
});

test("allows metadata-only correction but blocks financial changes in a closed reserve month", async () => {
  const telegramUserId = 990009;
  const user = await createSmokeUser(telegramUserId);
  const expense = await saveExpense(user.id, telegramUserId, {
    amount: 100,
    description: "old name",
    category_slug: "food_cafe",
    spent_at: "2026-06-15T05:00:00.000Z"
  });
  await pool.query(
    `INSERT INTO monthly_reserve_instances (
       user_id, period, timezone, currency, budget_amount, reserve_amount, status, closed_at
     ) VALUES ($1, '2026-06', 'Asia/Bangkok', 'THB', 45000, 1000, 'closed', now())`,
    [user.id]
  );

  const metadata = await repo.updateExpenseForTelegramUser(
    expense.id,
    telegramUserId,
    { description: "corrected name", category_slug: "home", tags: ["fixed"] },
    new Date("2026-07-15T12:00:00.000Z")
  );
  assert.equal(metadata.description, "corrected name");
  assert.equal(metadata.category_slug, "home");
  assert.deepEqual(metadata.tags, ["fixed"]);

  await assert.rejects(
    () => repo.updateExpenseForTelegramUser(expense.id, telegramUserId, { amount: 200 }, new Date("2026-07-15T12:00:00.000Z")),
    { code: "expense_source_month_closed" }
  );
  await assert.rejects(
    () => repo.deleteExpenseForTelegramUser(expense.id, telegramUserId, new Date("2026-07-15T12:00:00.000Z")),
    { code: "expense_delete_blocked" }
  );
});

test("consumes Telegram input sessions atomically and preserves an active session after rollback", async () => {
  const telegramUserId = 990008;
  const user = await createSmokeUser(telegramUserId);
  const now = new Date("2026-07-15T12:00:00.000Z");
  const input = {
    targetType: "draft",
    targetId: 999,
    itemIndex: 0,
    field: "description",
    chatId: telegramUserId,
    messageId: 11,
    language: "en"
  };
  const started = await repo.startTelegramInputSession(telegramUserId, input, now);
  assert.equal(started.outcome, "started");

  const completed = await repo.consumeTelegramInputSession(telegramUserId, {
    sessionId: started.session.id,
    now,
    async apply({ client }) {
      await client.query("UPDATE users SET first_name = $2 WHERE id = $1", [user.id, "Updated"]);
    }
  });
  assert.equal(completed.outcome, "completed");

  const afterCommit = await pool.query("SELECT first_name FROM users WHERE id = $1", [user.id]);
  assert.equal(afterCommit.rows[0].first_name, "Updated");
  const completedSession = await pool.query(
    "SELECT status FROM telegram_input_sessions WHERE id = $1",
    [started.session.id]
  );
  assert.equal(completedSession.rows[0].status, "completed");
  assert.equal(await repo.getRoutableTelegramInputSession(telegramUserId), null);

  const second = await repo.startTelegramInputSession(telegramUserId, { ...input, messageId: 12 }, now);
  await assert.rejects(
    () => repo.consumeTelegramInputSession(telegramUserId, {
      sessionId: second.session.id,
      now,
      async apply({ client }) {
        await client.query("UPDATE users SET first_name = $2 WHERE id = $1", [user.id, "Must rollback"]);
        throw Object.assign(new Error("invalid description"), { code: "expense_invalid_description" });
      }
    }),
    { code: "expense_invalid_description" }
  );
  const afterRollback = await pool.query("SELECT first_name FROM users WHERE id = $1", [user.id]);
  assert.equal(afterRollback.rows[0].first_name, "Updated");
  const activeSession = await pool.query(
    "SELECT status FROM telegram_input_sessions WHERE id = $1",
    [second.session.id]
  );
  assert.equal(activeSession.rows[0].status, "active");

  const promptStored = await repo.setTelegramInputSessionPrompt(telegramUserId, second.session.id, {
    targetType: "draft", targetId: 999, itemIndex: 0, promptMessageId: 99
  }, now);
  assert.equal(promptStored.outcome, "stored");
  const closed = await repo.closeTelegramInputSessionForTarget(telegramUserId, {
    targetType: "draft", targetId: 999, itemIndex: 0
  }, now);
  assert.equal(closed.outcome, "cancelled");
  assert.equal(Number(closed.session.prompt_message_id), 99);
  assert.equal(await repo.getRoutableTelegramInputSession(telegramUserId), null);

  const concurrent = await repo.startTelegramInputSession(telegramUserId, { ...input, messageId: 13 }, now);
  let applyCount = 0;
  const outcomes = await Promise.all([
    repo.consumeTelegramInputSession(telegramUserId, {
      sessionId: concurrent.session.id,
      now,
      async apply() { applyCount += 1; }
    }),
    repo.consumeTelegramInputSession(telegramUserId, {
      sessionId: concurrent.session.id,
      now,
      async apply() { applyCount += 1; }
    })
  ]);
  assert.equal(applyCount, 1);
  assert.deepEqual(outcomes.map((result) => result.outcome).sort(), ["already_consumed", "completed"]);
});

async function createSmokeUser(telegramUserId) {
  const user = await repo.upsertTelegramUser({
    id: telegramUserId,
    firstName: "Smoke",
    username: `pg_${telegramUserId}`
  });
  await repo.updateUserSettings(telegramUserId, {
    monthlyBudgetAmount: 45000,
    weeklyBudgetAmount: null,
    usdThbRate: 32.65,
    baseCurrency: "THB",
    displayCurrency: "USD",
    interfaceLanguage: "en",
    interfaceTheme: "light",
    timezone: "Asia/Bangkok"
  }, new Date("2026-06-01T00:00:00+07:00"));
  return repo.getUserByTelegramId(telegramUserId);
}

async function saveExpense(userId, telegramUserId, overrides = {}) {
  const draft = await repo.createDraft(userId, overrides.description ?? "expense", [
    expenseItem(overrides)
  ]);
  const saved = await repo.saveDraftAsExpense(draft.id, telegramUserId);
  return saved.expenses[0];
}

function expenseItem(overrides = {}) {
  return {
    amount: overrides.amount ?? 100,
    currency: overrides.currency ?? "THB",
    description: overrides.description ?? "expense",
    category_slug: overrides.category_slug ?? "food_cafe",
    category_source: overrides.category_source ?? "user",
    needs_review: overrides.needs_review ?? false,
    tags: overrides.tags ?? [],
    spent_at: overrides.spent_at ?? "2026-06-24T05:00:00.000Z",
    budget_impact: overrides.budget_impact ?? "regular"
  };
}

function smokeJsonResponse(body) {
  return {
    ok: true,
    status: 200,
    async json() { return body; },
    async text() { return JSON.stringify(body); }
  };
}

async function resetPublicSchema() {
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await pool.query("CREATE SCHEMA public");
}

async function truncateDomainTables() {
  const result = await pool.query(`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename <> 'schema_migrations'
    ORDER BY tablename
  `);
  if (!result.rows.length) return;
  const tableList = result.rows.map((row) => `"public"."${row.tablename.replaceAll('"', '""')}"`).join(", ");
  await pool.query(`TRUNCATE ${tableList} RESTART IDENTITY CASCADE`);
}

function assertSafeTestDatabase(value) {
  assert.ok(value, "DATABASE_URL is required for Postgres integration tests");
  const url = new URL(value);
  const databaseName = url.pathname.replace(/^\//, "");
  assert.ok(
    ["localhost", "127.0.0.1"].includes(url.hostname),
    "Postgres integration tests require a localhost DATABASE_URL"
  );
  assert.match(
    databaseName,
    /(^|_)test($|_)/,
    "Postgres integration tests require a test database name"
  );
}

const quietLogger = {
  info() {},
  error() {}
};

test("Telegram ordered recovery retains a completed result until terminal delivery and never skips an older lease", async () => {
  const user = await createSmokeUser(990237);
  const chatId = 880237;
  const a = await repo.claimTelegramExpenseCapture(user.id, chatId, 101, { text: "synthetic first" });
  const b = await repo.claimTelegramExpenseCapture(user.id, chatId, 102, { text: "synthetic second" });
  assert.equal(a.deliveryClaimed, true);
  assert.deepEqual((await repo.listPrecedingTelegramExpenseCaptures(user.id, chatId, 102)).map(row => Number(row.message_id)), [101]);
  await repo.deferTelegramExpenseCapture(user.id, chatId, 102, b.claimVersion);
  assert.ok(!(await repo.listRunnableTelegramExpenseCaptures()).some(row => Number(row.user_id) === Number(user.id)), "expired B must not overtake live A");
  const { draft } = await repo.completeTelegramExpenseCapture({ userId: user.id, chatId, messageId: 101, claimVersion: a.claimVersion, sourceText: "synthetic first", items: [expenseItem({ category_source: "parser" })] });
  const liveReplay = await repo.claimTelegramExpenseCapture(user.id, chatId, 101, { text: "synthetic first" });
  assert.equal(liveReplay.state, "completed");
  assert.equal(liveReplay.deliveryPending, true);
  assert.equal(liveReplay.deliveryClaimed, false);
  assert.equal(String(liveReplay.draft.id), String(draft.id));
  await pool.query("UPDATE telegram_expense_captures SET lease_expires_at = now() - interval '1 second' WHERE user_id = $1", [user.id]);
  const heads = (await repo.listRunnableTelegramExpenseCaptures()).filter(row => Number(row.user_id) === Number(user.id));
  assert.deepEqual(heads.map(row => Number(row.message_id)), [101]);
  const resumed = await repo.claimTelegramExpenseCapture(user.id, chatId, 101, { text: "synthetic first" });
  assert.equal(resumed.state, "completed");
  assert.equal(resumed.deliveryClaimed, true);
  assert.equal(String(resumed.draft.id), String(draft.id));
  assert.equal(await repo.finishTelegramExpenseCaptureDelivery(user.id, chatId, 101, a.claimVersion), false, "stale owner cannot finalize reclaimed delivery");
  assert.equal(await repo.finishTelegramExpenseCaptureDelivery(user.id, chatId, 101, resumed.claimVersion), true);
  assert.deepEqual((await repo.listRunnableTelegramExpenseCaptures()).filter(row => Number(row.user_id) === Number(user.id)).map(row => Number(row.message_id)), [102]);
  const second = await repo.claimTelegramExpenseCapture(user.id, chatId, 102, { text: "synthetic second" });
  await repo.failTelegramExpenseCapture(user.id, chatId, 102, second.claimVersion, "synthetic_parse_failure");
  assert.equal((await repo.readTelegramExpenseCapture(user.id, chatId, 102)).deliveryPending, true);
  await pool.query("UPDATE telegram_expense_captures SET lease_expires_at = now() - interval '1 second' WHERE user_id = $1 AND message_id = 102", [user.id]);
  const failedRecovery = await repo.claimTelegramExpenseCapture(user.id, chatId, 102, { text: "synthetic second" });
  assert.equal(failedRecovery.state, "failed");
  assert.equal(failedRecovery.deliveryClaimed, true);
  assert.equal(failedRecovery.errorCode, "synthetic_parse_failure");
  assert.equal(await repo.finishTelegramExpenseCaptureDelivery(user.id, chatId, 102, failedRecovery.claimVersion), true);
  assert.deepEqual(await repo.listPrecedingTelegramExpenseCaptures(user.id, chatId, 103), []);
  assert.ok(!(await repo.listRunnableTelegramExpenseCaptures()).some(row => Number(row.user_id) === Number(user.id)));
});

for (const [savedBeforeRestart, voice] of [[false, false], [true, false], [false, true], [true, true], ["failed", false]]) {
  test(`Telegram restart resumes the older ${savedBeforeRestart === "failed" ? "failed" : savedBeforeRestart ? "saved" : "parsed"} ${voice ? "voice" : "text"} result before a new expense`, { timeout: 10000 }, async () => {
    const failedBeforeRestart = savedBeforeRestart === "failed";
    const telegramUserId = failedBeforeRestart ? 990242 : (savedBeforeRestart ? 990239 : 990238) + (voice ? 2 : 0);
    const chatId = telegramUserId;
    const user = await createSmokeUser(telegramUserId);
    await pool.query("UPDATE users SET onboarding_step = 'completed' WHERE id = $1", [user.id]);
    const a = await repo.claimTelegramExpenseCapture(user.id, chatId, 201, voice ? { voice: { fileId: "synthetic-file", duration: 2 } } : { text: "coffee 40 THB" });
    let draft;
    if (failedBeforeRestart) await repo.failTelegramExpenseCapture(user.id, chatId, 201, a.claimVersion, "synthetic_parser_failure");
    else ({ draft } = await repo.completeTelegramExpenseCapture({ userId: user.id, chatId, messageId: 201, claimVersion: a.claimVersion, sourceText: "coffee 40 THB", items: [expenseItem({ category_source: "parser", amount: 40 })] }));
    if (savedBeforeRestart === true) await repo.saveDraftAsExpense(draft.id, telegramUserId);
    const effects = [];
    let parses = 0;
    let messageId = 900;
    const refs = new Map();
    const isolatedRepo = { ...repo,
      async listRunnableTelegramExpenseCaptures() { return (await repo.listRunnableTelegramExpenseCaptures()).filter(row => String(row.user_id) === String(user.id)); },
      async saveDraftAsExpense(id, ...args) { const saved = await repo.saveDraftAsExpense(id, ...args); effects.push(String(id) === String(draft?.id) ? "saveA" : "saveB"); return saved; }
    };
    const bot = createTelegramBot({ repository: isolatedRepo, token: "synthetic", miniAppUrl: "https://example.invalid", perfLogger: () => {}, now: () => new Date("2026-09-24T12:00:00Z"),
      expenseParser: { async parse() { parses++; return { expenses: [expenseItem({ category_source: "parser", amount: 12.64 })] }; } },
      voiceTranscriber: { isConfigured: () => true, async transcribeTelegramVoice() { assert.fail("completed voice capture must reuse its transcript"); } },
      telegramClient: {
        async sendMessage(input) { const id = ++messageId; refs.set(id, input.replyParameters?.message_id); if (/couldn.t process/.test(input.text)) effects.push("terminalA"); return { ok: true, result: { message_id: id } }; },
        async editMessageText(input) { effects.push(refs.get(input.messageId) === 201 ? "terminalA" : "terminalB"); return { ok: true, result: { message_id: input.messageId } }; },
        async deleteMessage() { return { ok: true }; }
      }
    });
    const secondUpdate = { message: { message_id: 202, chat: { id: chatId }, from: { id: telegramUserId }, text: "groceries 12.64 THB" } };
    await bot.handleUpdate(secondUpdate);
    assert.deepEqual(effects, [], "live B must stay outside workers until orphaned A is recovered");
    assert.equal(parses, 0);
    await pool.query("UPDATE telegram_expense_captures SET lease_expires_at = now() - interval '1 second' WHERE user_id = $1", [user.id]);
    await bot.resumePendingCaptures();
    await bot.resumePendingCaptures();
    assert.deepEqual(effects, failedBeforeRestart ? ["terminalA", "saveB", "terminalB"] : ["saveA", "terminalA", "saveB", "terminalB"]);
    assert.equal(parses, 1, "completed A reuses its durable draft");
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM expenses WHERE user_id = $1", [user.id])).rows[0].count, failedBeforeRestart ? 1 : 2);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM telegram_expense_captures WHERE user_id = $1 AND payload IS NOT NULL", [user.id])).rows[0].count, 0);
    await bot.handleUpdate(secondUpdate);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM expenses WHERE user_id = $1", [user.id])).rows[0].count, failedBeforeRestart ? 1 : 2);
  });
}

test("December THB → January USD is cancellable, idempotent and scoped to the profile calendar", async () => {
  const id = 990259;
  const user = await createSmokeUser(id);
  const other = await createSmokeUser(id + 1);
  const before = new Date("2026-12-31T16:59:59Z");
  const after = new Date("2026-12-31T17:00:00Z");
  const rates = { USD: { THB: 35 }, INR: { THB: 0.4 }, source: "fixture" };
  const ledger = createRepository(pool, { exchangeRates: { ratesFor: async () => rates } });
  await ledger.updateTravelCurrency(id, "INR");
  await ledger.updateUserSettings(id, {
    baseCurrency: "THB", displayCurrency: "EUR", displayCurrencyFollowsBase: true,
    weeklyBudgetAmount: 7000, timezone: "Asia/Bangkok"
  }, before);
  const original = await saveExpense(user.id, id, { amount: 350, spent_at: before.toISOString() });
  await ledger.createPlannedExpense(id, {
    amount: 3500, currency: "THB", description: "Rent", category_slug: "housing", recurrence: "monthly", due_day: 5
  }, before);
  const preview = await ledger.previewCurrencyChange(id, "USD", before);
  assert.equal(preview.month, "2027-01");
  assert.equal(preview.timezone, "Asia/Bangkok");
  assert.equal(preview.currentBudget, 45000);
  assert.equal(preview.suggestedBudget, 1285.71);
  assert.equal(preview.weeklyBudget, 200);
  assert.equal(preview.plannedTotal, 100);
  const confirm = { id: preview.id, amount: 1300.25 };
  await assert.rejects(ledger.confirmCurrencyChange(id, { id: preview.id }, before), { code: "invalid_currency_budget" });
  await assert.rejects(ledger.confirmCurrencyChange(id + 1, confirm, before), { code: "currency_preview_stale" });
  await ledger.confirmCurrencyChange(id, confirm, before);
  await ledger.cancelCurrencyChange(id, confirm.id, before);
  await assert.rejects(ledger.confirmCurrencyChange(id, confirm, before), { code: "currency_preview_stale" });
  confirm.id = (await ledger.previewCurrencyChange(id, "USD", before)).id;
  await Promise.all([1, 2].map(() => ledger.confirmCurrencyChange(id, confirm, before)));
  await assert.rejects(ledger.upsertCurrentReserve(id, { amount: 30 }, before), { code: "currency_change_pending" });
  const december = await ledger.dashboard(id, before);
  assert.equal(december.snapshot.baseCurrency, "THB");
  assert.equal(december.snapshot.month, 350);
  assert.equal(december.plannedMonthSummary.remaining, 3500);
  assert.equal(december.user.pending_currency_change.amount, confirm.amount);

  const [january, concurrent] = await Promise.all([ledger.dashboard(id, after), ledger.getUserByTelegramId(id, after)]);
  assert.equal(concurrent.base_currency, "USD");
  assert.equal(january.user.currency_history.length, 1);
  assert.equal(january.user.pending_currency_change, null);
  assert.equal(january.user.display_currency, "EUR");
  assert.equal(january.snapshot.display.currency, "USD");
  assert.equal(january.snapshot.monthlyBudget, confirm.amount);
  assert.equal(january.snapshot.month, 0);
  assert.equal(january.snapshot.week, 10);
  assert.equal(january.plannedMonthSummary.remaining, 100);
  assert.equal(january.plannedExpenses[0].currency, "THB");
  assert.equal(january.user.travel_currency, "INR");
  const { draft } = await createTelegramExpenseDraft({
    user: january.user, text: "кофе 200", repository: ledger, expenseParser: createExpenseParser({}),
    parserOptions: { now: after }
  });
  assert.equal(draft.items[0].currency, "INR");
  assert.equal(Number(draft.items[0].amount), 200);
  const mixed = await ledger.createDraft(user.id, "test", [
    expenseItem({ currency: "INR", amount: 200, spent_at: after.toISOString() }),
    expenseItem({ amount: 35, spent_at: before.toISOString() })
  ]);
  const { expenses } = await ledger.saveDraftAsExpense(mixed.id, id, { now: after });
  assert.deepEqual(expenses.map(row => [row.base_currency, Number(row.amount_base)]), [["USD", 2.29], ["THB", 35]]);
  const edited = await ledger.updateExpenseForTelegramUser(original.id, id, { amount: 700 }, after);
  assert.equal(edited.base_currency, "THB");
  assert.equal(Number(edited.amount_base), 700);
  const past = await ledger.dashboard(id, before);
  assert.equal(past.snapshot.month, 735);
  assert.equal(past.snapshot.monthlyBudget, 45000);
  assert.equal(past.plannedMonthSummary.remaining, 3500);
  const rows = await ledger.listExpensesForTelegramUser(id, { fromDate: "2026-12-31", toDate: "2027-01-01", now: after });
  const old = rows.find(row => row.id === original.id);
  assert.equal(old.base_currency, "THB");
  assert.equal(old.summary_currency, "USD");
  assert.equal(old.summary_amount, 20);
  const current = await ledger.dashboard(id, after);
  assert.equal(current.snapshot.week, 23.29);
  assert.equal(current.snapshot.month, 2.29);
  const report = await ledger.buildReportDataForDelivery(current.user, "monthly", monthlyPeriodForSend(after, user.timezone), after);
  assert.equal(report.currency, "THB");
  assert.equal(report.metrics.totalSpent, 735);
  assert.equal(report.budget.amount, 45000);
  const weekly = await ledger.buildReportDataForDelivery(current.user, "weekly",
    weeklyPeriodForSend(new Date("2027-01-04T06:00:00Z"), user.timezone), after);
  assert.equal(weekly.currency, "USD");
  assert.equal(weekly.metrics.totalSpent, 23.29);
  const moved = await ledger.updateExpenseForTelegramUser(original.id, id, { spent_at: after.toISOString() }, after);
  assert.equal(moved.base_currency, "USD");
  assert.equal(Number(moved.amount_original), 700);
  assert.equal(moved.currency_original, "THB");
  assert.equal(Number(moved.amount_base), 20);
  // The Mini App posts all form fields even when only the description was changed.
  rates.USD.THB = 40;
  const renamed = await ledger.updateExpenseForTelegramUser(original.id, id, {
    amount: 700, currency: "THB", spent_at: after.toISOString(), description: "renamed"
  }, after);
  assert.equal(Number(renamed.amount_base), 20);
  await assert.rejects(ledger.updateMonthlyBudget(id, 45000, after, "THB"), { code: "currency_preview_stale" });
  await ledger.updateMonthlyBudget(id, 1600, new Date("2027-02-01T05:00:00Z"), "USD");
  assert.equal((await ledger.dashboard(id, after)).snapshot.monthlyBudget, confirm.amount);
  assert.equal((await ledger.dashboard(id, before)).snapshot.monthlyBudget, 45000);
  assert.equal((await ledger.getUserByTelegramId(id + 1, after)).base_currency, other.base_currency);
});

test("January 1 can move a February switch forward after a payment without changing December", async () => {
  const id = 990263;
  const user = await createSmokeUser(id);
  const december = new Date("2026-12-31T20:59:59Z");
  const now = new Date("2026-12-31T21:01:00Z");
  const rates = { USD: { THB: 35 }, source: "fixture" };
  const ledger = createRepository(pool, { exchangeRates: { ratesFor: async () => rates } });
  await ledger.updateUserSettings(id, {
    baseCurrency: "THB", displayCurrency: "USD", timezone: "Europe/Moscow"
  }, december);
  await ledger.updateTravelCurrency(id, "INR");
  await saveExpense(user.id, id, { amount: 700, spent_at: december.toISOString() });
  await ledger.updateMonthlyBudget(id, 49000, now, "THB");
  const plan = await ledger.createPlannedExpense(id, {
    amount: 350, currency: "THB", description: "Pass", category_slug: "transport", recurrence: "monthly", due_day: 1
  }, now);
  await ledger.payPlannedExpenseForTelegramUser(plan.id, id, now, { occurrenceDate: "2027-01-01" });
  const scheduled = await ledger.previewCurrencyChange(id, "USD", now);
  assert.equal(scheduled.month, "2027-02");
  await ledger.confirmCurrencyChange(id, { id: scheduled.id, amount: 1400 }, now);
  const before = await ledger.dashboard(id, now);
  assert.equal(before.plannedMonthSummary.paid, 350);
  const move = { immediate: true, pendingId: scheduled.id };
  const preview = await ledger.previewCurrencyChange(id, "USD", now, move);
  assert.equal(before.user.can_switch_currency_now, true);
  assert.equal(preview.month, "2027-01");
  assert.equal(preview.currentSpent, 10);
  assert.equal(preview.replacesId, scheduled.id);
  assert.equal((await ledger.dashboard(id, now)).user.pending_currency_change.id, scheduled.id);
  rates.USD.THB = 40;
  const confirm = { id: preview.id, amount: 1400 };
  const results = await Promise.all([1, 2].map(() => ledger.confirmCurrencyChange(id, confirm, now)));
  assert.ok(results.every(result => result.immediate));
  const january = await ledger.dashboard(id, now);
  assert.equal(january.user.pending_currency_change, null);
  assert.equal(january.user.currency_history.length, 1);
  assert.equal(january.user.can_switch_currency_now, false);
  assert.equal(january.user.travel_currency, "INR");
  assert.equal(january.snapshot.baseCurrency, "USD");
  assert.equal(january.snapshot.monthlyBudget, 1400);
  assert.equal(january.snapshot.month, 10);
  assert.equal(january.snapshot.week, 20); // Weekly pace excludes the planned payment.
  assert.equal(january.plannedMonthSummary.paid, 10);
  assert.equal(january.plannedMonthSummary.remaining, 0);
  assert.ok(january.snapshot.dayPlanLimit > 0 && january.snapshot.dayPlanLimit < 50);
  const [payment] = await ledger.listExpensesForTelegramUser(id, { fromDate: "2027-01-01", toDate: "2027-01-01", now });
  assert.equal(payment.currency_original, "THB");
  assert.equal(Number(payment.amount_original), 350);
  assert.equal(payment.base_currency, "USD");
  assert.equal(Number(payment.amount_base), 10);
  const past = await ledger.dashboard(id, december);
  assert.equal(past.snapshot.month, 700);
  assert.equal(past.snapshot.baseCurrency, "THB");
  assert.equal(past.snapshot.monthlyBudget, 45000);
  await assert.rejects(ledger.previewCurrencyChange(id, "THB", now, { immediate: true }), { code: "currency_preview_stale" });
  assert.equal((await ledger.previewCurrencyChange(id, "THB", now)).month, "2027-02");
});

test("current-month quotes expire at local midnight on the 4th and cannot replace a cancelled schedule", async () => {
  const id = 990264;
  await createSmokeUser(id);
  const now = new Date("2027-01-03T16:59:59Z"); // Bangkok
  const late = new Date("2027-01-03T17:00:00Z");
  const ledger = createRepository(pool, { exchangeRates: { ratesFor: async () => ({ USD: { THB: 35 } }) } });
  const scheduled = await ledger.previewCurrencyChange(id, "USD", now);
  await ledger.confirmCurrencyChange(id, { id: scheduled.id, amount: 1200 }, now);
  await assert.rejects(ledger.previewCurrencyChange(id, "USD", now, { immediate: true }), { code: "currency_change_pending" });
  const move = { immediate: true, pendingId: scheduled.id };
  const preview = await ledger.previewCurrencyChange(id, "USD", now, move);
  const confirm = { id: preview.id, amount: 1250 };
  await assert.rejects(ledger.confirmCurrencyChange(id, confirm, late), { code: "currency_preview_stale" });
  assert.equal((await ledger.dashboard(id, late)).user.pending_currency_change.id, scheduled.id);
  await ledger.cancelCurrencyChange(id, scheduled.id, now);
  await assert.rejects(ledger.confirmCurrencyChange(id, confirm, now), { code: "currency_preview_stale" });
  await assert.rejects(ledger.previewCurrencyChange(id, "USD", now, move), { code: "currency_preview_stale" });
  await assert.rejects(ledger.previewCurrencyChange(id, "USD", late, { immediate: true }), { code: "currency_preview_stale" });
  assert.equal((await ledger.dashboard(id, late)).user.can_switch_currency_now, false);
  assert.equal((await ledger.previewCurrencyChange(id, "USD", late)).month, "2027-02");
});

test("January 3 reprices current spending and top-ups once, keeping the original USD and rejecting stale totals", async () => {
  const id = 990265;
  const user = await createSmokeUser(id);
  const first = new Date("2027-01-01T04:00:00Z");
  const now = new Date("2027-01-03T04:00:00Z");
  const rates = { USD: { THB: 40 }, source: "fixture" };
  const ledger = createRepository(pool, { exchangeRates: { ratesFor: async () => rates } });
  await ledger.setCurrentMonthBudget(id, { amount: 14000, isPartialMonth: true }, first);
  await ledger.setMonthBaseline(id, { amount: 70 }, first);
  const topup = await ledger.createBudgetTopupDraft(user.id, "topup", {
    month_key: "2027-01", local_date: "2027-01-01", amount: 350, currency: "THB", occurred_at: first.toISOString()
  }, first);
  await ledger.confirmBudgetTopupDraft(topup.id, id, first);
  const draft = await ledger.createDraft(user.id, "test", [
    expenseItem({ currency: "USD", amount: 5, spent_at: first.toISOString() })
  ]);
  await ledger.saveDraftAsExpense(draft.id, id, { now: first });
  rates.USD.THB = 35;
  const quote = () => ledger.previewCurrencyChange(id, "USD", now, { immediate: true });
  const old = await quote();
  assert.equal(old.currentSpent, 7);
  assert.equal(old.currentTopups, 10);
  const extra = await ledger.createDraft(user.id, "test", [expenseItem({ amount: 35, spent_at: now.toISOString() })]);
  await ledger.saveDraftAsExpense(extra.id, id, { now });
  await assert.rejects(ledger.confirmCurrencyChange(id, { id: old.id, amount: 1100 }, now), { code: "currency_preview_stale" });
  assert.equal((await ledger.dashboard(id, now)).snapshot.month, 305);
  const preview = await quote();
  assert.equal(preview.currentSpent, 8);
  await ledger.confirmCurrencyChange(id, { id: preview.id, amount: 1100 }, now);
  const january = await ledger.dashboard(id, now);
  assert.equal(january.snapshot.month, 8);
  assert.equal(january.snapshot.monthlyBudget, 1110);
  assert.equal(january.currentMonthBudget.topupsTotal, 10);
  assert.equal(january.currentMonthBudget.topups[0].currency_original, "THB");
  assert.equal(january.currentMonthBudget.topups[0].base_currency, "USD");
  assert.equal((await ledger.dashboard(id, new Date("2027-02-01T04:00:00Z"))).snapshot.monthlyBudget, 1100);
});

test("writes prepared in THB cannot replace USD plans, budget or daily limit after an immediate switch", async () => {
  const id = 990266;
  const user = await createSmokeUser(id);
  const now = new Date("2027-01-02T10:00:00Z");
  const rates = { USD: { THB: 35 } };
  const ledger = createRepository(pool, { exchangeRates: { ratesFor: async () => rates } });
  const plan = { amount: 350, currency: "THB", description: "Pass", category_slug: "transport", recurrence: "monthly", due_day: 4 };
  const existing = await ledger.createPlannedExpense(id, plan, now);
  const preview = await ledger.previewCurrencyChange(id, "USD", now, { immediate: true });
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let waiting = 0;
  const wait = async () => {
    if (++waiting === 5) paused.resolve();
    await resume.promise;
    return rates;
  };
  const slow = createRepository({
    connect: () => pool.connect(),
    async query(sql, params) {
      if (sql.includes("INSERT INTO daily_budget_snapshots")) await wait();
      return pool.query(sql, params);
    }
  }, { exchangeRates: { ratesFor: wait } });
  const input = { ...plan, amount: 20, currency: "USD" };
  const results = Promise.allSettled([
    slow.createPlannedExpense(id, input, now), slow.updatePlannedExpense(id, existing.id, input, now),
    slow.setCurrentMonthBudget(id, input, now), slow.setMonthBaseline(id, input, now), slow.dashboard(id, now)
  ]);
  await paused.promise;
  try {
    await ledger.confirmCurrencyChange(id, { id: preview.id, amount: 1200 }, now);
  } finally {
    resume.resolve();
  }
  const outcomes = await results;
  assert.deepEqual(outcomes.map(row => row.reason?.code), [
    "planned_expense_changed_retry", "planned_expense_changed_retry", "currency_preview_stale", "currency_preview_stale", undefined
  ]);
  const dashboard = await ledger.dashboard(id, now);
  assert.equal(dashboard.snapshot.monthlyBudget, 1200);
  assert.equal(dashboard.snapshot.month, 0);
  assert.ok(dashboard.snapshot.dayPlanLimit < 50);
  assert.equal(dashboard.plannedMonthSummary.remaining, 10);
  assert.equal(dashboard.user.id, user.id);
});

test("a switch never rounds a positive opening balance to zero", async () => {
  const id = 990267;
  await createSmokeUser(id);
  const now = new Date("2027-01-02T10:00:00Z");
  const ledger = createRepository(pool, { exchangeRates: { ratesFor: async () => ({ USD: { THB: 35 } }) } });
  await ledger.setMonthBaseline(id, { amount: 0.1, currency: "THB" }, now);
  await assert.rejects(ledger.previewCurrencyChange(id, "USD", now, { immediate: true }),
    { code: "currency_conversion_unavailable" });
  assert.equal((await ledger.previewCurrencyChange(id, "USD", now)).month, "2027-02");
});

test("currency previews fail closed on missing rates, stale terms and active reserve templates", async () => {
  const id = 990261;
  await createSmokeUser(id);
  const now = new Date("2026-12-20T06:00:00Z");
  const ledger = createRepository(pool, { exchangeRates: { ratesFor: async () => ({ USD: { THB: 35 } }) } });
  await assert.rejects(ledger.updateUserSettings(id, { baseCurrency: "USD", displayCurrency: "USD" }, now),
    { code: "base_currency_has_history" });
  await assert.rejects(ledger.previewCurrencyChange(id, "INR", now), { code: "exchange_rate_unavailable" });
  const preview = await ledger.previewCurrencyChange(id, "USD", now);
  const confirm = { id: preview.id, amount: 1000 };
  await assert.rejects(ledger.confirmCurrencyChange(id, confirm, new Date("2027-01-01T00:00:00Z")), { code: "currency_preview_stale" });
  await ledger.upsertCurrentReserve(id, { amount: 50, scope: "current_and_future" }, now);
  await assert.rejects(ledger.confirmCurrencyChange(id, confirm, now), { code: "reserve_blocks_base_currency_change" });
  await ledger.disableCurrentReserve(id, "current", now);
  await assert.rejects(ledger.previewCurrencyChange(id, "USD", now), { code: "reserve_blocks_base_currency_change" });
  assert.equal((await ledger.getUserByTelegramId(id, now)).pending_currency_change, null);
});

test("a top-up and custom second currency stay independent of a change, even if the first January action is saving a draft", async () => {
  const id = 990262;
  const user = await createSmokeUser(id);
  const ledger = createRepository(pool, { exchangeRates: { ratesFor: async () => ({ USD: { THB: 35 } }) } });
  const december = new Date("2026-12-24T09:00:00Z");
  const january = new Date("2027-01-01T09:00:00Z");
  await ledger.updateUserSettings(id, {
    baseCurrency: "THB", displayCurrency: "EUR", timezone: user.timezone
  }, december);
  const topup = await ledger.createBudgetTopupDraft(user.id, "topup", {
    month_key: "2026-12", local_date: "2026-12-24", amount: 500, currency: "THB", occurred_at: december.toISOString()
  }, december);
  await ledger.confirmBudgetTopupDraft(topup.id, id, december);
  const preview = await ledger.previewCurrencyChange(id, "USD", december);
  assert.equal(preview.currentBudget, 45500);
  assert.equal(preview.regularBudget, 45000);
  assert.equal(preview.weeklyBudget, null);
  await ledger.confirmCurrencyChange(id, { id: preview.id, amount: 1400 }, december);
  const draft = await ledger.createDraft(user.id, "coffee", [expenseItem({
    amount: 70, spent_at: january.toISOString()
  })]);
  const { expenses, dashboardSnapshot } = await ledger.saveDraftAsExpense(draft.id, id, { now: january });
  assert.equal(expenses[0].base_currency, "USD");
  assert.equal(Number(expenses[0].amount_base), 2);
  assert.equal(dashboardSnapshot.monthlyBudget, 1400);
  assert.equal(dashboardSnapshot.display.currency, "EUR");
  const old = await ledger.dashboard(id, december);
  assert.equal(old.snapshot.monthlyBudget, 45500);
  assert.equal(old.currentMonthBudget.topups[0].base_currency, "THB");
  await assert.rejects(ledger.cancelCurrencyChange(id, preview.id, january), { code: "currency_preview_stale" });
});
