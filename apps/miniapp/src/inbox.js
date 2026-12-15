import { formatMoney } from "./formatters.js";

export function inboxDraftAmounts(draft, language = "en", format = formatMoney) {
  const totals = new Map();
  const unresolved = [];
  for (const item of draft.items ?? []) {
    const amount = Number(item.amount);
    const currency = String(item.currency ?? item.currency_original ?? "").trim().toUpperCase();
    if (!Number.isFinite(amount) || amount <= 0) {
      unresolved.push(language === "ru" ? "Уточни сумму" : "Check amount");
    } else if (!currency || (item.currency == null && item.review_reason === "currency_ambiguous")) {
      unresolved.push(`${amount} · ${language === "ru" ? "уточни валюту" : "choose currency"}`);
    } else {
      totals.set(currency, (totals.get(currency) ?? 0) + amount);
    }
  }
  const values = [...totals].map(([currency, amount]) => format(amount, currency));
  return [...values, ...unresolved].join(" + ");
}

export function inboxDraftDescription(draft) {
  return (draft.items ?? [])
    .map((item) => item.description)
    .filter(Boolean)
    .join(", ") || draft.source_text || "Черновик";
}

export function updateFirstInboxItemCategory(draft, categorySlug) {
  const items = draft.items ?? [];
  return items.map((item, index) => index === 0
    ? { ...item, category_slug: categorySlug, needs_review: false, confidence: 0.9 }
    : { ...item });
}

export function shouldShowInboxOnDashboard(drafts) {
  return Array.isArray(drafts) && drafts.length > 0;
}

export function inboxSummaryPreview(drafts, language = "en", format = formatMoney) {
  const firstItem = drafts?.[0]?.items?.[0];
  if (!firstItem) return "";
  const description = firstItem.description || drafts[0].source_text || (language === "ru" ? "Черновик" : "Draft");
  const preview = `${description} · ${inboxDraftAmounts({ items: [firstItem] }, language, format)}`;
  const remaining = drafts.length - 1;
  if (remaining <= 0) return preview;
  return `${preview} · ${language === "ru" ? `+ ещё ${remaining}` : `+ ${remaining} more`}`;
}

export function inboxCountLabel(count, language = "en") {
  const total = Math.max(0, Number(count) || 0);
  if (language === "ru") {
    const lastTwo = total % 100;
    const lastOne = total % 10;
    const word = lastOne === 1 && lastTwo !== 11
      ? "трату"
      : lastOne >= 2 && lastOne <= 4 && (lastTwo < 12 || lastTwo > 14)
        ? "траты"
        : "трат";
    return `Нужно проверить ${total} ${word}`;
  }
  return `Review ${total} ${total === 1 ? "expense" : "expenses"}`;
}

function recoveryItemCount(preview) {
  return preview.itemCount ?? (preview.drafts ?? []).reduce((sum, draft) => sum + (draft.items?.length ?? 0), 0);
}

export function reviewItemCount(preview) {
  // A Smart Save eligible draft always has exactly one item.
  return Math.max(0, recoveryItemCount(preview) - (preview.safeCount ?? 0));
}

export function smartSaveRecoverySummary(preview, language = "en") {
  const safe = Math.max(0, Number(preview?.safeCount) || 0);
  if (!safe) {
    const ambiguous = preview.drafts?.flatMap(draft => draft.items ?? [])
      .find(item => !item.currency && item.review_reason === "currency_ambiguous");
    if (ambiguous) return [language === "ru" ? "Выбери валюту" : "Choose currency", ambiguous.description].filter(Boolean).join(" · ");
  }
  const review = reviewItemCount(preview);
  const parts = [];
  if (safe) parts.push(language === "ru" ? `${safe} можно сохранить сразу` : `${safe} can be saved now`);
  if (review) parts.push(language === "ru" ? `${review} на проверку` : `${review} to review`);
  return parts.join(" · ");
}

export function smartSaveRecoveryPrimaryAction(count, language = "en") {
  const total = Math.max(0, Number(count) || 0);
  return language === "ru" ? `Сохранить ${total}` : `Save ${total}`;
}

export function smartSaveRecoveryReviewAction(count, language = "en") {
  const total = Math.max(0, Number(count) || 0);
  return language === "ru" ? `Разобрать ${total}` : `Review ${total}`;
}

