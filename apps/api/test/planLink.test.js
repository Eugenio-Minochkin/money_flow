import test from "node:test";
import assert from "node:assert/strict";
import { createTelegramBot } from "../src/telegram.js";
import { createRepository } from "../src/repository.js";
import { findPlanLink, parsePlanLink } from "../src/planLink.js";
import { parseExpenseText } from "../../../packages/shared/src/parser.js";

const now = new Date("2026-07-15T18:30:00Z");
const user = { id: "7", telegram_user_id: 100, timezone: "Asia/Bangkok", base_currency: "THB", interface_language: "ru" };
const expense = {
  id: "81", user_id: "7", draft_id: "15", currency_original: "THB", amount_original: "15000.00",
  amount_base: "15000.00", base_currency: "THB", description: "заплатил за квартиру",
  category_slug: "home", budget_impact: "regular", spent_at: now, updated_at: now
};
const planned = {
  id: "41", user_id: "7", currency: "THB", amount: "15000.00", description: "Аренда квартиры",
  recurrence: "monthly", due_day: 16, active: true, paid_occurrence_dates: []
};

test("one same-day, same-currency plan is offered in the owner's calendar without fuzzy matches", () => {
  const match = findPlanLink(expense, [planned], user, now);
  assert.equal(match.occurrenceDate, "2026-07-16");
  assert.equal(match.description, "Аренда квартиры");
  assert.deepEqual(parsePlanLink(match.callbackData), { expenseId: "81", planId: "41" });
  const maxId = "9223372036854775807";
  const max = findPlanLink({ ...expense, id: maxId }, [{ ...planned, id: maxId }], user, now);
  assert.ok(Buffer.byteLength(max.callbackData) <= 64);
  assert.equal(parsePlanLink(max.callbackData).expenseId, maxId);
  assert.equal(parsePlanLink(max.callbackData + "x"), null);
  assert.equal(parsePlanLink(max.callbackData.replace(maxId, "9223372036854775808")), null);
  for (const patch of [
    { active: false }, { user_id: "8" }, { currency: "USD" }, { amount: 15000.01 },
    { due_day: 15 }, { due_day: 17 }, { description: "Аренда квартиры на выходные" },
    { paid_occurrence_dates: ["2026-07-16"] }, { paid_occurrence_dates: ["2026-07-14"] },
    { starts_on: "2026-07-17" }
  ]) assert.equal(findPlanLink(expense, [{ ...planned, ...patch }], user, now), null);
  for (const patch of [
    { user_id: "8" }, { budget_impact: "large_oneoff" }, { budget_impact: "planned" },
    { base_currency: "USD" }, { spent_at: "2026-07-16T00:00:00Z" },
    { spent_at: "2026-06-16T00:00:00Z" }, { description: "не заплатил за квартиру" }
  ]) assert.equal(findPlanLink({ ...expense, ...patch }, [planned], user, now), null);
  assert.equal(findPlanLink(expense, [planned, { ...planned, id: "42" }], user, now), null);
  assert.ok(findPlanLink({ ...expense, description: "  АРЕНДА  " }, [{ ...planned, description: "аренда" }], user, now));
  assert.ok(findPlanLink(expense, [{ ...planned, recurrence: "twice_monthly", due_days: [1, 16], paid_occurrence_dates: ["2026-07-01"] }], user, now));
  assert.ok(findPlanLink(expense, [{ ...planned, recurrence: "weekly", weekday: 4, paid_occurrence_dates: ["2026-07-09"] }], user, now));
  assert.notEqual(findPlanLink({ ...expense, updated_at: new Date(+now + 1000) }, [planned], user, now).callbackData, match.callbackData);
});

