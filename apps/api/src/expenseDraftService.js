import { normalizeVoiceMoneyTranscript } from "./voiceMoneyNormalization.js";
import { isPurchaseQuestion } from "./purchasePreview.js";
import { normalizeCurrency } from "../../../packages/shared/src/currencies.js";

export function expenseInputCurrency(user) {
  return normalizeCurrency(user.travel_currency, user.base_currency ?? "THB");
}

export class ExpenseTextNotRecognizedError extends Error {
  constructor(code = "amount_not_found") {
    super(code);
    this.code = code;
  }
}

export class ShortcutRequestInProgressError extends Error {
  constructor() { super("shortcut_request_in_progress"); this.code = "shortcut_request_in_progress"; }
}

const shortcutInFlight = new Map();
const miniAppQuickCaptureInFlight = new Map();
const telegramExpenseInFlight = new Map();

export async function createExpenseDraftFromText({ user, text, source, expenseParser, repository, parserOptions = {}, onBeforePersist, onAfterPersist }) {
  let items = await parseExpenseItems({ user, text, expenseParser, parserOptions });
  throwIfAborted(parserOptions.signal);
  const beforePersist = await onBeforePersist?.({ user, text, items });
  if (Array.isArray(beforePersist?.items)) items = beforePersist.items;
  throwIfAborted(parserOptions.signal);
  let draft;
  try { draft = await repository.createDraft(user.id, text, items); } catch (error) { error.expenseDraftStage = "persist"; throw error; }
  onAfterPersist?.();
  if (source !== "telegram") await repository.recordAppEvent?.(user.id, "quick_entry_draft_created", { source });
  return { ...draft, items };
}

export async function createShortcutExpenseDraft({ user, tokenId, clientRequestId, text, expenseParser, repository }) {
  const key = `${tokenId}:${clientRequestId}`;
  if (shortcutInFlight.has(key)) {
    const shared = await shortcutInFlight.get(key);
    return shared ? { ...shared, replayed: true } : shared;
  }
  const operation = createShortcutExpenseDraftOnce({ user, tokenId, clientRequestId, text, expenseParser, repository });
  shortcutInFlight.set(key, operation);
  try { return await operation; } finally { shortcutInFlight.delete(key); }
}

export async function createMiniAppQuickCaptureDraft(options) {
  const { user, clientRequestId } = options;
  const key = `${user.id}:${clientRequestId}`;
  if (miniAppQuickCaptureInFlight.has(key)) return miniAppQuickCaptureInFlight.get(key);
  const operation = createMiniAppQuickCaptureDraftOnce(options);
  miniAppQuickCaptureInFlight.set(key, operation);
  try { return await operation; } finally { miniAppQuickCaptureInFlight.delete(key); }
}

export async function createTelegramExpenseDraft({ user, chatId, messageId, text, expenseParser, repository, parserOptions = {}, onBeforePersist, onAfterPersist, claim: existingClaim = null }) {
  if (!Number.isSafeInteger(Number(messageId)) || typeof repository.claimTelegramExpenseCapture !== "function") {
    const draft = await createExpenseDraftFromText({ user, text, source: "telegram", expenseParser, repository, parserOptions, onBeforePersist, onAfterPersist });
    return { draft, replayed: false };
  }
  if (existingClaim?.state === "completed") return { draft: existingClaim.draft, replayed: true };
  if (existingClaim?.state === "processing") {
    const completed = await repository.waitForTelegramExpenseCapture(user.id, chatId, messageId);
    if (!completed || completed.state === "processing") throw new ShortcutRequestInProgressError();
    if (completed.state === "failed") throw new TelegramExpenseCaptureFailedError(completed.errorCode);
    return { draft: completed.draft, replayed: true };
  }
  if (existingClaim?.state === "failed") throw new TelegramExpenseCaptureFailedError(existingClaim.errorCode);
  const key = `${user.id}:${chatId}:${messageId}`;
  if (telegramExpenseInFlight.has(key)) {
    const shared = await telegramExpenseInFlight.get(key);
    return shared ? { ...shared, replayed: true } : shared;
  }
  const operation = createTelegramExpenseDraftOnce({ user, chatId, messageId, text, expenseParser, repository, parserOptions, onBeforePersist, onAfterPersist, existingClaim });
  telegramExpenseInFlight.set(key, operation);
  try { return await operation; } finally { telegramExpenseInFlight.delete(key); }
}