export function reviewAcceptanceTitle(preview, language = "en") {
  const total = recoveryItemCount(preview);
  const count = preview.draftCount ?? preview.drafts?.length ?? preview.totalUnresolved;
  if (language === "ru") {
    const noun = russianSingular(count) ? "черновике" : "черновиках";
    return `${total} ${russianExpenseWord(total)} в ${count} ${noun}`;
  }
  return `${total} ${total === 1 ? "expense" : "expenses"} in ${count} ${count === 1 ? "draft" : "drafts"}`;
}

export function reviewAcceptanceSummary(preview, language = "en") {
  const accepted = Math.max(0, Number(preview?.acceptItemCount) || 0);
  const required = Math.max(0, Number(preview?.requiresInputItemCount) || 0);
  if (language === "ru") {
    if (!required) return `${accepted} можно сохранить как есть`;
    const correction = `${required} ${russianSingular(required) ? "требует" : "требуют"} исправления`;
    return accepted ? `${accepted} можно сохранить как есть · ${correction}` : correction;
  }
  if (!required) return `${accepted} can be saved as is`;
  const correction = `${required} ${required === 1 ? "needs" : "need"} changes`;
  return accepted ? `${accepted} can be saved as is · ${correction}` : correction;
}

export function reviewAcceptancePrimaryAction(count, language = "en") {
  const total = Math.max(0, Number(count) || 0);
  return language === "ru" ? `Сохранить ${total} как есть` : `Save ${total} as is`;
}

export function reviewAcceptanceReviewAction(preview, language = "en") {
  const required = Math.max(0, Number(preview?.requiresInputItemCount) || 0);
  const total = required || Math.max(0, Number(preview?.itemCount) || 0);
  return language === "ru" ? `Разобрать ${total}` : `Review ${total}`;
}

export function reviewAcceptanceConfirmMessage(count, language = "en") {
  const total = Math.max(0, Number(count) || 0);
  if (language === "ru") {
    return `Сохранить эти расходы как есть?\n\nСуммы, даты и текущие категории будут приняты.\nКатегории, в которых бот сомневался, можно будет исправить позже в Истории.\n\nСохранить ${total}`;
  }
  return `Save these expenses as is?\n\nAmounts, dates, and current categories will be accepted.\nCategories the bot was unsure about can be changed later in History.\n\nSave ${total}`;
}

export function reviewAcceptanceErrorMessage(error, language = "en") {
  const code = error?.body?.error ?? error?.code ?? error?.message ?? "";
  const network = /failed to fetch|networkerror|network request failed/i.test(String(code));
  const messages = language === "ru" ? {
    category_required: "Нужно выбрать категорию",
    expense_source_month_closed: "Этот месяц уже закрыт",
    expense_invalid_amount: "Проверьте сумму расхода",
    expense_invalid_currency: "Выберите поддерживаемую валюту",
    expense_invalid_date: "Проверьте дату расхода",
    expense_future_date: "Дата расхода не может быть в будущем",
    expense_operation_not_supported: "Эту операцию нельзя сохранить как обычный расход"
  } : {
    category_required: "Choose a category",
    expense_source_month_closed: "This month is already closed",
    expense_invalid_amount: "Check the expense amount",
    expense_invalid_currency: "Choose a supported currency",
    expense_invalid_date: "Check the expense date",
    expense_future_date: "The expense date cannot be in the future",
    expense_operation_not_supported: "This operation cannot be saved as a regular expense"
  };
  if (messages[code]) return messages[code];
  if (network) return language === "ru" ? "Не удалось сохранить. Попробуйте ещё раз" : "Could not save. Please try again";
  return language === "ru" ? "Не удалось сохранить. Попробуйте ещё раз" : "Could not save. Please try again";
}

function russianSingular(total) {
  return total % 10 === 1 && total % 100 !== 11;
}

function russianExpenseWord(total) {
  const lastTwo = total % 100;
  const lastOne = total % 10;
  if (russianSingular(total)) return "трата";
  if (lastOne >= 2 && lastOne <= 4 && (lastTwo < 12 || lastTwo > 14)) return "траты";
  return "трат";
}