test("Telegram offers the link on the saved receipt and changes nothing before the private callback", async () => {
  const calls = [];
  let draft;
  const repository = {
    async upsertTelegramUser() { return user; },
    async getUserByTelegramId() { return user; },
    async createDraft(_id, _text, items) { draft = { id: "15", items, status: "pending" }; return draft; },
    async getDraftForTelegramUser() { return draft; },
    async setDraftMessageRef() {},
    async saveDraftAsExpense(_id, _user, options) {
      calls.push("saved");
      return {
        expenses: [expense], dashboardSnapshot: { baseCurrency: "THB", monthlyBudget: 42000, month: 15000 },
        planLink: options.planLinkAt && findPlanLink(expense, [planned], user, options.planLinkAt)
      };
    },
    async linkExpenseToPlan(telegramUserId, data, at) {
      calls.push({ telegramUserId, data, at });
      return { status: "linked", expense, planId: "41", occurrenceDate: "2026-07-16" };
    },
    async dashboard() { throw new Error("dashboard failed after commit"); },
    async listOutstandingPlannedPaymentReminders() { throw new Error("reminder unavailable"); }
  };
  const bot = createTelegramBot({
    repository, miniAppUrl: "https://example.test", now: () => now, perfLogger() {},
    expenseParser: { async parse(text) { return parseExpenseText(text, { now, timeZone: user.timezone, defaultCurrency: "THB" }); } },
    telegramClient: {
      async sendMessage(message) { calls.push(message); return { ok: true, result: { message_id: 25 } }; },
      async editMessageText(message) { calls.push(message); return { ok: true, result: { message_id: 25 } }; },
      async sendWidget() { calls.push("widget"); return { ok: true }; },
      async answerCallbackQuery(message) { calls.push(message); return { ok: true }; }
    }
  });
  const chat = { id: 100, type: "private" };
  const from = { id: 100, first_name: "Test" };
  await bot.handleUpdate({ message: { from, chat, message_id: 5, text: "заплатил за квартиру 15000" } });
  assert.equal(calls.filter(c => c === "saved").length, 1);
  assert.equal(calls.some(c => c.telegramUserId), false);
  const receipt = calls.find(c => c.replyMarkup);
  const offer = receipt.replyMarkup.inline_keyboard[0][0];
  assert.equal(offer.text, "Связать с планом");
  assert.match(receipt.text, /В плане на 16\.07.*Аренда квартиры.*без второй траты/);
  assert.equal(calls.includes("widget"), false);
  const data = offer.callback_data;
  const callback = { id: "offer", from, data, message: { chat, message_id: 25 } };
  await bot.handleUpdate({ callback_query: { ...callback, message: { chat: { ...chat, id: 101 } } } });
  await bot.handleUpdate({ callback_query: { ...callback, data: data + "!" } });
  assert.equal(calls.some(c => c.telegramUserId), false);
  await bot.handleUpdate({ callback_query: callback });
  assert.deepEqual(calls.filter(c => c.telegramUserId), [{ telegramUserId: 100, data, at: now }]);
  assert.equal(calls.filter(c => c === "saved").length, 1);
  const updated = calls.findLast(c => c.replyMarkup);
  assert.match(updated.text, /Платёж отмечен/);
  assert.equal(updated.replyMarkup.inline_keyboard.flat().some(button => button.callback_data), false);
});

test("reviewed drafts use the same offer, escape names, and keep widgets for unmatched expenses", async () => {
  const calls = [];
  const owner = { ...user, interface_language: "en" };
  const reviewed = { ...expense, description: "Rent <test>" };
  const plan = { ...planned, description: reviewed.description };
  const repository = {
    async getUserByTelegramId() { return owner; },
    async confirmDraftWithExplicitAcceptance(id, _user, options) {
      return {
        expenses: [reviewed], dashboardSnapshot: { baseCurrency: "THB", monthlyBudget: 42000, month: 15000 },
        planLink: findPlanLink(reviewed, id === "15" ? [plan] : [], owner, options.planLinkAt)
      };
    },
    async setDraftMessageRef() {}
  };
  const bot = createTelegramBot({
    repository, miniAppUrl: "https://example.test", now: () => now, perfLogger() {},
    telegramClient: {
      async editMessageText(message) { calls.push(message); return { ok: true }; },
      async sendWidget() { calls.push("widget"); return { ok: true, result: { message_id: 28 } }; },
      async answerCallbackQuery() { return { ok: true }; },
      async deleteMessage() { return { ok: true }; }
    }
  });
  for (const id of ["15", "16"]) {
    await bot.handleUpdate({ callback_query: {
      id, from: { id: 100 }, data: `confirm:${id}`, message: { chat: { id: 100, type: "private" }, message_id: 27 }
    } });
  }
  assert.equal(calls[0].replyMarkup.inline_keyboard[0][0].text, "Link to plan");
  assert.match(calls[0].text, /Rent &lt;test&gt;.*without.*expense/);
  assert.equal(calls[1], "widget");
});