async function createTelegramExpenseDraftOnce({ user, chatId, messageId, text, expenseParser, repository, parserOptions, onBeforePersist, onAfterPersist, existingClaim }) {
  const claim = existingClaim ?? await repository.claimTelegramExpenseCapture(user.id, chatId, messageId);
  if (!claim) return null;
  if (claim.state === "completed") return { draft: claim.draft, replayed: true };
  if (claim.state === "failed") throw new TelegramExpenseCaptureFailedError(claim.errorCode);
  if (claim.state === "processing") {
    const completed = await repository.waitForTelegramExpenseCapture(user.id, chatId, messageId);
    if (!completed || completed.state === "processing") throw new ShortcutRequestInProgressError();
    if (completed.state === "failed") throw new TelegramExpenseCaptureFailedError(completed.errorCode);
    return { draft: completed.draft, replayed: true };
  }
  try {
    let items = await parseExpenseItems({ user, text, expenseParser, parserOptions: {
      ...parserOptions,
      requestKey: parserOptions.requestKey ?? `telegram:${user.id}:${chatId}:${messageId}`
    } });
    throwIfAborted(parserOptions.signal);
    const beforePersist = await onBeforePersist?.({ user, text, items });
    if (Array.isArray(beforePersist?.items)) items = beforePersist.items;
    throwIfAborted(parserOptions.signal);
    const result = await repository.completeTelegramExpenseCapture({
      userId: user.id,
      chatId,
      messageId,
      claimVersion: claim.claimVersion,
      sourceText: text,
      items
    });
    onAfterPersist?.();
    return result ? { draft: result.draft, replayed: false } : null;
  } catch (error) {
    if (error?.code !== "telegram_capture_order_deferred") {
      await repository.releaseTelegramExpenseCapture(user.id, chatId, messageId, claim.claimVersion);
    }
    throw error;
  }
}

export class TelegramExpenseCaptureFailedError extends Error {
  constructor(code = "telegram_expense_capture_failed") {
    super(code);
    this.code = code;
  }
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("Telegram job aborted");
}

async function createMiniAppQuickCaptureDraftOnce({ user, clientRequestId, text, repeatExpenseId, expenseParser, repository }) {
  const claim = await repository.claimMiniAppQuickCaptureRequest(user.id, clientRequestId);
  if (!claim) return null;
  if (claim.state === "completed") return { draft: claim.draft, replayed: true };
  if (claim.state === "processing") {
    const completed = await repository.waitForMiniAppQuickCaptureRequest(user.id, clientRequestId);
    if (!completed) throw new ShortcutRequestInProgressError();
    return { draft: completed.draft, replayed: true };
  }
  let result;
  try {
    let items;
    if (repeatExpenseId != null) {
      const expense = /^[1-9]\d{0,17}$/.test(String(repeatExpenseId))
        ? await repository.getExpenseForTelegramUser(String(repeatExpenseId), user.telegram_user_id) : null;
      if (!expense || expense.budget_impact === "planned") throw new ExpenseTextNotRecognizedError("expense_unavailable");
      text = expense.description;
      items = [{
        amount: Number(expense.amount_original), currency: expense.currency_original, description: expense.description,
        category_slug: expense.category_slug, category_source: "user", tags: expense.tags ?? [],
        spent_at: new Date().toISOString(), budget_impact: expense.budget_impact ?? "regular", needs_review: true
      }];
    } else {
      items = await parseExpenseItems({ user, text, expenseParser, parserOptions: {
        requestKey: `miniapp:${user.id}:${clientRequestId}`
      } });
    }
    result = await repository.completeMiniAppQuickCaptureRequest({ userId: user.id, clientRequestId, claimVersion: claim.claimVersion, sourceText: text, items });
  } catch (error) {
    await repository.releaseMiniAppQuickCaptureRequest(user.id, clientRequestId, claim.claimVersion);
    throw error;
  }
  if (!result) return null;
  await repository.recordAppEvent?.(user.id, "quick_entry_draft_created", { source: "miniapp" });
  return { draft: result.draft, replayed: false };
}

async function createShortcutExpenseDraftOnce({ user, tokenId, clientRequestId, text, expenseParser, repository }) {
  const claim = await repository.claimShortcutRequest(tokenId, user.id, clientRequestId);
  if (!claim) return null;
  if (claim.state === "completed") return { draft: claim.draft, replayed: true };
  if (claim.state === "processing") {
    const completed = await repository.waitForShortcutRequest(tokenId, user.id, clientRequestId);
    if (!completed) throw new ShortcutRequestInProgressError();
    return { draft: completed.draft, replayed: true };
  }
  let result;
  try {
    const items = await parseExpenseItems({ user, text: normalizeVoiceMoneyTranscript(text), expenseParser, parserOptions: {
      requestKey: `shortcut:${tokenId}:${clientRequestId}`
    } });
    result = await repository.completeShortcutRequest({ tokenId, userId: user.id, clientRequestId, claimVersion: claim.claimVersion, sourceText: text, items });
  } catch (error) {
    await repository.releaseShortcutRequest(tokenId, user.id, clientRequestId, claim.claimVersion);
    throw error;
  }
  if (!result) return null;
  await repository.recordAppEvent?.(user.id, "quick_entry_draft_created", { source: "ios_shortcut" });
  return { draft: result.draft, replayed: false };
}

async function parseExpenseItems({ user, text, expenseParser, parserOptions = {} }) {
  if (isPurchaseQuestion(text)) throw new ExpenseTextNotRecognizedError("purchase_preview_only");
  const parsed = await expenseParser.parse(text, {
    userId: user.id,
    defaultCurrency: expenseInputCurrency(user),
    travelMode: Boolean(user.travel_currency),
    timeZone: user.timezone,
    ...parserOptions,
    usageUserId: user.id
  });
  const items = parsed?.expenses ?? [];
  if (items.length === 0) throw new ExpenseTextNotRecognizedError();
  return items;
}
