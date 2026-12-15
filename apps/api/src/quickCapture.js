import { createMiniAppQuickCaptureDraft } from "./expenseDraftService.js";
import { classifySmartSaveDraft } from "./smartSave.js";

export function isQuickCaptureAutoSaveEligible(items, options = {}) {
  return classifySmartSaveDraft({ items }, options).eligible;
}

export async function processMiniAppQuickCapture(options) {
  const { user, repository, repeatExpenseId } = options;
  const result = await createMiniAppQuickCaptureDraft(options);
  if (!result || repeatExpenseId != null) return result;
  const closedMonthKeys = typeof repository.listClosedReserveMonthsForTelegramUser === "function"
    ? await repository.listClosedReserveMonthsForTelegramUser(user.telegram_user_id)
    : [];
  if (!classifySmartSaveDraft(result.draft, {
    timeZone: user.timezone,
    closedMonthKeys
  }).eligible) return result;
  const saved = await repository.saveDraftAsExpense(result.draft.id, user.telegram_user_id);
  return { saved, replayed: result.replayed };
}
