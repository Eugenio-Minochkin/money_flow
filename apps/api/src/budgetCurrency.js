import { randomUUID } from "node:crypto";
import { isSupportedCurrency, normalizeCurrency } from "../../../packages/shared/src/currencies.js";
import { resolveUserTimeZone, timeZoneMonthBounds, timeZoneMonthKey, timeZoneMonthState } from "../../../packages/shared/src/time.js";
import { plannedOccurrenceDateKeysForPeriod } from "./plannedOccurrenceDates.js";

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function period(user, date) {
  return timeZoneMonthKey(date, resolveUserTimeZone(user));
}

function nextMonth(user, now) {
  const [year, month] = period(user, now).split("-").map(Number);
  return new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 7);
}

export function canSwitchCurrencyNow(user, now) {
  const { period, dayOfMonth } = timeZoneMonthState(now, resolveUserTimeZone(user));
  return dayOfMonth <= 3 && !user.currency_history?.some(change => change.month >= period);
}

function switchMonth(user, now, immediate) {
  if (!immediate) return nextMonth(user, now);
  if (!canSwitchCurrencyNow(user, now)) fail("currency_preview_stale");
  return period(user, now);
}

function rounded(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

// Also used by paths that can run before the first dashboard or Telegram
// request of the new month (draft confirmation, scheduled reports, etc.).
export function budgetAt(user, date) {
  if (!user?.currency_history?.length && !user?.pending_currency_change
      && !Object.keys(user?.previous_monthly_budgets ?? {}).length) return user;
  const month = period(user, date);
  const pending = user.pending_currency_change;
  if (pending && pending.month <= month) {
    return { ...user, budgetMonth: month, base_currency: pending.to, monthly_budget_amount: pending.amount,
      weekly_budget_amount: pending.weeklyBudget };
  }
  const expired = user.currency_history?.find(change => change.month > month);
  const boundary = Object.keys(user.previous_monthly_budgets ?? {}).sort().find(key => key > month);
  const previous = boundary && (!expired || boundary < expired.month)
    ? user.previous_monthly_budgets[boundary] : expired?.previousBudget;
  if (!expired && previous == null) return user;
  return {
    ...user, budgetMonth: month,
    base_currency: expired?.from ?? user.base_currency,
    monthly_budget_amount: previous,
    weekly_budget_amount: expired ? expired.previousWeekly : user.weekly_budget_amount
  };
}

// One conversion table for SQL totals, comparisons, receipts and history.
// Use only transitions that were effective at the end of the reporting period.
export function budgetRates(user) {
  const changes = [...(user.currency_history ?? [])];
  if (user.pending_currency_change) changes.push(user.pending_currency_change);
  const rates = { [user.base_currency]: 1 };
  let rate = 1;
  let currency = user.base_currency;
  for (const change of changes.reverse()) {
    if (user.budgetMonth && change.month > user.budgetMonth) continue;
    if (change.to !== currency) continue;
    currency = change.from;
    rate *= change.rate;
    rates[change.from] ??= rate;
  }
  return rates;
}

export function budgetRate(user, from) {
  if (!from || from === user.base_currency) return 1;
  return budgetRates(user)[from] ?? fail("exchange_rate_unavailable");
}

export function inReportCurrency(row, user) {
  if (!row.base_currency || row.base_currency === user.base_currency) return row;
  return { ...row, amount_base: rounded(Number(row.amount_base) * budgetRate(user, row.base_currency)),
    base_currency: user.base_currency };
}

export function planAt(plan, month) {
  const boundary = Object.keys(plan.previous_base_amounts ?? {}).sort().find(key => key > month);
  return boundary ? { ...plan, amount_base: plan.previous_base_amounts[boundary] } : plan;
}

export async function withLockedUser(pool, telegramUserId, operation) {
  const client = pool.connect ? await pool.connect() : pool;
  try {
    await client.query("BEGIN");
    const { rows: [user] } = await client.query(
      "SELECT * FROM users WHERE telegram_user_id = $1 FOR UPDATE", [telegramUserId]
    );
    const result = user ? await operation(client, user) : null;
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release?.();
  }
}

async function checkReserves(client, user, currentMonth = null) {
  const { rows: [row] } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM monthly_reserve_instances WHERE user_id = $1
                   AND (status = 'active' OR (period = $2 AND status = 'closed')))
         OR EXISTS (SELECT 1 FROM recurring_reserve_templates WHERE user_id = $1 AND is_active) AS blocked`,
    [user.id, currentMonth]
  );
  if (row.blocked) fail("reserve_blocks_base_currency_change");
}

// Use identical decimal arithmetic at preview and activation. If the payment
// is already denominated in the new currency its original amount wins.
const planEstimate = "CASE WHEN currency = $2 THEN amount ELSE ROUND(amount_base * $3::numeric, 2) END";

async function plannedTotal(client, owner, change) {
  const { rows } = await client.query(
    `SELECT active, recurrence, due_day, due_days, weekday, due_date, starts_on,
            ${planEstimate} AS estimate FROM planned_expenses
     WHERE user_id = $1`,
    [owner.id, change.to, change.rate]
  );
  let total = 0;
  for (const plan of rows) {
    if (Number(plan.estimate) >= 1e12) fail("invalid_currency_budget");
    if (plan.active) total += Number(plan.estimate) * plannedOccurrenceDateKeysForPeriod(plan, change.month).length;
  }
  return rounded(total);
}

// Round each entry in PostgreSQL, using the same expression in the quote and the write.
const entryEstimate = "CASE WHEN currency_original = $2 THEN amount_original ELSE ROUND(amount_base * $3::numeric, 2) END";

async function currentMonthAmounts(client, owner, change, apply = false) {
  const { start, end } = timeZoneMonthBounds(change.month, change.timezone);
  const amounts = {};
  for (const [table, filter, values, key] of [
    ["expenses", "spent_at >= $5 AND spent_at < $6", [start, end], "currentSpent"],
    ["budget_topups", "month_key = $5 AND deleted_at IS NULL", [change.month], "currentTopups"]
  ]) {
    const params = [owner.id, change.to, change.rate, change.from, ...values];
    const { rows: [row] } = await client.query(
      `SELECT COALESCE(SUM(estimate), 0) AS total,
              BOOL_OR(estimate <= 0 OR estimate >= 1e12 OR base_currency <> $4) AS invalid
       FROM (SELECT ${entryEstimate} AS estimate, base_currency FROM ${table}
             WHERE user_id = $1 AND ${filter}) entries`,
      params
    );
    if (row.invalid) fail("currency_conversion_unavailable");
    amounts[key] = Number(row.total);
    if (apply) {
      await client.query(
        `UPDATE ${table} SET base_currency = $2, amount_base = ${entryEstimate},
           converted_amounts = converted_amounts || jsonb_build_object($2::text, ${entryEstimate})
         WHERE user_id = $1 AND base_currency = $4 AND ${filter}`,
        params
      );
    }
  }
  const { rows: [baseline] } = await client.query(
    `SELECT amount_base, ROUND(amount_base * $3::numeric, 2) AS estimate FROM month_baselines
     WHERE user_id = $1 AND month_key = $2`, [owner.id, change.month, change.rate]
  );
  if (baseline) {
    if (Number(baseline.estimate) >= 1e12 || (Number(baseline.amount_base) > 0 && Number(baseline.estimate) === 0)) {
      fail("currency_conversion_unavailable");
    }
    amounts.currentSpent = rounded(amounts.currentSpent + Number(baseline.estimate));
    if (apply) await client.query("UPDATE month_baselines SET amount_base = $3 WHERE user_id = $1 AND month_key = $2",
      [owner.id, change.month, baseline.estimate]);
  }
  return amounts;
}

async function applyChange(client, owner, change) {
  const history = {
    id: change.id, month: change.month, from: change.from, to: change.to, amount: change.amount,
    rate: change.rate, source: change.source, immediate: change.immediate,
    previousBudget: owner.previous_monthly_budgets?.[change.month] ?? owner.monthly_budget_amount,
    previousWeekly: owner.weekly_budget_amount
  };
  await client.query(
    `UPDATE planned_expenses
     SET previous_base_amounts = previous_base_amounts || jsonb_build_object($4::text, amount_base),
         amount_base = ${planEstimate}
     WHERE user_id = $1`,
    [owner.id, change.to, change.rate, change.month]
  );
  const { rows: [result] } = await client.query(
    `UPDATE users SET base_currency = $2, monthly_budget_amount = $3, weekly_budget_amount = $4,
       currency_history = currency_history || $5::jsonb, pending_currency_change = NULL, currency_preview = NULL
     WHERE id = $1 RETURNING *`,
    [owner.id, change.to, change.amount, change.weeklyBudget, JSON.stringify([history])]
  );
  return result;
}

export async function applyDueCurrencyChange(pool, user, now = new Date()) {
  if (!user?.pending_currency_change || user.pending_currency_change.month > period(user, now)) return user;
  const updated = await withLockedUser(pool, user.telegram_user_id, async (client, owner) => {
    const change = owner.pending_currency_change;
    if (!change || change.month > period(owner, now)) return owner;
    await checkReserves(client, owner);
    return applyChange(client, owner, change);
  });
  return updated ? { ...user, ...updated } : null;
}

export function currencyChangeMethods(pool, exchangeRates, currentMonthBudget) {
  return {
    async previewCurrencyChange(telegramUserId, currency, now = new Date(), { immediate = false, pendingId } = {}) {
      if (typeof currency !== "string" || !isSupportedCurrency(currency)) fail("unsupported_currency");
      if (typeof immediate !== "boolean") fail("currency_preview_stale");
      const to = normalizeCurrency(currency);
      const user = await this.getUserByTelegramId(telegramUserId, now);
      if (!user) return null;
      if (user.pending_currency_change && !pendingId) fail("currency_change_pending");
      if (pendingId !== user.pending_currency_change?.id || (pendingId && (!immediate || user.pending_currency_change.to !== to))) {
        fail("currency_preview_stale");
      }
      const from = user.base_currency;
      if (to === from) fail("unsupported_currency");
      const month = switchMonth(user, now, immediate);
      await checkReserves(pool, user, immediate ? month : null);
      // Network work must finish before taking a user lock.
      const rates = await exchangeRates.ratesFor(now);
      const thb = code => code === "THB" ? 1 : Number(rates[code]?.THB);
      const rate = thb(from) / thb(to);
      if (!Number.isFinite(rate) || rate <= 0) fail("exchange_rate_unavailable");
      return withLockedUser(pool, telegramUserId, async (client, owner) => {
        if (owner.pending_currency_change?.id !== pendingId || owner.base_currency !== from
          || month !== switchMonth(owner, now, immediate)) fail("currency_preview_stale");
        await checkReserves(client, owner, immediate ? month : null);
        const budget = await currentMonthBudget(client, owner, now);
        const preview = {
          id: randomUUID(), month, immediate, replacesId: pendingId, timezone: resolveUserTimeZone(owner),
          from, to, rate, source: rates.source, currentBudget: budget.amount,
          regularBudget: Number(owner.monthly_budget_amount), previousWeekly: owner.weekly_budget_amount,
          suggestedBudget: rounded(Number(owner.monthly_budget_amount) * rate),
          weeklyBudget: owner.weekly_budget_amount == null ? null : rounded(Number(owner.weekly_budget_amount) * rate)
        };
        if (preview.weeklyBudget != null && (preview.weeklyBudget <= 0 || preview.weeklyBudget >= 1e12)) {
          fail("invalid_currency_budget");
        }
        preview.plannedTotal = await plannedTotal(client, owner, preview);
        if (immediate) Object.assign(preview, await currentMonthAmounts(client, owner, preview));
        await client.query("UPDATE users SET currency_preview = $2 WHERE id = $1", [owner.id, preview]);
        return preview;
      });
    },

    async confirmCurrencyChange(telegramUserId, input, now = new Date()) {
      const { id, amount } = input;
      if (!Number.isFinite(amount) || amount <= 0 || amount >= 1e12 || rounded(amount) !== amount) {
        fail("invalid_currency_budget");
      }
      return withLockedUser(pool, telegramUserId, async (client, user) => {
        const existing = user.pending_currency_change ?? user.currency_history.at(-1);
        if (existing && existing.id === id && existing.amount === amount) return existing;
        const preview = user.currency_preview;
        if (!preview || preview.id !== id || user.pending_currency_change?.id !== preview.replacesId
          || preview.month !== switchMonth(user, now, preview.immediate) || preview.timezone !== resolveUserTimeZone(user)
          || preview.from !== user.base_currency || preview.regularBudget !== Number(user.monthly_budget_amount)
          || preview.previousWeekly !== user.weekly_budget_amount
          || preview.plannedTotal !== await plannedTotal(client, user, preview)
          || preview.currentBudget !== (await currentMonthBudget(client, user, now)).amount) {
          fail("currency_preview_stale");
        }
        await checkReserves(client, user, preview.immediate ? preview.month : null);
        const change = { ...preview, amount };
        if (change.immediate) {
          const totals = await currentMonthAmounts(client, user, change, true);
          if (totals.currentSpent !== change.currentSpent || totals.currentTopups !== change.currentTopups) {
            fail("currency_preview_stale");
          }
          await client.query("UPDATE monthly_budget_overrides SET budget_amount_base = $3 WHERE user_id = $1 AND month_key = $2",
            [user.id, change.month, amount]);
          await client.query("DELETE FROM daily_budget_snapshots WHERE user_id = $1 AND day_key LIKE $2",
            [user.id, `${change.month}-%`]);
          await applyChange(client, user, change);
          return change;
        }
        await client.query("UPDATE users SET pending_currency_change = $2, currency_preview = NULL WHERE id = $1",
          [user.id, change]);
        return change;
      });
    },

    async cancelCurrencyChange(telegramUserId, id, now = new Date()) {
      return withLockedUser(pool, telegramUserId, async (client, user) => {
        const change = user.pending_currency_change;
        if (!change || change.id !== id || change.month <= period(user, now)) fail("currency_preview_stale");
        await client.query("UPDATE users SET pending_currency_change = NULL, currency_preview = NULL WHERE id = $1", [user.id]);
        return { cancelled: true };
      });
    }
  };
}