test("link rechecks stale data and closed months before writing and never inserts a second expense", async () => {
  const { callbackData } = findPlanLink(expense, [planned], user, now);
  for (const mode of ["success", "closed", "changed", "foreign", "paid", "ambiguous"]) {
    const statements = [];
    const client = {
      async query(sql, values = []) {
        statements.push({ sql, values });
        if (sql.includes("FROM planned_expenses") && sql.includes("FOR UPDATE")) {
          return { rows: mode === "foreign" ? [] : [{ ...planned, timezone: user.timezone, base_currency: user.base_currency }] };
        }
        if (sql.includes("FROM expenses") && sql.includes("FOR UPDATE")) return { rows: [expense] };
        if (sql.includes("SELECT timezone FROM users")) return { rows: [user] };
        if (sql.includes("FROM planned_expenses")) {
          if (mode === "ambiguous") return { rows: [planned, { ...planned, id: "42" }] };
          if (mode === "paid") return { rows: [{ ...planned, paid_occurrence_dates: ["2026-07-16"] }] };
          return { rows: [mode === "changed" ? { ...planned, amount: "10000.00" } : planned] };
        }
        if (sql.includes("FROM monthly_reserve_instances")) return { rows: mode === "closed" ? [{ period: "2026-07" }] : [] };
        if (sql.startsWith("UPDATE expenses")) return { rows: [{ ...expense, budget_impact: "planned" }] };
        if (sql.startsWith("INSERT INTO planned_expense_payments")) return { rows: [{ id: 1 }] };
        return { rows: [] };
      },
      release() {}
    };
    const repo = createRepository({ async connect() { return client; } });
    const result = await repo.linkExpenseToPlan(100, callbackData, now);
    assert.equal(result.status, mode === "success" ? "linked" : "unavailable", mode);
    assert.ok(!statements.some(({ sql }) => sql.includes("INSERT INTO expenses") || sql.includes("daily_budget_snapshots")));
    const writes = statements.filter(({ sql }) => /^(INSERT|UPDATE|DELETE)/.test(sql));
    if (mode === "success") {
      assert.equal(statements.at(-1).sql, "COMMIT");
      assert.ok(statements.some(({ sql }) => sql.includes("pg_advisory_xact_lock")));
      assert.equal(writes.length, 2);
      assert.deepEqual(writes.find(({ sql }) => sql.startsWith("INSERT")).values, ["41", "81", "2026-07", now, "2026-07-16", "2026-07"]);
    } else {
      assert.equal(writes.length, 0);
      assert.equal(statements.at(-1).sql, "ROLLBACK");
    }
  }
});

test("plan edits cannot orphan a linked occurrence or change its payment key", async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.startsWith("SELECT * FROM users") || sql.startsWith("SELECT base_currency FROM users")) return { rows: [user] };
      if (sql.startsWith("UPDATE planned_expenses")) return { rows: [planned] };
      if (sql.includes("FROM planned_expense_payments") && sql.includes("linked_existing")) {
        return { rows: [{ occurrence_date: "2026-07-16", paid_key: "2026-07" }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const repo = createRepository({ query: client.query, async connect() { return client; } });
  for (const patch of [{ due_day: 17 }, { recurrence: "weekly", weekday: 4 }]) {
    await assert.rejects(repo.updatePlannedExpense(100, 41, { ...planned, ...patch }, now), { code: "planned_schedule_linked" });
    assert.equal(statements.at(-1), "ROLLBACK");
  }
  await repo.updatePlannedExpense(100, 41, { ...planned, amount: 16000 }, now);
  assert.ok(statements.includes("COMMIT"));
  assert.equal(statements.some(sql => sql.includes("UPDATE expenses")), false);
});
