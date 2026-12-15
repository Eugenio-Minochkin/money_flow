import { createHash } from "node:crypto";
import { localDateKey, normalizeTimeZone } from "../../../packages/shared/src/time.js";
import { plannedOccurrenceDateKeysForPeriod } from "./plannedOccurrenceDates.js";

function paymentName(value) {
  const text = String(value ?? "").toLowerCase().trim().replace(/\s+/gu, " ");
  if (/^(?:за|о)платил[аи]? (?:за )?квартиру$/u.test(text)) return "аренда квартиры";
  return text.replace(/^(?:(?:за|о)платил[аи]? (?:за )?|paid (?:for )?)/u, "");
}

export function parsePlanLink(data) {
  const match = /^pl:([1-9]\d{0,18}):([1-9]\d{0,18}):[\w-]{16}$/u.exec(data);
  if (!match || [match[1], match[2]].some(id => BigInt(id) > 9223372036854775807n)) return null;
  return { expenseId: match[1], planId: match[2] };
}

// A suggestion is advisory. Its fingerprint binds the callback to the exact state
// the user saw, including the original expense revision (invalidated by Undo).
export function findPlanLink(expense, plans, user, now) {
  if (expense?.budget_impact !== "regular" || !expense.draft_id || !expense.updated_at
      || !user?.id || String(expense.user_id) !== String(user.id)
      || expense.base_currency !== user.base_currency || !(Number(expense.amount_original) > 0)) return null;
  const spentAt = new Date(expense.spent_at);
  if (!Number.isFinite(+spentAt) || spentAt > now) return null;
  const zone = normalizeTimeZone(user.timezone).timeZone;
  const occurrenceDate = localDateKey(spentAt, zone);
  const period = occurrenceDate.slice(0, 7);
  const name = paymentName(expense.description);
  if (!name || name === "расход" || name === "expense" || period !== localDateKey(now, zone).slice(0, 7)) return null;
  const matches = (plans ?? []).filter(plan =>
    plan.active && String(plan.user_id) === String(user.id)
    && plan.currency === expense.currency_original && Number(plan.amount) === Number(expense.amount_original)
    && paymentName(plan.description) === name
    && plannedOccurrenceDateKeysForPeriod(plan, period).includes(occurrenceDate));
  if (matches.length !== 1) return null;
  const plan = matches[0];
  const repeatsWithinMonth = plan.recurrence === "weekly" || plan.recurrence === "twice_monthly";
  if (plan.paid_occurrence_dates?.some(date => repeatsWithinMonth ? date === occurrenceDate : date.slice(0, 7) === period)) return null;
  const fingerprint = createHash("sha256").update(JSON.stringify([
    user.id, zone, expense.id, expense.updated_at, expense.description, expense.amount_original,
    expense.currency_original, expense.spent_at, plan.id, plan.description, plan.recurrence, occurrenceDate
  ])).digest("base64url").slice(0, 16);
  const callbackData = `pl:${expense.id}:${plan.id}:${fingerprint}`;
  if (!parsePlanLink(callbackData)) return null;
  return { callbackData, description: plan.description, occurrenceDate };
}
