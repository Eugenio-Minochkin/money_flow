import { createExpenseParser, evaluateLocalFastPath } from "./expenseParser.js";
import { isPurchaseQuestion, purchaseAnswer } from "./purchasePreview.js";
import { parseExpenseText } from "../../../packages/shared/src/parser.js";
import { parseBudgetTopupText } from "../../../packages/shared/src/budgetTopupParser.js";
import { parsePlannedExpenseText } from "../../../packages/shared/src/plannedParser.js";
import { normalizeCurrency, recognizeCurrencyText, SUPPORTED_CURRENCY_CODES } from "../../../packages/shared/src/currencies.js";
import { isAdminTelegramId, parseBotCommand } from "./adminAccess.js";
import {
  localDateKey as timezoneLocalDateKey,
  localHour as timezoneLocalHour,
  localMonthDay as timezoneLocalMonthDay,
  localWeekday as timezoneLocalWeekday,
  normalizeTimeZone
} from "../../../packages/shared/src/time.js";
import { localDateTimeToUtc } from "../../../packages/shared/src/time.js";
import { formatAdminMessageParts } from "./adminStatsService.js";
import { formatProductStatsSections } from "./productStatsService.js";
import { formatTechnicalStatsSections } from "./technicalStatsService.js";
import { createExpenseExportService } from "./expenseExportService.js";
import { createTelegramExpenseDraft, expenseInputCurrency, ExpenseTextNotRecognizedError } from "./expenseDraftService.js";
import { createTelegramJobQueue } from "./telegramJobQueue.js";
import { createTelegramJobDeliveryState, markTelegramJobFinancialResultCommitted, markTelegramJobTerminalResponse, retainTelegramJobCommittedResult, shouldNotifyTelegramJobFailure } from "./telegramJobOutcome.js";
import { deadlineSignal } from "./deadlineSignal.js";
import { normalizeVoiceMoneyTranscript } from "./voiceMoneyNormalization.js";
import { syncTelegramUserCommandMenu } from "./telegramCommands.js";
import { renderDraftPreview } from "./draftPreview.js";
import { formatPlannedPaymentReminder } from "./plannedPaymentReminderService.js";
import { formatBudgetTopupDraft, formatBudgetTopupSuccess, formatBudgetTopupUndoSuccess, formatPlannedDraft, formatReserveClosedEvent, formatSavedSummary, formatTotals, formatWeeklyReport } from "./telegramFormat.js";
import { parsePlanLink } from "./planLink.js";
import { buildSavedExpenseReceipt } from "./telegramSavedExpenseReceipt.js";
import { buildSavedExpenseWidget, savedExpenseWidgetData } from "./telegramSavedExpenseWidget.js";
import {
  appKeyboard,
  budgetTopupDraftKeyboard,
  budgetTopupMiniAppKeyboard,
  budgetTopupSuccessKeyboard,
  categorySlugFromCode,
  draftKeyboard,
  expenseEvidenceCandidateKeyboard,
  expenseEvidenceImportKeyboard,
  expenseEvidenceSessionCollectingKeyboard,
  expenseEvidenceSessionPreviewKeyboard,
  inboxDraftKeyboard,
  parseBudgetTopupCallback,
  parseDraftCallback,
  plannedDraftKeyboard,
  plannedPaymentDisableConfirmationKeyboard,
  plannedPaymentReminderKeyboard,
  plannedPaymentSuccessKeyboard,
  savedExpenseKeyboard
} from "./telegramKeyboards.js";
import { DraftCanceledError, CategoryRequiredError } from "./repository.js";
import { classifySmartSaveDraft } from "./smartSave.js";
import { normalizeAcquisitionSource } from "./productAnalytics.js";
import { parseEditorText } from "./telegramExpenseInput.js";
import {
  applyDraftEditorChange,
  applySavedExpenseEditorChange,
  editorTargetKey,
  editorMessageForCode,
  expenseCategoryKeyboard,
  expenseDateKeyboard,
  expenseDeleteKeyboard,
  expenseEditorKeyboard,
  expenseInputPrompt,
  expenseTreatmentKeyboard,
  formatExpenseEditor,
  parseExpenseEditorCallback,
  prepareSavedExpenseEditorChange
} from "./telegramExpenseEditor.js";

// budget_setup is the primary onboarding path; base_currency/monthly_budget/month_opening_spend are legacy fallback states.
const ONBOARDING_STEPS = ["language", "budget_setup", "base_currency", "monthly_budget", "current_month_budget", "month_opening_spend"];
const FEEDBACK_PENDING_TTL_MS = 30 * 60_000;
const MIN_FEEDBACK_MESSAGE_LENGTH = 3;
const EXPENSE_PROCESSING_CUSTOM_EMOJI_ID = "6003518287214808258";
const pendingFeedbackByTelegramUser = new Map();
const preAcknowledgedTelegramCallbacks = new Set();
const ACCOUNT_DELETION_SOURCE_TELEGRAM = "telegram";
const TERMINAL_DELIVERY_FALLBACK_TIMEOUT_MS = 3_000;

class TelegramTerminalDeliveryError extends Error {
  constructor() {
    super("Telegram terminal delivery failed");
    this.name = "TelegramTerminalDeliveryError";
    this.code = "telegram_terminal_delivery_failed";
  }
}

class TelegramSmartSaveReviewRequiredError extends Error {}
class TelegramCaptureOrderDeferredError extends Error {
  constructor() {
    super("Telegram capture is waiting for an earlier delivery");
    this.code = "telegram_capture_order_deferred";
  }
}

export function createTelegramBot({
  repository,
  token,
  miniAppUrl,
  expenseParser = createExpenseParser(),
  voiceTranscriber,
  expenseEvidenceImportService,
  expenseEvidenceSessionService,
  telegramClient,
  perfLogger = console.info,
  adminTelegramIds = new Set(),
  adminStatsService,
  releaseNotesService,
  adminAlertService,
  expenseExportService,
  now = () => new Date(),
  telegramJobQueueOptions = {},
  telegramJobQueue = createTelegramJobQueue(telegramJobQueueOptions),
  awaitQueuedJobs = true
}) {
  const activeEvidenceSessions = new Map();
  const activeCaptureKeys = new Set();
  const sharedExpenseExportService = expenseExportService ?? createExpenseExportService({
    repository,
    now,
    sendDocument: (document) => sendTelegramDocument({ token, telegramClient, ...document })
  });

  return {
    async resumePendingCaptures() {
      const captures = await repository.listRunnableTelegramExpenseCaptures?.();
      for (const capture of captures ?? []) {
        const payload = typeof capture.payload === "string" ? JSON.parse(capture.payload) : capture.payload;
        if (!payload || (!payload.text && !payload.voice)) continue;
        await this.handleUpdate({ message: {
          message_id: Number(capture.message_id),
          chat: { id: Number(capture.chat_id) },
          from: { id: Number(capture.telegram_user_id), first_name: capture.first_name ?? "" },
          ...(payload.text ? { text: payload.text } : {}),
          ...(payload.voice ? { voice: { file_id: payload.voice.fileId, mime_type: payload.voice.mimeType ?? undefined, duration: payload.voice.duration ?? undefined } } : {})
        } });
      }
    },
    async handleUpdate(update) {
      const trace = createPerfTrace({ update, logger: perfLogger });
      let success = false;
      if (update.my_chat_member) {
        await handleMyChatMember({ update, repository, now });
        trace.finish(true);
        return { ok: true };
      }
      if (update.widget_query) {
        const query = update.widget_query;
        if (query.from?.id == null || query.id == null) return { ok: true };
        const queued = telegramJobQueue.enqueue({
          userId: query.from.id,
          independent: false,
          run: () => handleSavedExpenseWidgetQuery({ query, repository, token, telegramClient, now })
        });
        try {
          const result = queued.accepted ? await queued.promise
            : await callSavedExpenseWidgetApi(token, telegramClient, "answerWidgetQuery", { widgetQueryId: query.id, data: "failed" });
          trace.finish(true);
          return result;
        } catch (error) {
          trace.finish(false, error);
          throw error;
        }
      }
      if (update.message) {
        const admissionTicket = update.message.from
          ? telegramJobQueue.createAdmissionTicket?.(update.message.from.id)
          : null;
        try {
          const result = await handleMessage({ update, repository, token, miniAppUrl, expenseParser, voiceTranscriber, expenseEvidenceImportService, expenseEvidenceSessionService, activeEvidenceSessions, activeCaptureKeys, telegramClient, adminTelegramIds, adminStatsService, releaseNotesService, adminAlertService, expenseExportService: sharedExpenseExportService, now, trace, telegramJobQueue, awaitQueuedJobs, admissionTicket });
          success = !result?.queued;
          return result;
        } catch (error) {
          await safeNotifyAdminError(adminAlertService, error, telegramAlertContext(update, "handle_update"));
          trace.finish(false, error);
          throw error;
        } finally {
          telegramJobQueue.releaseAdmissionTicket?.(admissionTicket);
          if (success) trace.finish(true);
        }
      }
      if (update.callback_query) {
        let preAcknowledgedId = null;
        try {
          const callback = update.callback_query;
          const queuedCallback = telegramJobQueue.enqueue({
            userId: callback.from.id,
            independent: false,
            run: () => handleCallback({ update, repository, token, miniAppUrl, expenseEvidenceImportService, expenseEvidenceSessionService, activeEvidenceSessions, telegramClient, adminAlertService, expenseExportService: sharedExpenseExportService, trace, now })
          });
          if (!queuedCallback.accepted) throw new Error("telegram_callback_queue_full");
          if (queuedCallback.status !== "accepted") {
            preAcknowledgedId = String(callback.id);
            preAcknowledgedTelegramCallbacks.add(preAcknowledgedId);
            void answerCallback(token, callback.id, undefined, telegramClient, { force: true }).catch(() => {});
          }
          const result = await queuedCallback.promise;
          success = true;
          return result;
        } catch (error) {
          await safeNotifyAdminError(adminAlertService, error, telegramAlertContext(update, "handle_callback"));
          trace.finish(false, error);
          throw error;
        } finally {
          if (preAcknowledgedId) preAcknowledgedTelegramCallbacks.delete(preAcknowledgedId);
          if (success) trace.finish(true);
        }
      }
      trace.finish(true);
      return { ok: true };
    }
  };
}

export async function deliverShortcutCaptureToTelegram({ result, user, repository, token, miniAppUrl, telegramClient, sendMessage: sendMessageOverride }) {
  if (result.replayed) return null;
  const language = user.interface_language ?? "en";
  const chatId = user.telegram_user_id;
  const draft = result.draft;
  const send = sendMessageOverride ?? ((message) => sendTelegramMessage({ token, telegramClient, ...message }));
  let text;
  let replyMarkup;

  if (result.state === "saved") {
    const expense = result.expense;
    text = formatSavedSummary(Number(expense.amount_base ?? 0), result.dashboardSnapshot, { language, expenses: [expense] });
    replyMarkup = savedExpenseKeyboard(expense.id, miniAppUrl, user.telegram_user_id, language);
  } else {
    text = await renderDraftPreview({ repository, user, items: draft.items, language });
    replyMarkup = draftKeyboard(draft.id, draft.items, miniAppUrl, user.telegram_user_id, language);
  }

  const delivered = await send({
    chatId, text, replyMarkup,
    ...(result.state === "saved" && !sendMessageOverride
      ? savedExpenseReceiptOptions([result.expense], result.dashboardSnapshot, language)
      : {})
  });
  const messageId = extractMessageId(delivered);
  if (messageId && draft?.id) {
    await repository.setDraftMessageRef(draft.id, user.telegram_user_id, chatId, messageId)
      .catch((error) => console.error("[telegram] failed to store Shortcut message reference", error.message));
  }
  return delivered;
}

export async function deliverShortcutCaptureToTelegramBestEffort({ onError = () => {}, ...input }) {
  try {
    return await deliverShortcutCaptureToTelegram(input);
  } catch (error) {
    onError(error);
    return null;
  }
}

async function handleMessage({ update, repository, token, miniAppUrl, expenseParser, voiceTranscriber, expenseEvidenceImportService, expenseEvidenceSessionService, activeEvidenceSessions, activeCaptureKeys, telegramClient, adminTelegramIds, adminStatsService, releaseNotesService, adminAlertService, expenseExportService, now, trace, telegramJobQueue, awaitQueuedJobs, admissionTicket = null, barrierRouted = false, barrierJob = null }) {
  const admissionStartedAt = performance.now();
  const message = update.message;
  const from = message.from;
  if (!from) return { ok: true };

  const rawText = message.text?.trim() || null;
  const parsedCommand = parseBotCommand(rawText);
  const commandText = parsedCommand.command;
  const acquisitionSource = commandText === "/start"
    ? normalizeAcquisitionSource(parsedCommand.payload)
    : "direct";

  trace.start("user_context");
  const user = barrierRouted && typeof repository.getUserByTelegramId === "function"
    ? await repository.getUserByTelegramId(from.id)
    : await repository.upsertTelegramUser({
      id: from.id,
      firstName: from.first_name,
      username: from.username,
      acquisitionSource,
      acquisitionSeenAt: now()
    });
  trace.end("user_context");
  if (!user) {
    return sendTelegramResponse(trace, () => sendMessage(token, message.chat.id, "This account is no longer available.", null, telegramClient));
  }
  if (!barrierRouted) await repository.clearTelegramUserBotBlocked?.(from.id, {
    source: "incoming_message",
    now: now()
  });
  const language = user.interface_language ?? "en";
  const chatId = message.chat.id;

  if (isNonPrivateTelegramChat(message.chat)) {
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, "privateChatRequired"), null, telegramClient));
  }

  const hasVoice = Boolean(message.voice || message.audio);
  const hasPhoto = Boolean(message.photo?.length);
  const hasImageDocument = ["image/jpeg", "image/jpg", "image/png"].includes(String(message.document?.mime_type ?? "").toLowerCase());
  const restartsAccountDeletion = commandText === "/delete_me" && !hasVoice && !hasPhoto;
  const currentNow = now();
  const pendingDeletion = !restartsAccountDeletion
    ? await repository.getPendingAccountDeletion?.(from.id, { source: ACCOUNT_DELETION_SOURCE_TELEGRAM, now: currentNow })
    : null;
  const editorSession = await repository.getRoutableTelegramInputSession?.(from.id);
  const needsBarrier = Boolean(commandText?.startsWith("/") || isPurchaseQuestion(rawText) || isFeedbackPending(from.id, currentNow) || pendingDeletion || editorSession);
  if (needsBarrier && !barrierRouted) {
    trace.setAdmissionMs?.(Math.max(0, Math.round(performance.now() - admissionStartedAt)));
    const queuedBarrier = telegramJobQueue.enqueue({
      userId: from.id,
      admissionTicket,
      independent: false,
      run: async ({ signal, acquireMutation }) => handleMessage({ update, repository, token, miniAppUrl, expenseParser, voiceTranscriber, expenseEvidenceImportService, expenseEvidenceSessionService, activeEvidenceSessions, activeCaptureKeys, telegramClient, adminTelegramIds, adminStatsService, releaseNotesService, adminAlertService, expenseExportService, now, trace, telegramJobQueue, awaitQueuedJobs, admissionTicket, barrierRouted: true, barrierJob: { signal, acquireMutation } })
    });
    if (!queuedBarrier.accepted) return sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, queuedBarrier.status === "globalQueueFull" ? "globalQueueFull" : "userQueueFull"), null, telegramClient));
    return await queuedBarrier.promise;
  }

  if (commandText === "/start") {
    await syncUserCommandMenuSafely({
      token,
      telegramClient,
      chatId,
      language,
      onboardingStep: user.onboarding_step
    });
  }

  const editorRoute = await routeTelegramExpenseInput({
    message, rawText, hasVoice, hasPhoto,
    commandText, user, repository, telegramUserId: from.id, language, now: now(), token, telegramClient, miniAppUrl
  });
  if (editorRoute) return sendTelegramResponse(trace, () => editorRoute);

  const feedbackCommand = parseFeedbackCommand(rawText);

  if (!restartsAccountDeletion) {
    if (pendingDeletion?.stage === "awaiting_text") {
      if (rawText === "DELETE" && !hasVoice && !hasPhoto) {
        try {
          await repository.confirmAccountDeletion({
            telegramUserId: from.id,
            source: ACCOUNT_DELETION_SOURCE_TELEGRAM,
            confirmationText: rawText,
            now: currentNow
          });
        } catch (error) {
          if (isAccountDeletionPendingGone(error)) {
            return sendTelegramResponse(trace, () => sendMessage(token, chatId, accountDeletionText(language, "expired"), null, telegramClient));
          }
          throw error;
        }
        return sendTelegramResponse(trace, async () => {
          try {
            return await sendMessage(token, chatId, accountDeletionText(language, "deleted"), null, telegramClient);
          } catch {
            console.error("[telegram] failed to send account deletion completion message");
            return { ok: true };
          }
        });
      }
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, accountDeletionText(language, "retry"), null, telegramClient));
    }
  }

  if (!rawText && !hasVoice && !hasPhoto && !hasImageDocument) {
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, "unsupported"), null, telegramClient));
  }
  if (hasVoice && !rawText && !voiceTranscriber?.isConfigured()) {
    return sendTelegramResponse(trace, () => sendMessage(
      token,
      chatId,
      botText(language, voiceTranscriber?.isEnabled?.() === false ? "paid_provider_disabled" : "unsupported"),
      null,
      telegramClient
    ));
  }

  if (rawText && !hasVoice) {
    if (isAdminReleaseCommand(commandText)) {
      return handleAdminReleaseCommand({
        text: commandText,
        from,
        chatId,
        token,
        telegramClient,
        adminTelegramIds,
        releaseNotesService,
        now,
        trace
      });
    }

    if (commandText === "/admin_stats" || commandText === "/admin_stats_tech") {
      if (!isAdminTelegramId(from.id, adminTelegramIds)) {
        console.warn("[admin] access denied", {
          command: commandText,
          fromId: from.id,
          username: from.username ?? null,
          chatId,
          adminIdsCount: adminTelegramIds.size,
          adminEnvConfigured: adminTelegramIds.size > 0
        });
        return sendTelegramResponse(trace, () => sendMessage(token, chatId, "Access denied", null, telegramClient));
      }
      const technical = commandText === "/admin_stats_tech";
      const method = technical ? "getTechnicalStats" : "getAdminStats";
      const unavailable = technical ? "Technical stats unavailable" : "Product stats unavailable";
      if (typeof adminStatsService?.[method] !== "function") return sendTelegramResponse(trace, () => sendMessage(token, chatId, unavailable, null, telegramClient));
      try {
        const stats = await adminStatsService[method]();
        const sections = technical ? formatTechnicalStatsSections(stats) : formatProductStatsSections(stats);
        const parts = formatAdminMessageParts(sections);
        let response;
        for (const part of parts) {
          response = await sendMessage(token, chatId, part.html, null, telegramClient, part.plainText);
        }
        return response;
      } catch (error) {
        console.error("[telegram] admin stats failed", error);
        return sendTelegramResponse(trace, () => sendMessage(token, chatId, unavailable, null, telegramClient));
      }
    }

    if (commandText === "/start") {
      await safeRecordAppEvent(repository, user.id, "bot_started", { source: acquisitionSource });
      if (isOnboardingActive(user)) {
        const response = await sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingPrompt(user), onboardingReplyMarkup(user), telegramClient));
        await safeRecordAppEventOnce(repository, user.id, "onboarding_started", { source: "telegram" });
        return response;
      }
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, "start"), appKeyboard(miniAppUrl, from.id, language), telegramClient));
    }

    if (commandText === "/help") {
      const help = helpText(language, expenseEvidenceImportService, expenseEvidenceSessionService);
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, help, appKeyboard(miniAppUrl, from.id, language), telegramClient));
    }

    if (feedbackCommand) {
      if (feedbackCommand.feedbackText) {
        const result = await saveFeedbackMessage({
          feedbackText: feedbackCommand.feedbackText,
          repository,
          user,
          telegramUserId: from.id,
          chatId,
          token,
          telegramClient,
          adminTelegramIds,
          trace,
          language
        });
        if (!result.saved) setPendingFeedback(from.id, now());
        return result.response;
      }
      setPendingFeedback(from.id, now());
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, feedbackPromptText(language), null, telegramClient));
    }

    if (commandText === "/delete_me") {
      await repository.requestAccountDeletion(from.id, { source: ACCOUNT_DELETION_SOURCE_TELEGRAM });
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, accountDeletionText(language, "warning"), accountDeletionButtons(language, "requested"), telegramClient));
    }

    if (commandText === "/export") {
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, "exportChoosePeriod"), exportPeriodKeyboard(language), telegramClient));
    }

    if (!isOnboardingActive(user) && !isFeedbackPending(from.id, currentNow) && isPurchaseQuestion(rawText)) {
      const { snapshot } = await repository.dashboard(from.id);
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, purchaseAnswer(rawText, snapshot, language),
        appKeyboard(miniAppUrl, from.id, language), telegramClient));
    }
    if (commandText === "/last") {
      const expense = await repository.getLatestEditableExpenseForTelegramUser?.(from.id);
      if (!expense) return sendTelegramResponse(trace, () => sendMessage(token, chatId, language === "ru" ? "Сохранённых расходов пока нет." : "No saved expenses yet.", null, telegramClient));
      const dashboard = await repository.dashboard(from.id);
      return sendTelegramResponse(trace, () => sendMessage(
        token, chatId, formatSavedSummary(Number(expense.amount_base), dashboard.snapshot, { language, expenses: [expense] }),
        savedExpenseKeyboard(expense.id, miniAppUrl, from.id, language), telegramClient, null,
        savedExpenseReceiptOptions([expense], dashboard.snapshot, language)
      ));
    }

    if (commandText === "/today" || commandText === "/week" || commandText === "/month" || commandText === "/budget") {
      const dashboard = await repository.dashboard(from.id);
      const event = await repository.latestPendingTelegramReserveEvent?.(from.id);
      const text = event
        ? `${formatReserveClosedEvent(event, { language })}\n\n${formatTotals(commandText, dashboard.snapshot, { language })}`
        : formatTotals(commandText, dashboard.snapshot, { language });
      const sent = await sendTelegramResponse(trace, () => sendMessage(token, chatId, text, appKeyboard(miniAppUrl, from.id, language), telegramClient));
      if (event) await repository.markTelegramReserveEventDelivered?.(event.id);
      return sent;
    }

    if (commandText === "/app" || commandText === "/settings") {
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, "openMiniApp"), appKeyboard(miniAppUrl, from.id, language), telegramClient));
    }
  }

  const inputType = (hasPhoto || hasImageDocument) ? "photo" : (hasVoice ? "voice" : "text");
  const trackExpenseMessage = !isOnboardingActive(user);
  if (trackExpenseMessage) {
    await safeRecordAppEvent(repository, user.id, "message_received", { inputType });
  }

  let expenseCaptureClaim = null;
  let activeCaptureKey = null;
  let localEvaluation = null;
  if (inputType === "text" && rawText && !commandText?.startsWith("/")) {
    try {
      const parsedLocal = parseExpenseText(rawText, { now: currentNow, defaultCurrency: expenseInputCurrency(user), timeZone: user.timezone });
      localEvaluation = evaluateLocalFastPath({ text: rawText, localResult: parsedLocal });
    } catch {}
  }
  const localRejectReason = localEvaluation?.rejectReason;
  const riskyLocalReject = new Set(["unsupported_intent", "split_semantics", "budget_semantics", "explicit_date", "unsafe_split_or_mapping"]);
  let independent = false;
  try {
    independent = Boolean(inputType === "text" && rawText && !commandText?.startsWith("/")
      && !hasVoice && !hasPhoto && !message.document
      && !isOnboardingActive(user) && !isFeedbackPending(from.id, currentNow)
      && !pendingDeletion && !editorSession
      && !getActiveEvidenceSession(activeEvidenceSessions, user.id, chatId, currentNow)
      && parseBudgetTopupText(rawText, { defaultCurrency: user.base_currency ?? "THB" }).state === "not_recognized"
      && !parsePlannedExpenseText(rawText, { defaultCurrency: user.base_currency ?? "THB", timeZone: user.timezone })
      && !looksLikeNonExpenseIntent(rawText)
      && localEvaluation
      && (localEvaluation.accepted || localRejectReason === "multiple_amounts_ambiguous")
      && !riskyLocalReject.has(localRejectReason));
  } catch { independent = false; }
  trace.setAdmissionMs?.(Math.max(0, Math.round(performance.now() - admissionStartedAt)));
  const queueReservation = barrierJob ? null : (telegramJobQueue.reserve?.(from.id, admissionTicket) ?? null);
  if (queueReservation && !queueReservation.accepted) {
    const key = queueReservation.status === "globalQueueFull" ? "globalQueueFull" : "userQueueFull";
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, key), null, telegramClient));
  }
  if (trackExpenseMessage && inputType !== "photo" && typeof repository.claimTelegramExpenseCapture === "function") {
    try {
      await telegramJobQueue.waitForAdmissionTicket?.(admissionTicket);
      expenseCaptureClaim = await repository.claimTelegramExpenseCapture(
        user.id, chatId, message.message_id, telegramCapturePayload(message)
      );
    } catch (error) {
      telegramJobQueue.releaseReservation?.(queueReservation?.token);
      throw error;
    } finally {
      telegramJobQueue.releaseAdmissionTurn?.(admissionTicket);
    }
    trace.linkCapture?.(expenseCaptureClaim);
    if (expenseCaptureClaim?.deliveryPending && !expenseCaptureClaim.deliveryClaimed) {
      trace.event("capture_replay_ignored", { captureState: expenseCaptureClaim.state, deliveryPending: true });
      telegramJobQueue.releaseReservation?.(queueReservation?.token);
      return { ok: true, replayed: true };
    }
    if (expenseCaptureClaim?.state === "claimed" || expenseCaptureClaim?.deliveryClaimed) {
      activeCaptureKey = telegramActiveCaptureKey(user.id, chatId, message.message_id);
      activeCaptureKeys?.add(activeCaptureKey);
    }
    if (expenseCaptureClaim?.deliveryPending && expenseCaptureClaim.deliveryClaimed
      && typeof repository.listPrecedingTelegramExpenseCaptures === "function") {
      let predecessors;
      try {
        predecessors = await repository.listPrecedingTelegramExpenseCaptures(user.id, chatId, message.message_id);
      } catch (error) {
        activeCaptureKeys?.delete(activeCaptureKey);
        telegramJobQueue.releaseReservation?.(queueReservation?.token);
        throw error;
      }
      const predecessorIsLocal = (predecessor) => activeCaptureKeys?.has(telegramActiveCaptureKey(
        user.id, predecessor.chat_id, predecessor.message_id
      ));
      if ((predecessors ?? []).some((predecessor) => !predecessorIsLocal(predecessor))) {
        await repository.deferTelegramExpenseCapture?.(user.id, chatId, message.message_id, expenseCaptureClaim.claimVersion);
        activeCaptureKeys?.delete(activeCaptureKey);
        telegramJobQueue.releaseReservation?.(queueReservation?.token);
        trace.event("capture_deferred_behind_predecessor", { predecessorCount: predecessors.length });
        try {
          await sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, "queuedBehindPrevious"), null, telegramClient, null, {
            replyParameters: { message_id: message.message_id, allow_sending_without_reply: true }
          }));
        } catch (error) {
          console.error("[telegram] failed to send deferred capture status", error.message);
        }
        return { ok: true, queued: true };
      }
    }
    if (expenseCaptureClaim?.state === "processing") {
      trace.event("capture_replay_ignored", { captureState: "processing" });
      telegramJobQueue.releaseReservation?.(queueReservation?.token);
      return { ok: true, replayed: true };
    }
    if (expenseCaptureClaim?.state === "failed" && !expenseCaptureClaim.deliveryClaimed) {
      trace.event("capture_replay_ignored", { captureState: "failed" });
      telegramJobQueue.releaseReservation?.(queueReservation?.token);
      return { ok: true, replayed: true };
    }
  }

  const renewCaptureLease = (expenseCaptureClaim?.state === "claimed" || expenseCaptureClaim?.deliveryClaimed === true)
    && typeof repository.renewTelegramExpenseCapture === "function"
    ? setInterval(() => {
      void repository.renewTelegramExpenseCapture(user.id, chatId, message.message_id, expenseCaptureClaim.claimVersion)
        .catch((error) => console.error("[telegram] capture lease renewal failed", error.message));
    }, 10_000)
    : null;
  renewCaptureLease?.unref?.();

  trace.setAdmissionMs?.(Math.max(0, Math.round(performance.now() - admissionStartedAt)));
  const deliveryState = createTelegramJobDeliveryState();
  let finishCaptureDelivery = true;
  let resolveQueuedStatusMessageId;
  const queuedStatusMessageId = new Promise((resolve) => { resolveQueuedStatusMessageId = resolve; });
  if (barrierJob) {
    try {
      return await processQueuedMessage({ message, from, user, rawText, hasVoice, inputType: trackExpenseMessage ? inputType : null, repository, token, miniAppUrl, expenseParser, voiceTranscriber, expenseEvidenceImportService, expenseEvidenceSessionService, activeEvidenceSessions, telegramClient, adminTelegramIds, adminAlertService, now, trace, deliveryState, expenseCaptureClaim, signal: barrierJob.signal, acquireMutation: barrierJob.acquireMutation, telegramJobQueue, queuedStatusMessageId: null });
    } finally {
      clearInterval(renewCaptureLease);
    }
  }

  const queued = telegramJobQueue.enqueue({
    userId: from.id,
    admissionTicket,
    independent,
    run: async ({ signal, acquireMutation }) => {
      try {
        if (expenseCaptureClaim?.deliveryPending && expenseCaptureClaim.deliveryClaimed
          && expenseCaptureClaim.state === "failed") {
          const release = await acquireMutation();
          try {
            const renewed = await repository.renewTelegramExpenseCapture?.(user.id, chatId, message.message_id, expenseCaptureClaim.claimVersion);
            if (renewed === false) throw new TelegramCaptureOrderDeferredError();
            const loader = await sendExpenseProcessingMessage(token, chatId, language, telegramClient, trace, message.message_id, null, await queuedStatusMessageId);
            deliveryState.loaderMessageId = loader.messageId;
            const delivered = await deliverResultMessage({
              token, chatId, loaderMessageId: loader.messageId, text: botText(language, "jobProcessingFailed"),
              replyMarkup: null, telegramClient, trace,
              signal: deadlineSignal(null, TERMINAL_DELIVERY_FALLBACK_TIMEOUT_MS)
            });
            if (delivered?.ok !== true) throw new TelegramTerminalDeliveryError();
            markTelegramJobTerminalResponse(deliveryState);
            return delivered;
          } finally { release?.(); }
        }
        return await processQueuedMessage({ message, from, user, rawText, hasVoice, inputType: trackExpenseMessage ? inputType : null, repository, token, miniAppUrl, expenseParser, voiceTranscriber, expenseEvidenceImportService, expenseEvidenceSessionService, activeEvidenceSessions, telegramClient, adminTelegramIds, adminAlertService, now, trace, deliveryState, expenseCaptureClaim, signal, acquireMutation, telegramJobQueue, queuedStatusMessageId: await queuedStatusMessageId });
      } catch (error) {
        if (error instanceof TelegramCaptureOrderDeferredError) {
          await repository.deferTelegramExpenseCapture?.(user.id, chatId, message.message_id, expenseCaptureClaim?.claimVersion);
          finishCaptureDelivery = false;
          return { ok: true, queued: true, deferred: true };
        }
        if (expenseCaptureClaim?.deliveryPending && expenseCaptureClaim.deliveryClaimed
          && typeof repository.renewTelegramExpenseCapture === "function") {
          const renewed = await repository.renewTelegramExpenseCapture(user.id, chatId, message.message_id, expenseCaptureClaim.claimVersion).catch(() => false);
          if (!renewed) {
            await repository.deferTelegramExpenseCapture?.(user.id, chatId, message.message_id, expenseCaptureClaim.claimVersion);
            finishCaptureDelivery = false;
            return { ok: true, queued: true, deferred: true };
          }
        }
        let release = null;
        try { release = await acquireMutation({ ignoreAbort: true }); } catch {}
        try {
          await sendQueuedJobFailure({ error, token, chatId, language, telegramClient, adminAlertService, telegramUserId: from.id, userId: user.id, trace, deliveryState, sourceMessageId: message.message_id });
        } finally { release?.(); }
        return { ok: true, failed: true };
      } finally {
        clearInterval(renewCaptureLease);
        if (finishCaptureDelivery && expenseCaptureClaim?.deliveryPending && expenseCaptureClaim.deliveryClaimed) {
          try {
            const finished = await repository.finishTelegramExpenseCaptureDelivery?.(user.id, chatId, message.message_id, expenseCaptureClaim.claimVersion);
            if (finished === false) console.warn("[telegram] capture delivery marker was not owned at finish");
          } catch (error) {
            console.error("[telegram] failed to finish capture delivery", error.message);
          }
        }
        activeCaptureKeys?.delete(activeCaptureKey);
      }
    },
    onStart: (metadata) => trace.event("queue_job_start", metadata),
    onFinish: (metadata) => {
      clearInterval(renewCaptureLease);
      trace.event("queue_job_done", metadata);
    },
    reservation: queueReservation?.token
  });

  trace.event("queue_enqueue", {
    status: queued.status,
    queueDepth: queued.stats.queueDepth,
    globalActiveJobs: queued.stats.globalActiveJobs,
    userPendingJobs: queued.stats.userPendingJobs
  }, queued.accepted);

  if (!queued.accepted) {
    resolveQueuedStatusMessageId(null);
    clearInterval(renewCaptureLease);
    const key = queued.status === "globalQueueFull" ? "globalQueueFull" : "userQueueFull";
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, key), null, telegramClient));
  }

  if (queued.status === "queuedBehindPrevious") {
    try {
      const result = await sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, "queuedBehindPrevious"), null, telegramClient, null, {
        replyParameters: { message_id: message.message_id, allow_sending_without_reply: true }
      }));
      resolveQueuedStatusMessageId(extractMessageId(result));
    } catch (error) {
      resolveQueuedStatusMessageId(null);
      console.error("[telegram] failed to send queued status", error.message);
    }
  } else if (queued.status === "globalQueueDelayed") {
    try {
      const result = await sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, "globalQueueDelayed"), null, telegramClient, null, {
        replyParameters: { message_id: message.message_id, allow_sending_without_reply: true }
      }));
      resolveQueuedStatusMessageId(extractMessageId(result));
    } catch (error) {
      resolveQueuedStatusMessageId(null);
      console.error("[telegram] failed to send delayed queue status", error.message);
    }
  } else resolveQueuedStatusMessageId(null);

  if (awaitQueuedJobs) {
    try {
      await queued.promise;
    } catch (error) {
      trace.finish(false, error);
    }
    return { ok: true };
  }

  queued.promise
    .then(() => trace.finish(true))
    .catch((error) => trace.finish(false, error));
  return { ok: true, queued: true };
}

async function sendQueuedJobFailure({ error, token, chatId, language, telegramClient, adminAlertService, telegramUserId, userId, trace, deliveryState, sourceMessageId = null }) {
  trace.failActive(["telegram_file_download", "transcription", "llm_parse", "db_save"], error);
  console.error("[telegram] queued job failed", error.message);
  if (!error?.adminAlertSent) {
    await safeNotifyAdminError(adminAlertService, error, {
      source: "telegram",
      operation: "queued_job",
      telegramUserId,
      userId
    });
  }
  if (!shouldNotifyTelegramJobFailure(deliveryState)) {
    console.warn("[telegram] suppressing queued job failure after terminal response", {
      telegramUserId,
      userId,
      message: error?.message ?? "unknown"
    });
    return;
  }
  if (deliveryState?.financialResultCommitted) {
    if (!(error instanceof TelegramTerminalDeliveryError)) {
      try {
        if (!deliveryState.committedResult) return;
        const result = await sendMessage(token, chatId, deliveryState.committedResult.text, deliveryState.committedResult.replyMarkup, telegramClient, null, {
          signal: deadlineSignal(null, TERMINAL_DELIVERY_FALLBACK_TIMEOUT_MS),
          requestTimeoutMs: TERMINAL_DELIVERY_FALLBACK_TIMEOUT_MS
        });
        if (result?.ok === true) markTelegramJobTerminalResponse(deliveryState);
      } catch (sendError) {
        console.error("[telegram] failed to deliver committed result", sendError.message);
      }
    }
    return;
  }
  try {
    const text = botText(language, "jobProcessingFailed");
    const terminalSignal = deadlineSignal(null, TERMINAL_DELIVERY_FALLBACK_TIMEOUT_MS);
    const delivered = deliveryState?.loaderMessageId
      ? await deliverResultMessage({ token, chatId, loaderMessageId: deliveryState.loaderMessageId, text, replyMarkup: null, telegramClient, trace, signal: terminalSignal })
      : await sendTelegramResponse(trace, () => sendMessage(token, chatId, text, null, telegramClient, null, {
        replyParameters: sourceMessageId == null ? null : { message_id: sourceMessageId, allow_sending_without_reply: true },
        signal: terminalSignal,
        requestTimeoutMs: TERMINAL_DELIVERY_FALLBACK_TIMEOUT_MS
      }));
    if (delivered?.ok === true) markTelegramJobTerminalResponse(deliveryState);
  } catch (sendError) {
    console.error("[telegram] failed to send queued job failure message", sendError.message);
  }
}

function telegramCapturePayload(message) {
  const voice = message.voice ?? message.audio;
  return {
    text: message.text?.trim() ?? null,
    voice: voice ? {
      fileId: voice.file_id,
      mimeType: voice.mime_type ?? null,
      duration: Number(voice.duration) || null
    } : null
  };
}

function telegramActiveCaptureKey(userId, chatId, messageId) {
  return `${String(userId)}:${String(chatId)}:${String(messageId)}`;
}

function setPendingFeedback(telegramUserId, now = new Date()) {
  const currentTime = new Date(now).getTime();
  pruneExpiredPendingFeedback(currentTime);
  pendingFeedbackByTelegramUser.set(Number(telegramUserId), {
    expiresAt: currentTime + FEEDBACK_PENDING_TTL_MS
  });
}

function clearPendingFeedback(telegramUserId) {
  pendingFeedbackByTelegramUser.delete(Number(telegramUserId));
}

function isFeedbackPending(telegramUserId, now = new Date()) {
  const key = Number(telegramUserId);
  const pending = pendingFeedbackByTelegramUser.get(key);
  if (!pending) return false;
  if (pending.expiresAt <= new Date(now).getTime()) {
    pendingFeedbackByTelegramUser.delete(key);
    return false;
  }
  return true;
}

function parseFeedbackCommand(rawText) {
  if (!rawText) return null;
  const match = String(rawText).trim().match(/^\/feedback(?:@[a-z0-9_]+)?(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  return { feedbackText: String(match[1] ?? "").trim() };
}

function pruneExpiredPendingFeedback(currentTime) {
  for (const [telegramUserId, pending] of pendingFeedbackByTelegramUser) {
    if (pending.expiresAt <= currentTime) pendingFeedbackByTelegramUser.delete(telegramUserId);
  }
}

export async function processQueuedMessage({ message, from, user, rawText, hasVoice, inputType, repository, token, miniAppUrl, expenseParser, voiceTranscriber, expenseEvidenceImportService, expenseEvidenceSessionService, activeEvidenceSessions, telegramClient, adminTelegramIds = new Set(), adminAlertService, now = () => new Date(), trace, deliveryState = createTelegramJobDeliveryState(), expenseCaptureClaim = null, signal = null, acquireMutation, telegramJobQueue, queuedStatusMessageId = null }) {
  const processingStartedAt = performance.now();
  let mutationRelease = null;
  let mutationWaitMs = 0;
  const acquireFinancialMutation = async () => {
    if (mutationRelease || typeof acquireMutation !== "function") return;
    const waitingAt = performance.now();
    mutationRelease = await acquireMutation();
    if (voiceCaptureClaim?.deliveryPending && voiceCaptureClaim.deliveryClaimed
      && typeof repository.renewTelegramExpenseCapture === "function") {
      const renewed = await repository.renewTelegramExpenseCapture(user.id, chatId, message.message_id, voiceCaptureClaim.claimVersion);
      if (renewed === false) throw new TelegramCaptureOrderDeferredError();
    }
    if (voiceCaptureClaim?.deliveryPending && voiceCaptureClaim.deliveryClaimed
      && typeof repository.listPrecedingTelegramExpenseCaptures === "function") {
      const earlier = await repository.listPrecedingTelegramExpenseCaptures(user.id, chatId, message.message_id);
      if (earlier?.length) throw new TelegramCaptureOrderDeferredError();
    }
    const waited = Math.max(0, Math.round(performance.now() - waitingAt));
    mutationWaitMs += waited;
    trace.event("mutation_lock_acquired", { mutationWaitMs: waited });
  };
  let language = user.interface_language ?? "en";
  const chatId = message.chat.id;
  let processingResult = inputType ? "processing_failed" : undefined;
  let processingDraftType;
  let processingParserRoute;
  let transcriptChars = null;
  let normalizationChanged = false;
  let currencyRecognition = inputType === "voice" ? "unavailable" : "not_applicable";
  let voiceCaptureClaim = expenseCaptureClaim;
  let durableCaptureState = inputType === "voice" || inputType === "text"
    ? (voiceCaptureClaim?.state ?? (typeof repository.claimTelegramExpenseCapture === "function" ? "not_claimed" : "unavailable"))
    : "not_applicable";

  const failCaptureForStatefulRoute = async (errorCode) => {
    if (voiceCaptureClaim?.state !== "claimed") return;
    try {
      await repository.failTelegramExpenseCapture?.(user.id, chatId, message.message_id, voiceCaptureClaim.claimVersion, errorCode);
      durableCaptureState = "failed";
    } catch {}
  };

  const deliverQueuedResult = async (input) => {
    await acquireFinancialMutation();
    const delivered = await deliverResultMessage({ ...input, sourceMessageId: message.message_id, signal });
    if (delivered?.ok !== true) throw new TelegramTerminalDeliveryError();
    markTelegramJobTerminalResponse(deliveryState);
    return delivered;
  };

  try {
    const currentUser = await repository.getUserByTelegramId?.(from.id);
    if (typeof repository.getUserByTelegramId === "function" && !currentUser) {
      processingResult = "account_deleted_before_processing";
      return sendTelegramResponse(trace, async () => {
        if (queuedStatusMessageId) await deleteMessage(token, chatId, queuedStatusMessageId, telegramClient).catch(() => null);
        const delivered = await sendMessage(token, chatId, language === "ru" ? "Аккаунт удалён до обработки этого сообщения." : "The account was deleted before this message could be processed.", null, telegramClient);
        if (delivered?.ok !== true) throw new TelegramTerminalDeliveryError();
        markTelegramJobTerminalResponse(deliveryState);
        return delivered;
      });
    }
    if (currentUser) user = currentUser;
    language = user.interface_language ?? language;
    const latestEditorSession = await repository.getRoutableTelegramInputSession?.(from.id);
    if (latestEditorSession) {
      await failCaptureForStatefulRoute("telegram_input_routed_to_editor");
      const editorRoute = await routeTelegramExpenseInput({
        message, rawText, hasVoice, hasPhoto: inputType === "photo", commandText: parseBotCommand(rawText).command,
        user, repository, telegramUserId: from.id, language, now: now(), token, telegramClient, miniAppUrl
      });
      if (editorRoute) {
        processingResult = "editor_input_routed";
        return sendTelegramResponse(trace, () => editorRoute);
      }
    }
    const pendingDeletion = await repository.getPendingAccountDeletion?.(from.id, { source: ACCOUNT_DELETION_SOURCE_TELEGRAM, now: now() });
    if (pendingDeletion?.stage === "awaiting_text") {
      await failCaptureForStatefulRoute("telegram_account_deletion_pending");
      return handleMessage({ update: { message }, repository, token, miniAppUrl, expenseParser, voiceTranscriber, expenseEvidenceImportService, expenseEvidenceSessionService, activeEvidenceSessions, telegramClient, adminTelegramIds, adminAlertService, now, trace, telegramJobQueue, awaitQueuedJobs: true, barrierRouted: true });
    }
    if (rawText && isFeedbackPending(from.id, now())) {
      await failCaptureForStatefulRoute("telegram_feedback_capture");
      const feedbackText = rawText.trim();
      const result = await saveFeedbackMessage({ feedbackText, repository, user, telegramUserId: from.id, chatId, token, telegramClient, adminTelegramIds, trace, language, deliveryState });
      processingResult = result.processingResult;
      if (result.saved) clearPendingFeedback(from.id);
      return result.response;
    }

    if (isOnboardingActive(user)) {
      await failCaptureForStatefulRoute("telegram_onboarding_capture");
      let onboardingTextInput = rawText;
      if (!onboardingTextInput && hasVoice) {
        try {
          onboardingTextInput = await transcribeVoice(message, voiceTranscriber, trace, user, signal);
        } catch (error) {
          trace.failActive(["telegram_file_download", "transcription"], error);
          console.error("[telegram] voice transcription failed during onboarding", error.message);
          onboardingTextInput = null;
        }
      }
      if (!onboardingTextInput) {
        return sendTelegramResponse(trace, () => sendMessage(token, chatId, botText(language, "unsupported"), null, telegramClient));
      }
      return handleOnboardingMessage({ text: onboardingTextInput, user, repository, token, chatId, miniAppUrl, telegramUserId: from.id, telegramClient, now, trace });
    }

    const loader = await sendExpenseProcessingMessage(token, chatId, language, telegramClient, trace, message.message_id, signal, queuedStatusMessageId);
    deliveryState.loaderMessageId = loader.messageId;
    let text = rawText;
    if (!text && voiceCaptureClaim?.deliveryPending && voiceCaptureClaim.deliveryClaimed
      && voiceCaptureClaim.state === "completed") {
      text = voiceCaptureClaim.draft?.source_text ?? null;
    }
    try {
      if (!text && hasVoice) {
        if (!voiceCaptureClaim && typeof repository.claimTelegramExpenseCapture === "function") {
          voiceCaptureClaim = await repository.claimTelegramExpenseCapture(user.id, chatId, message.message_id);
          durableCaptureState = voiceCaptureClaim?.state ?? "unavailable";
          trace.linkCapture?.(voiceCaptureClaim);
        }
        if (voiceCaptureClaim?.state === "completed" && voiceCaptureClaim.deliveryPending && voiceCaptureClaim.deliveryClaimed) {
          // Reuse the durable transcript; recovery must not fetch the voice again.
        } else if (voiceCaptureClaim?.state === "completed" || voiceCaptureClaim?.state === "processing" || voiceCaptureClaim?.state === "failed") {
          const completed = voiceCaptureClaim.state === "completed"
            ? voiceCaptureClaim
            : await repository.waitForTelegramExpenseCapture(user.id, chatId, message.message_id);
          if (completed?.draft) {
            markTelegramJobTerminalResponse(deliveryState);
            return sendTelegramResponse(trace, () => deleteMessage(token, chatId, loader.messageId, telegramClient));
          }
          if (voiceCaptureClaim.state === "failed") {
            markTelegramJobTerminalResponse(deliveryState);
            return sendTelegramResponse(trace, () => deleteMessage(token, chatId, loader.messageId, telegramClient));
          }
          if (!completed?.draft) throw new Error("telegram_expense_capture_in_progress");
        }
        try {
          text = await transcribeVoice(message, voiceTranscriber, trace, user, signal);
          const normalizedText = normalizeVoiceMoneyTranscript(text);
          normalizationChanged = normalizedText !== text;
          text = normalizedText;
          transcriptChars = String(text ?? "").length;
          currencyRecognition = recognizeCurrencyText(text).kind;
        } catch (error) {
          processingResult = "transcription_failed";
          await safeRecordAppEvent(repository, user.id, "voice_transcription_failed", { result: "transcription_failed" });
          throw error;
        }
      }
      if (inputType === "voice" && text && currencyRecognition === "unavailable") {
        currencyRecognition = recognizeCurrencyText(text).kind;
      }
      if (!text && inputType === "photo") {
        if (expenseEvidenceImportService) {
          const photo = message.photo?.at(-1) ?? message.document;
          const imported = await expenseEvidenceImportService.importImage({ user, chatId, messageId: message.message_id, fileId: photo?.file_id, fileUniqueId: photo?.file_unique_id, declaredMimeType: message.document?.mime_type ?? "image/jpeg", caption: message.caption ?? "", signal });
          processingResult = imported.state === "ready" ? "evidence_ready" : "evidence_processing";
          const candidateCount = imported.candidates?.length ?? 0;
          const ready = imported.state === "ready" && imported.importId != null && imported.evidenceType !== "unsupported";
          const activeSession = getActiveEvidenceSession(activeEvidenceSessions, user.id, chatId, now());
          if (ready && activeSession && expenseEvidenceSessionService) {
            const linked = await expenseEvidenceSessionService.linkCompletedImport({ userId: user.id, chatId, sessionId: activeSession.sessionId, imported });
            if (linked?.state === "linked") {
              return await deliverQueuedResult({
                token,
                chatId,
                loaderMessageId: loader.messageId,
                text: evidenceSessionText(language, "added"),
                replyMarkup: expenseEvidenceSessionCollectingKeyboard(activeSession.sessionId, language),
                telegramClient,
                trace
              });
            }
            activeEvidenceSessions?.delete(evidenceSessionKey(user.id, chatId));
          }
          return await deliverQueuedResult({
            token,
            chatId,
            loaderMessageId: loader.messageId,
            text: ready ? expenseEvidenceImportSummary(candidateCount, language) : botText(language, "unsupportedPhoto"),
            replyMarkup: ready ? expenseEvidenceImportKeyboard(imported.importId, language) : null,
            telegramClient,
            trace
          });
        }
        processingResult = "unsupported_photo";
        await safeRecordAppEvent(repository, user.id, "unsupported_photo_input", { inputType: "photo" });
        return await deliverQueuedResult({
          token,
          chatId,
          loaderMessageId: loader.messageId,
          text: botText(language, "unsupportedPhoto"),
          replyMarkup: null,
          telegramClient,
          trace
        });
      }
      if (!text) {
        throw new Error("No text to process");
      }

      if (isPurchaseQuestion(text)) {
        await acquireFinancialMutation();
        await failCaptureForStatefulRoute("telegram_purchase_preview");
        processingResult = "purchase_preview";
        const { snapshot } = await repository.dashboard(from.id);
        return await deliverQueuedResult({ token, chatId, loaderMessageId: loader.messageId,
          text: purchaseAnswer(text, snapshot, language), replyMarkup: appKeyboard(miniAppUrl, from.id, language), telegramClient, trace });
      }

      const topupParsed = parseBudgetTopupText(text, {
        now: now(),
        defaultCurrency: user.base_currency ?? "THB",
        timeZone: user.timezone
      });
      if (topupParsed.state === "failed") {
        processingResult = "budget_topup_parse_failed";
        await safeRecordAppEvent(repository, user.id, "budget_topup_parse_failed", { inputType });
        return await deliverQueuedResult({
          token,
          chatId,
          loaderMessageId: loader.messageId,
          text: botText(language, "budgetTopupParseFailed"),
          replyMarkup: null,
          telegramClient,
          trace
        });
      }
      if (topupParsed.state === "recognized") {
        trace.start("db_save");
        const preview = await repository.previewBudgetTopup(user.id, topupParsed.item, now());
        const draft = await repository.createBudgetTopupDraft(user.id, text, topupParsed.item, now());
        trace.end("db_save");
        const large = preview.large === true;
        await safeRecordAppEvent(repository, user.id, "budget_topup_draft_created", {
          inputType,
          kind: topupParsed.item.kind,
          currency: topupParsed.item.currency,
          amountBase: preview.amountBase,
          baseBudget: preview.baseBudget,
          largeAmountConfirmation: large
        });
        processingResult = "budget_topup_draft_created";
        processingDraftType = "budget_topup";
        return await deliverQueuedResult({
          token,
          chatId,
          loaderMessageId: loader.messageId,
          text: formatBudgetTopupDraft(topupParsed.item, { language, large }),
          replyMarkup: budgetTopupDraftKeyboard(draft.id, language, { large }),
          telegramClient,
          trace
        });
      }

      let planned;
      try {
        planned = parsePlannedExpenseText(text, {
          defaultCurrency: user.base_currency ?? "THB",
          timeZone: user.timezone
        });
      } catch (error) {
        processingResult = "parser_failed";
        await safeRecordAppEvent(repository, user.id, "expense_parse_failed", { inputType });
        await safeNotifyAdminError(adminAlertService, error, {
          source: "parser",
          operation: "planned_parse",
          telegramUserId: from.id,
          userId: user.id
        });
        throw error;
      }
      if (planned) {
        trace.start("db_save");
        const draft = await repository.createPlannedDraft(user.id, text, planned);
        trace.end("db_save");
        await safeRecordAppEvent(repository, user.id, "expense_draft_created", { inputType, draftType: "planned" });
        processingResult = "planned_draft_created";
        processingDraftType = "planned";
        return await deliverQueuedResult({
          token,
          chatId,
          loaderMessageId: loader.messageId,
          text: formatPlannedDraft(planned, { language }),
          replyMarkup: plannedDraftKeyboard(draft.id, miniAppUrl, from.id, language),
          telegramClient,
          trace
        });
      }

      if (looksLikeNonExpenseIntent(text)) {
        processingResult = "unsupported_intent_message";
        processingParserRoute = "non_expense_guard";
        return await deliverQueuedResult({
          token,
          chatId,
          loaderMessageId: loader.messageId,
          text: nonExpenseGuardText(text),
          replyMarkup: null,
          telegramClient,
          trace
        });
      }

      let llmMetadata = {
        model: expenseParser.model,
        promptChars: String(text ?? "").length
      };
      trace.start("llm_parse", llmMetadata);
      let created;
      try {
        created = await createTelegramExpenseDraft({
          user, chatId, messageId: message.message_id, text, expenseParser, repository,
          claim: voiceCaptureClaim?.state === "claimed" || voiceCaptureClaim?.state === "completed" ? voiceCaptureClaim : null,
          parserOptions: {
          rolloutUserId: from.id,
          signal,
          onLlmTrace(metadata) {
            llmMetadata = { ...llmMetadata, ...metadata };
          }
          }
          ,async onBeforePersist({ items }) {
            await acquireFinancialMutation();
            const currentUser = await repository.getUserByTelegramId?.(from.id);
            if (typeof repository.getUserByTelegramId === "function" && !currentUser) throw new Error("telegram_user_missing_after_parse");
            const staleCurrency = currentUser
              && (currentUser.base_currency !== user.base_currency || expenseInputCurrency(currentUser) !== expenseInputCurrency(user))
              && recognizeCurrencyText(text).kind !== "exact";
            if (currentUser) user = currentUser;
            trace.start("db_save");
            return staleCurrency ? { items: items.map((item) => ({ ...item, needs_review: true })) } : undefined;
          }
          ,onAfterPersist() { trace.end("db_save"); }
        });
      } catch (error) {
        if (error instanceof TelegramCaptureOrderDeferredError) throw error;
        if (error instanceof ExpenseTextNotRecognizedError) {
          processingResult = "amount_not_found";
          await safeRecordAppEvent(repository, user.id, "expense_parse_failed", { inputType, failureStage: "amount" });
          return await deliverQueuedResult({ token, chatId, loaderMessageId: loader.messageId,
            text: inputType === "voice" && text ? botText(language, "amountNotFoundWithTranscript", { transcript: text }) : botText(language, "amountNotFound"),
            replyMarkup: null, telegramClient, trace });
        }
        processingResult = error.expenseDraftStage === "persist" ? "draft_persist_failed" : "parser_failed";
        if (error.expenseDraftStage !== "persist") await safeRecordAppEvent(repository, user.id, "expense_parse_failed", { inputType, failureStage: "parser" });
        await safeNotifyAdminError(adminAlertService, error, {
          source: "parser",
          operation: "expense_parse",
          telegramUserId: from.id,
          userId: user.id
        });
        throw error;
      }
      trace.end("llm_parse", llmMetadata);
      if (!created) throw new Error("telegram_expense_capture_in_progress");
      let draft = created.draft;
      if (created.replayed) {
        await acquireFinancialMutation();
        draft = await repository.getDraftForTelegramUser?.(draft.id, from.id) ?? draft;
        if (voiceCaptureClaim?.deliveryPending && voiceCaptureClaim.deliveryClaimed && draft.status === "confirmed") {
          trace.start("db_save");
          const saved = await repository.saveDraftAsExpense(draft.id, from.id, { signal, planLinkAt: now() });
          trace.end("db_save");
          markTelegramJobFinancialResultCommitted(deliveryState);
          processingResult = "expense_saved";
          const savedResult = savedCaptureResult(saved, miniAppUrl, from.id, language);
          retainTelegramJobCommittedResult(deliveryState, savedResult);
          const delivered = await deliverQueuedResult({ token, chatId, loaderMessageId: loader.messageId, ...savedResult, telegramClient, trace });
          const refMessageId = extractMessageId(delivered);
          if (refMessageId) void repository.setDraftMessageRef(draft.id, from.id, chatId, refMessageId).catch((error) => console.error("[telegram] failed to store saved message reference", error.message));
          return delivered;
        }
        if (draft.tg_chat_id && draft.tg_message_id) {
          processingResult = draft.status === "confirmed" ? "expense_saved" : "draft_created";
          markTelegramJobTerminalResponse(deliveryState);
          return sendTelegramResponse(trace, () => deleteMessage(token, chatId, loader.messageId, telegramClient)
            .catch((error) => {
              console.error("[telegram] replay loader cleanup failed", error.message);
              return null;
            }));
        }
      }
      if (!created.replayed) {
        await safeRecordAppEvent(repository, user.id, "expense_draft_created", { inputType, draftType: "regular" });
      }
      await acquireFinancialMutation();
      const currentUser = await repository.getUserByTelegramId?.(from.id);
      if (typeof repository.getUserByTelegramId === "function" && !currentUser) throw new Error("telegram_user_missing_after_parse");
      if (currentUser) user = currentUser;
      language = user.interface_language ?? language;
      draft = await repository.getDraftForTelegramUser?.(draft.id, from.id) ?? draft;
      processingResult = "draft_created";
      processingDraftType = "regular";
      const closedMonthKeys = typeof repository.listClosedReserveMonthsForTelegramUser === "function"
        ? await repository.listClosedReserveMonthsForTelegramUser(from.id)
        : [];
      const smartSave = classifySmartSaveDraft(draft, {
        now: now(),
        timeZone: user.timezone,
        closedMonthKeys
      });
      if (smartSave.eligible) {
        await acquireFinancialMutation();
        trace.start("db_save");
        let saved;
        try {
          saved = await repository.saveDraftAsExpense(draft.id, from.id, {
            signal,
            planLinkAt: now(),
            beforeSave(lockedDraft) {
              const currentEligibility = classifySmartSaveDraft(lockedDraft, { now: now(), timeZone: lockedDraft.timezone ?? user.timezone, closedMonthKeys });
              if (!currentEligibility.eligible) throw new TelegramSmartSaveReviewRequiredError();
            }
          });
        } catch (error) {
          if (!(error instanceof TelegramSmartSaveReviewRequiredError)) throw error;
          smartSave.eligible = false;
          trace.end("db_save", {}, false, error);
          draft = await repository.getDraftForTelegramUser?.(draft.id, from.id) ?? draft;
          processingResult = "draft_created";
        }
        if (saved) {
        processingResult = "expense_saved";
        markTelegramJobFinancialResultCommitted(deliveryState);
        trace.end("db_save");
        const expenses = saved.expenses ?? [];
        const savedResult = savedCaptureResult(saved, miniAppUrl, from.id, language);
        retainTelegramJobCommittedResult(deliveryState, savedResult);
        if (!saved.alreadySaved) {
          await Promise.all(expenses.map(() => safeRecordAppEvent(repository, user.id, "expense_saved", { draftType: "regular" })));
        }
        processingResult = "expense_saved";
        const delivered = await deliverQueuedResult({
          token,
          chatId,
          loaderMessageId: loader.messageId,
          ...savedResult,
          telegramClient,
          trace
        });
        const refMessageId = extractMessageId(delivered);
        if (refMessageId) {
          void repository.setDraftMessageRef(draft.id, from.id, chatId, refMessageId)
            .catch((error) => console.error("[telegram] failed to store saved message reference", error.message));
        }
        return delivered;
        }
      }
      const delivered = await deliverQueuedResult({
        token,
        chatId,
        loaderMessageId: loader.messageId,
        text: await renderDraftPreview({ repository, user, items: draft.items, language, signal }),
        replyMarkup: draftKeyboard(draft.id, draft.items, miniAppUrl, from.id, language),
        telegramClient,
        trace
      });
      const refMessageId = extractMessageId(delivered);
      if (refMessageId) {
        void repository.setDraftMessageRef(draft.id, from.id, chatId, refMessageId)
          .catch((error) => console.error("[telegram] failed to store draft message reference", error.message));
      }
      return delivered;
    } catch (error) {
      if (error instanceof TelegramCaptureOrderDeferredError) throw error;
      if (error instanceof TelegramTerminalDeliveryError && processingDraftType === "regular") {
        throw error;
      }
      if (deliveryState.financialResultCommitted) {
        processingResult = "expense_saved";
        trace.failActive(["telegram_file_download", "transcription", "llm_parse", "db_save"], error);
        console.error("[telegram] post-save processing failed", error.message);
        throw error;
      }
      if (voiceCaptureClaim?.state === "claimed") {
        try {
          await repository.failTelegramExpenseCapture?.(user.id, chatId, message.message_id, voiceCaptureClaim.claimVersion, error?.code ?? "telegram_expense_capture_failed");
          if (typeof repository.failTelegramExpenseCapture === "function") durableCaptureState = "failed";
        } catch {}
      }
      if (error instanceof TelegramTerminalDeliveryError) throw error;
      if (["paid_provider_limit_reached", "paid_provider_disabled", "voice_message_too_long"].includes(error?.code)) {
        processingResult = error.code;
        return await deliverQueuedResult({
          token, chatId, loaderMessageId: loader.messageId,
          text: botText(language, error.code), replyMarkup: null, telegramClient, trace
        });
      }
      trace.failActive(["telegram_file_download", "transcription", "llm_parse", "db_save"], error);
      console.error("[telegram] expense processing failed", error.message);
      return await deliverQueuedResult({
        token,
        chatId,
        loaderMessageId: loader.messageId,
        text: processingResult === "transcription_failed"
          ? botText(language, "transcriptionFailed")
          : (processingResult === "parser_failed"
            ? (inputType === "voice" && text
              ? botText(language, "parseFailedWithTranscript", { transcript: text })
              : botText(language, "parseFailed"))
            : (processingResult === "draft_persist_failed"
              ? botText(language, "draftPersistFailed")
              : botText(language, "jobProcessingFailed"))),
        replyMarkup: null,
        telegramClient,
        trace
      });
    }
  } finally {
    if (inputType) {
      const stageDurations = trace.getDurations();
      const traceMetadata = trace.getMetadata();
      const activeProcessingMs = Math.max(0, Math.round(performance.now() - processingStartedAt));
      const queueWaitMs = Number.isFinite(Number(traceMetadata.queueWaitMs)) ? Number(traceMetadata.queueWaitMs) : null;
      const recordProcessingCompleted = safeRecordAppEvent(repository, user.id, "message_processing_completed", {
        inputType,
        result: processingResult,
        status: processingResult,
        draftType: processingDraftType,
        processingTotalMs: activeProcessingMs,
        activeProcessingMs,
        endToEndTotalMs: queueWaitMs == null ? activeProcessingMs : activeProcessingMs + queueWaitMs,
        queueWaitMs,
        parseWaitMs: queueWaitMs,
        mutationWaitMs,
        admissionMs: traceMetadata.admissionMs,
        captureEndToEndMs: trace.elapsed?.() ?? activeProcessingMs,
        telegramResponseMs: stageDurations.telegram_response,
        llmParseMs: stageDurations.llm_parse,
        dbSaveMs: stageDurations.db_save,
        telegramFileDownloadMs: stageDurations.telegram_file_download,
        transcriptionMs: stageDurations.transcription,
        model: traceMetadata.llmParse?.model,
        promptChars: traceMetadata.llmParse?.promptChars,
        responseChars: traceMetadata.llmParse?.responseChars,
        fallback: traceMetadata.llmParse?.fallback,
        parserEngine: traceMetadata.llmParse?.parserEngine,
        parserRoute: processingParserRoute ?? traceMetadata.llmParse?.parserRoute,
        fallbackReason: traceMetadata.llmParse?.fallbackReason,
        localFastPathAccepted: traceMetadata.llmParse?.localFastPathAccepted,
        localFastPathRejectReason: traceMetadata.llmParse?.localFastPathRejectReason,
        categoryResolution: traceMetadata.llmParse?.categoryResolution,
        localAcceptanceLevel: traceMetadata.llmParse?.localAcceptanceLevel,
        localCandidate: traceMetadata.llmParse?.localCandidate,
        llmSkipped: traceMetadata.llmParse?.llmSkipped,
        fastPathMode: traceMetadata.llmParse?.fastPathMode,
        shadowDisagreement: traceMetadata.llmParse?.shadowDisagreement,
        criticalShadowDisagreement: traceMetadata.llmParse?.criticalShadowDisagreement,
        categoryOnlyShadowDisagreement: traceMetadata.llmParse?.categoryOnlyShadowDisagreement,
        shadowDisagreementFields: traceMetadata.llmParse?.shadowDisagreementFields,
        localParseMs: traceMetadata.llmParse?.localParseMs,
        localEvaluateMs: traceMetadata.llmParse?.localEvaluateMs,
        llmHttpMs: traceMetadata.llmParse?.llmHttpMs,
        llmDecodeNormalizeMs: traceMetadata.llmParse?.llmDecodeNormalizeMs,
        parserTotalMs: traceMetadata.llmParse?.parserTotalMs,
        transcriptChars,
        normalizationChanged: inputType === "voice" ? normalizationChanged : undefined,
        currencyRecognition,
        durableCaptureState,
        captureKey: traceMetadata.captureKey,
        captureAttempt: traceMetadata.captureAttempt,
        terminalDeliveryOutcome: deliveryState.terminalResponseDelivered ? "delivered" : "not_delivered",
        audioDurationSec: inputType === "voice" ? traceMetadata.audioDurationSec : undefined
      });
      if (deliveryState.terminalResponseDelivered) {
        void recordProcessingCompleted;
      } else {
        await recordProcessingCompleted;
      }
    }
    mutationRelease?.();
  }
}

async function saveFeedbackMessage({ feedbackText, repository, user, telegramUserId, chatId, token, telegramClient, adminTelegramIds, trace, language, deliveryState }) {
  if (feedbackText.length < MIN_FEEDBACK_MESSAGE_LENGTH) {
    return {
      saved: false,
      processingResult: "feedback_too_short",
      response: await sendTelegramResponse(trace, () => sendMessage(token, chatId, feedbackTooShortText(language), null, telegramClient))
    };
  }

  trace.start("db_save");
  const feedback = await repository.createFeedback({
    userId: user.id,
    telegramUserId,
    message: feedbackText,
    source: "bot",
    status: "new"
  });
  trace.end("db_save");
  await sendTelegramResponse(trace, () => sendMessage(token, chatId, feedbackAcceptedText(language), null, telegramClient));
  markTelegramJobTerminalResponse(deliveryState);
  await notifyAdminFeedback({
    token,
    adminTelegramIds,
    telegramClient,
    feedback,
    fallback: {
      userId: user.id,
      telegramUserId,
      message: feedbackText,
      source: "bot"
    }
  });
  return { saved: true, processingResult: "feedback_saved", response: { ok: true } };
}

async function notifyAdminFeedback({ token, adminTelegramIds, telegramClient, feedback, fallback }) {
  if (!(adminTelegramIds instanceof Set) || adminTelegramIds.size === 0) return;
  const text = formatAdminFeedbackMessage(feedback, fallback);
  for (const chatId of adminTelegramIds) {
    try {
      await sendMessage(token, chatId, text, null, telegramClient);
    } catch (error) {
      console.error("[telegram] admin feedback notification failed", {
        chatId,
        message: error.message
      });
    }
  }
}

function formatAdminFeedbackMessage(feedback = {}, fallback = {}) {
  const userId = feedback.user_id ?? feedback.userId ?? fallback.userId ?? "unknown";
  const telegramUserId = feedback.telegram_user_id ?? feedback.telegramUserId ?? fallback.telegramUserId ?? "unknown";
  const source = feedback.source ?? fallback.source ?? "bot";
  const message = safeFeedbackMessage(feedback.message ?? fallback.message ?? "");
  return [
    "New feedback",
    "",
    `userId: ${userId}`,
    `telegramUserId: ${telegramUserId}`,
    `source: ${source}`,
    "",
    "Message:",
    message
  ].join("\n");
}

function safeFeedbackMessage(message) {
  const text = String(message ?? "").trim();
  return text.length <= 700 ? text : `${text.slice(0, 697).trimEnd()}...`;
}

function feedbackPromptText(language) {
  if (language === "ru") {
    return "Напиши одним сообщением, что не работает, что неудобно или чего не хватает. Я передам это разработчику.";
  }
  return "Write one message with what does not work, what is inconvenient, or what is missing. I will pass it to the developer.";
}

function feedbackAcceptedText(language) {
  if (language === "ru") {
    return "Спасибо! Я получил feedback и передал его разработчику.";
  }
  return "Thank you! I received your feedback and passed it to the developer.";
}

function feedbackTooShortText(language) {
  if (language === "ru") {
    return "Напиши, пожалуйста, чуть подробнее одним сообщением.";
  }
  return "Please write a little more detail in one message.";
}

function accountDeletionButtons(language, stage = "requested") {
  const cancelText = language === "ru" ? "Отмена" : "Cancel";
  if (stage === "awaiting_text") {
    return { inline_keyboard: [[{ text: cancelText, callback_data: "delete_me:cancel" }]] };
  }
  return {
    inline_keyboard: [[
      { text: language === "ru" ? "Продолжить" : "Continue", callback_data: "delete_me:advance" },
      { text: cancelText, callback_data: "delete_me:cancel" }
    ]]
  };
}

function accountDeletionText(language, key) {
  const messages = language === "ru" ? {
    warning: "Это безвозвратно удалит ваши данные Money Flow. Продолжайте, только если вы уверены.",
    promptDelete: "Последний шаг: введите DELETE в этом чате, чтобы навсегда удалить данные.",
    cancelled: "Удаление аккаунта отменено. Ничего не удалено.",
    deleted: "Ваши данные Money Flow удалены.",
    expired: "Запрос на удаление истёк или уже не активен. Используйте /delete_me, чтобы начать заново.",
    expiredCallback: "Запрос на удаление истёк.",
    retry: "Введите DELETE для подтверждения или /delete_me, чтобы начать заново."
  } : {
    warning: "This permanently deletes your Money Flow data. Continue only if you are sure.",
    promptDelete: "Final step: type DELETE in this chat to permanently delete your data.",
    cancelled: "Account deletion cancelled. Nothing was deleted.",
    deleted: "Your Money Flow data has been deleted.",
    expired: "Account deletion request expired or is no longer pending. Use /delete_me to start again.",
    expiredCallback: "Account deletion request expired.",
    retry: "Type DELETE to confirm or /delete_me to start again."
  };
  return messages[key];
}

function isAccountDeletionPendingGone(error) {
  return error?.code === "account_deletion_not_pending" || error?.code === "account_deletion_expired";
}

async function safeRecordAppEvent(repository, userId, eventName, metadata = {}) {
  try {
    await repository.recordAppEvent?.(userId, eventName, metadata);
  } catch (error) {
    console.warn("[events] record failed", {
      userId: userId ?? null,
      eventName,
      message: error.message
    });
  }
}

async function handleMyChatMember({ update, repository, now }) {
  const memberUpdate = update.my_chat_member;
  if (memberUpdate?.chat?.type !== "private") return;
  const oldAvailable = telegramMemberIsAvailable(memberUpdate.old_chat_member);
  const newAvailable = telegramMemberIsAvailable(memberUpdate.new_chat_member);
  if (oldAvailable === newAvailable || newAvailable == null) return;
  await repository.setTelegramUserBotBlocked?.(memberUpdate.chat.id, {
    blocked: !newAvailable,
    source: "telegram_status",
    now: now()
  });
}

function telegramMemberIsAvailable(member) {
  const status = member?.status;
  if (["creator", "administrator", "member"].includes(status)) return true;
  if (status === "restricted") return member?.is_member !== false;
  if (["left", "kicked"].includes(status)) return false;
  return null;
}

async function safeRecordAppEventOnce(repository, userId, eventName, metadata = {}) {
  try {
    await repository.recordAppEventOnce?.(userId, eventName, metadata);
  } catch (error) {
    console.warn("[events] record failed", {
      userId: userId ?? null,
      eventName,
      message: error.message
    });
  }
}

async function safeNotifyAdminError(adminAlertService, error, context) {
  if (typeof adminAlertService?.notifyAdminError !== "function") return;
  try {
    await adminAlertService.notifyAdminError(error, context);
    markAdminAlertSent(error);
  } catch (alertError) {
    console.error("[telegram] admin alert failed", alertError.message);
  }
}

function markAdminAlertSent(error) {
  if (error == null || (typeof error !== "object" && typeof error !== "function")) return;
  try {
    Object.defineProperty(error, "adminAlertSent", {
      value: true,
      configurable: true
    });
  } catch {
    error.adminAlertSent = true;
  }
}

function telegramAlertContext(update, operation) {
  const message = update?.message ?? update?.callback_query?.message ?? {};
  const from = update?.message?.from ?? update?.callback_query?.from ?? {};
  return {
    source: "telegram",
    operation,
    telegramUserId: from.id,
    extra: {
      chatId: message.chat?.id ?? null
    }
  };
}

function isAdminReleaseCommand(text) {
  return text === "/admin_release_preview" || text === "/admin_release_send";
}

async function handleAdminReleaseCommand({ text, from, chatId, token, telegramClient, adminTelegramIds, releaseNotesService, now, trace }) {
  if (!isAdminTelegramId(from.id, adminTelegramIds) || !releaseNotesService) {
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, "Команда доступна только администратору.", null, telegramClient));
  }

  if (text === "/admin_release_preview") {
    const preview = await releaseNotesService.previewReleaseDigestSinceLastRun(now());
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, preview.text, null, telegramClient));
  }

  const result = await releaseNotesService.sendReleaseDigestSinceLastRun(now(), {
    trigger: "manual"
  });
  if (!result.sent && (result.reason === "digest_already_running" || result.reason === "duplicate_auto_run")) {
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, "Release digest уже выполняется — повторный запуск не нужен.", null, telegramClient));
  }
  if (!result.sent && result.reason === "no_public_release_notes") {
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, "Нет новых публичных изменений для пользователей с прошлого дайджеста — отправлять нечего.", null, telegramClient));
  }
  if (!result.sent && result.reason === "no_active_release_push_users") {
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, "Нет активных пользователей для release push — digest не был отправлен.", null, telegramClient));
  }
  return sendTelegramResponse(trace, () => sendMessage(token, chatId, formatReleaseSendSummary(result), null, telegramClient));
}

function formatReleaseSendSummary(result) {
  const versionLine = formatReleaseVersionLine(result);
  return [
    "Release digest отправлен.",
    versionLine,
    `Пользователей: ${result.users}`,
    `Успешно: ${result.success}`,
    `Ошибки: ${result.errors}`,
    `Пропущено: ${result.skipped ?? 0}`,
    `Заблокировали бота: ${result.blocked}`
  ].filter(Boolean).join("\n");
}

function formatReleaseVersionLine(result) {
  const versionFrom = result.versionFrom ?? result.version ?? null;
  const versionTo = result.versionTo ?? result.version ?? null;
  if (!versionFrom && !versionTo) return null;
  if (!versionFrom || versionFrom === versionTo) {
    return `Версия: ${versionTo ?? versionFrom}`;
  }
  if (!versionTo) return `Версия: ${versionFrom}`;
  return `Версии: ${versionFrom} — ${versionTo}`;
}

async function transcribeVoice(message, voiceTranscriber, trace, user, signal = null) {
  if (!voiceTranscriber?.isConfigured()) return null;
  const voice = message.voice ?? message.audio;
  if (!voice) return null;
  return voiceTranscriber.transcribeTelegramVoice(voice, {
    userId: user?.id,
    requestKey: `telegram:${user?.id}:${message.chat?.id}:${message.message_id}`,
    signal,
    onPerfStage(stage, metadata = {}) {
      if (stage.endsWith("_start")) {
        trace.start(stage.replace(/_start$/, ""), metadata);
      } else if (stage.endsWith("_end")) {
        trace.end(stage.replace(/_end$/, ""), metadata);
      } else {
        trace.event(stage, metadata);
      }
    }
  });
}

async function sendExpenseProcessingMessage(token, chatId, language, telegramClient, trace, sourceMessageId, signal = null, queuedStatusMessageId = null) {
  const text = botText(language, "expenseProcessing");
  if (queuedStatusMessageId) {
    try {
      await sendTelegramResponse(trace, () => editMessageText(token, chatId, queuedStatusMessageId, text, null, telegramClient, { signal }));
    } catch (error) {
      console.error("[telegram] failed to transition queued status to processing", error.message);
    }
    return { messageId: queuedStatusMessageId };
  }
  try {
    const replyParameters = sourceMessageId == null ? null : {
      message_id: sourceMessageId,
      allow_sending_without_reply: true
    };
    const result = await sendTelegramResponse(trace, () => sendMessage(
      token,
      chatId,
      text,
      null,
      telegramClient,
      null,
      { replyParameters, retryPlainText: false, signal }
    ));
    return { messageId: extractMessageId(result) };
  } catch (error) {
    if (signal?.aborted) throw error;
    console.error("[telegram] failed to send expense processing loader", error.message);
    return { messageId: null };
  }
}

async function deliverResultMessage({ token, chatId, loaderMessageId, sourceMessageId, text, replyMarkup, savedExpenseReceipt, telegramClient, trace, signal = null }) {
  const deliverySignal = deadlineSignal(signal, 15_000);
  const sendConfirmed = async (run) => {
    const result = await sendTelegramResponse(trace, run);
    if (result?.ok !== true) throw new Error("Telegram did not confirm terminal delivery");
    return result;
  };
  if (savedExpenseReceipt) {
    const replyParameters = sourceMessageId ? { message_id: sourceMessageId, allow_sending_without_reply: true } : null;
    let widget;
    try {
      widget = await trySendSavedExpenseWidget({ token, telegramClient, chatId, replyMarkup,
        options: { savedExpenseReceipt, replyParameters, signal: deliverySignal } });
    } catch {
      // Telegram may have delivered the widget before losing the acknowledgement.
      throw new TelegramTerminalDeliveryError();
    }
    if (widget) {
      if (loaderMessageId) await deactivateTelegramEditorMessages({
        fallbackChatId: chatId, fallbackMessageId: loaderMessageId, token, telegramClient
      });
      return widget;
    }
  }
  if (loaderMessageId) {
    try {
      const result = await sendConfirmed(() => editMessageText(token, chatId, loaderMessageId, text, replyMarkup, telegramClient, { signal: deliverySignal }));
      trace.event("telegram_terminalization", { mode: "edit" });
      return result;
    } catch {
      try {
        const result = await sendConfirmed(() => editMessageText(token, chatId, loaderMessageId, stripTelegramHtml(text), replyMarkup, telegramClient, { signal: deliverySignal }));
        trace.event("telegram_terminalization", { mode: "plain_edit_fallback" });
        return result;
      } catch {}
      let loaderRemoved = false;
      try {
        await sendConfirmed(() => deleteMessage(token, chatId, loaderMessageId, telegramClient, { signal: deliverySignal }));
        loaderRemoved = true;
        const result = await sendConfirmed(() => sendMessage(token, chatId, text, replyMarkup, telegramClient, null, { signal: deliverySignal }));
        trace.event("telegram_terminalization", { mode: "delete_and_send_fallback" });
        return result;
      } catch {
        if (!loaderRemoved) trace.event("telegram_terminalization", { mode: "cleanup_failed" });
      }
    }
  } else {
    try {
      const result = await sendConfirmed(() => sendMessage(token, chatId, text, replyMarkup, telegramClient, null, { signal: deliverySignal }));
      trace.event("telegram_terminalization", { mode: "delete_and_send_fallback" });
      return result;
    } catch {}
  }
  try {
    const timeoutSignal = deadlineSignal(null, TERMINAL_DELIVERY_FALLBACK_TIMEOUT_MS);
    const result = await sendConfirmed(() => sendMessage(token, chatId, text, replyMarkup, telegramClient, null, {
      signal: timeoutSignal,
      requestTimeoutMs: TERMINAL_DELIVERY_FALLBACK_TIMEOUT_MS
    }));
    trace.event("telegram_terminalization", { mode: "standalone_send_fallback" });
    return result;
  } catch {
    trace.event("telegram_terminalization", { mode: "delivery_failed" });
    throw new TelegramTerminalDeliveryError();
  }
}

function extractMessageId(sendResult) {
  return sendResult?.result?.message_id ?? sendResult?.message_id ?? null;
}

function savedExpenseReceiptOptions(expenses, snapshot, language) {
  if (expenses.length !== 1) return {};
  return { savedExpenseReceipt: { expense: expenses[0], snapshot, language } };
}

function savedCaptureResult({ expenses = [], dashboardSnapshot, planLink }, miniAppUrl, telegramUserId, language) {
  const total = expenses.reduce((sum, expense) => sum + Number(expense.amount_base ?? 0), 0);
  const text = formatSavedSummary(total, dashboardSnapshot, { language, expenses, compact: !planLink });
  if (expenses.length !== 1) return { text, replyMarkup: appKeyboard(miniAppUrl, telegramUserId, language) };
  const replyMarkup = savedExpenseKeyboard(expenses[0].id, miniAppUrl, telegramUserId, language);
  if (!planLink) return { text, replyMarkup, ...savedExpenseReceiptOptions(expenses, dashboardSnapshot, language) };
  // Widgets omit callback buttons. Keep this receipt editable as a text message.
  const [, month, day] = planLink.occurrenceDate.split("-");
  const name = escapeTelegramHtml(truncateText(planLink.description.replace(/\s+/gu, " "), 80));
  const prompt = language === "ru"
    ? `В плане на ${day}.${month} — ${name}. Отметить оплату без второй траты?`
    : `Planned for ${day}.${month} — ${name}. Mark as paid without adding another expense?`;
  replyMarkup.inline_keyboard.unshift([{
    text: language === "ru" ? "Связать с планом" : "Link to plan",
    callback_data: planLink.callbackData
  }]);
  return { text: `${text}\n\n${prompt}`, replyMarkup };
}

async function handleOnboardingMessage({ text, user, repository, token, chatId, miniAppUrl, telegramUserId, telegramClient, now, trace }) {
  const language = user.interface_language ?? "en";
  const step = user.onboarding_step ?? "completed";

  if (step === "language") {
    const selectedLanguage = parseLanguage(text);
    if (!selectedLanguage) {
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "languageRetry"), languageKeyboard(), telegramClient));
    }
    trace.start("db_save");
    await updateOnboardingLanguage(repository, telegramUserId, selectedLanguage);
    trace.end("db_save");
    await syncUserCommandMenuSafely({
      token,
      telegramClient,
      chatId,
      language: selectedLanguage,
      onboardingStep: "budget_setup"
    });
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(selectedLanguage, "introBudgetSetup"), null, telegramClient));
  }

  if (step === "budget_setup") {
    return handleBudgetSetupMessage({ text, user, repository, token, chatId, miniAppUrl, telegramUserId, telegramClient, now, trace });
  }

  if (step === "base_currency") {
    const currency = parseCurrency(text);
    if (!currency) {
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "baseCurrencyRetry"), null, telegramClient));
    }
    trace.start("db_save");
    if (repository.updateOnboardingBaseCurrency) {
      await repository.updateOnboardingBaseCurrency(telegramUserId, currency);
    } else {
      await repository.updateUserSettings(telegramUserId, {
        monthlyBudgetAmount: user.monthly_budget_amount ?? 45000,
        baseCurrency: currency,
        displayCurrency: user.display_currency ?? "USD",
        usdThbRate: user.usd_thb_rate ?? 32.65,
        weeklyBudgetAmount: user.weekly_budget_amount ?? null,
        interfaceLanguage: language,
        onboardingStep: "monthly_budget"
      });
    }
    trace.end("db_save");
    await safeRecordAppEventOnce(repository, user.id, "currency_selected", { currency });
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "monthlyBudget", { currency }), null, telegramClient));
  }

  if (step === "monthly_budget") {
    const amount = parseSingleAmount(text, user.base_currency ?? "THB");
    if (!amount || amount.amount <= 0) {
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "monthlyBudgetRetry", { currency: user.base_currency ?? "THB" }), null, telegramClient));
    }
    const nextStep = localMonthDay(now()) > 5 ? "current_month_budget" : "completed";
    trace.start("db_save");
    if (repository.updateOnboardingMonthlyBudget) {
      await repository.updateOnboardingMonthlyBudget(telegramUserId, amount.amount, nextStep);
    } else {
      await repository.updateUserSettings(telegramUserId, {
        monthlyBudgetAmount: amount.amount,
        baseCurrency: user.base_currency ?? "THB",
        displayCurrency: user.display_currency ?? "USD",
        usdThbRate: user.usd_thb_rate ?? 32.65,
        weeklyBudgetAmount: user.weekly_budget_amount ?? null,
        interfaceLanguage: language,
        onboardingStep: nextStep
      });
    }
    await safeRecordAppEventOnce(repository, user.id, "budget_set", {
      currency: user.base_currency ?? "THB",
      budgetType: "monthly"
    });
    if (nextStep === "completed") {
      await repository.setOnboardingStep?.(telegramUserId, "completed");
      trace.end("db_save");
      await safeRecordAppEventOnce(repository, user.id, "onboarding_completed");
      await syncUserCommandMenuSafely({ token, telegramClient, chatId, language, onboardingStep: "completed" });
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "complete"), appKeyboard(miniAppUrl, telegramUserId, language), telegramClient));
    }
    trace.end("db_save");
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "currentMonthBudget", { currency: user.base_currency ?? "THB" }), null, telegramClient));
  }

  if (step === "current_month_budget" || step === "month_opening_spend") {
    if (isSkip(text)) {
      trace.start("db_save");
      await repository.setOnboardingStep?.(telegramUserId, "completed");
      trace.end("db_save");
      await safeRecordAppEventOnce(repository, user.id, "onboarding_completed");
      await syncUserCommandMenuSafely({ token, telegramClient, chatId, language, onboardingStep: "completed" });
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "complete"), appKeyboard(miniAppUrl, telegramUserId, language), telegramClient));
    }
    const amount = parseSingleAmount(text, user.base_currency ?? "THB");
    if (!amount || amount.amount <= 0) {
      return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "currentMonthBudgetRetry", { currency: user.base_currency ?? "THB" }), null, telegramClient));
    }
    trace.start("db_save");
    if (repository.setCurrentMonthBudget) {
      await repository.setCurrentMonthBudget(telegramUserId, {
        amount: amount.amount,
        currency: amount.currency,
        source: "onboarding",
        isPartialMonth: true,
        completeOnboarding: true
      }, now());
    } else {
      await repository.setMonthBaseline?.(telegramUserId, {
        amount: amount.amount,
        currency: amount.currency,
        sourceText: text
      });
      await repository.setOnboardingStep?.(telegramUserId, "completed");
    }
    trace.end("db_save");
    await safeRecordAppEventOnce(repository, user.id, "onboarding_completed");
    await syncUserCommandMenuSafely({ token, telegramClient, chatId, language, onboardingStep: "completed" });
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "complete"), appKeyboard(miniAppUrl, telegramUserId, language), telegramClient));
  }

  trace.start("db_save");
  await repository.setOnboardingStep?.(telegramUserId, "completed");
  trace.end("db_save");
  await safeRecordAppEventOnce(repository, user.id, "onboarding_completed");
  await syncUserCommandMenuSafely({ token, telegramClient, chatId, language, onboardingStep: "completed" });
  return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "complete"), appKeyboard(miniAppUrl, telegramUserId, language), telegramClient));
}

function isOnboardingActive(user) {
  return ONBOARDING_STEPS.includes(user?.onboarding_step);
}

async function handleBudgetSetupMessage({ text, user, repository, token, chatId, miniAppUrl, telegramUserId, telegramClient, now, trace }) {
  const language = user.interface_language ?? "en";
  const data = normalizeOnboardingData(user.onboarding_data);
  const currency = parseCurrencyFromText(text, data.currency);
  const amount = parseSingleAmount(text, currency ?? user.base_currency ?? "THB");
  const monthlyBudgetAmount = amount?.amount ?? data.monthlyBudgetAmount ?? null;

  if (!currency && !monthlyBudgetAmount) {
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "budgetSetupRetry"), null, telegramClient));
  }

  if (!currency) {
    trace.start("db_save");
    await repository.updateOnboardingData?.(telegramUserId, { monthlyBudgetAmount });
    trace.end("db_save");
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "budgetSetupCurrencyMissing"), null, telegramClient));
  }

  if (!monthlyBudgetAmount || monthlyBudgetAmount <= 0) {
    trace.start("db_save");
    await repository.updateOnboardingData?.(telegramUserId, { currency });
    trace.end("db_save");
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "budgetSetupAmountMissing", { currency }), null, telegramClient));
  }

  const nextStep = localMonthDay(now()) > 5 ? "current_month_budget" : "completed";
  trace.start("db_save");
  if (repository.completeOnboardingBudgetSetup) {
    await repository.completeOnboardingBudgetSetup(telegramUserId, {
      baseCurrency: currency,
      monthlyBudgetAmount,
      nextStep
    });
  } else {
    await repository.updateUserSettings(telegramUserId, {
      monthlyBudgetAmount,
      baseCurrency: currency,
      displayCurrency: user.display_currency ?? "USD",
      usdThbRate: user.usd_thb_rate ?? 32.65,
      weeklyBudgetAmount: user.weekly_budget_amount ?? null,
      interfaceLanguage: language,
      onboardingStep: nextStep
    });
    await repository.updateOnboardingData?.(telegramUserId, {});
  }
  trace.end("db_save");
  await safeRecordAppEventOnce(repository, user.id, "currency_selected", { currency });
  await safeRecordAppEventOnce(repository, user.id, "budget_set", {
    currency,
    budgetType: "monthly"
  });

  if (nextStep === "completed") {
    await safeRecordAppEventOnce(repository, user.id, "onboarding_completed");
    await syncUserCommandMenuSafely({ token, telegramClient, chatId, language, onboardingStep: "completed" });
    return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "complete"), appKeyboard(miniAppUrl, telegramUserId, language), telegramClient));
  }
  return sendTelegramResponse(trace, () => sendMessage(token, chatId, onboardingText(language, "currentMonthBudget", { currency }), null, telegramClient));
}

function onboardingPrompt(user) {
  const language = user?.interface_language ?? "en";
  if (user?.onboarding_step === "language") return onboardingText(language, "language");
  if (user?.onboarding_step === "budget_setup") return onboardingText(language, "introBudgetSetup");
  return onboardingText(language, "baseCurrency");
}

function onboardingReplyMarkup(user) {
  if (user?.onboarding_step === "language") return languageKeyboard();
  return null;
}

function languageKeyboard() {
  return {
    inline_keyboard: [[
      { text: "English", callback_data: "onboard_lang:en" },
      { text: "Русский", callback_data: "onboard_lang:ru" }
    ]]
  };
}

function exportPeriodKeyboard(language) {
  const text = language === "ru"
    ? { month: "Текущий месяц", all: "Все время" }
    : { month: "Current month", all: "All time" };
  return {
    inline_keyboard: [
      [{ text: text.month, callback_data: "export:month" }],
      [{ text: text.all, callback_data: "export:all" }]
    ]
  };
}

function parseLanguage(text) {
  const value = String(text ?? "").trim().toLowerCase();
  if (["en", "eng", "english"].includes(value)) return "en";
  if (["ru", "rus", "russian", "русский", "рус"].includes(value)) return "ru";
  return null;
}

function parseCurrency(text) {
  const value = String(text ?? "").trim().toLowerCase();
  const aliases = new Map([
    ["thai baht", "THB"], ["baht", "THB"], ["бат", "THB"], ["баты", "THB"],
    ["dollar", "USD"], ["usd", "USD"], ["доллар", "USD"], ["доллары", "USD"],
    ["rub", "RUB"], ["ruble", "RUB"], ["руб", "RUB"], ["рубль", "RUB"], ["рубли", "RUB"],
    ["eur", "EUR"], ["euro", "EUR"], ["евро", "EUR"],
    ["byn", "BYN"], ["белорусский рубль", "BYN"],
    ["gel", "GEL"], ["лари", "GEL"]
  ]);
  const direct = normalizeCurrency(value, null);
  if (SUPPORTED_CURRENCY_CODES.includes(direct)) return direct;
  return aliases.get(value) ?? recognizeCurrencyText(value).code ?? null;
}

function parseCurrencyFromText(text, fallback = null) {
  const direct = parseCurrency(text);
  if (direct) return direct;
  if (recognizeCurrencyText(text).kind !== "none") return null;
  const value = String(text ?? "").toLowerCase();
  const tokens = value.match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const token of tokens) {
    const currency = parseCurrency(token);
    if (currency) return currency;
  }
  return fallback;
}

function parseSingleAmount(text, defaultCurrency) {
  const parsed = parseExpenseText(String(text ?? ""), { defaultCurrency });
  return parsed.expenses[0] ? { amount: parsed.expenses[0].amount, currency: parsed.expenses[0].currency } : null;
}

function isSkip(text) {
  return /^(0|skip|пропустить|нет|как обычно)$/iu.test(String(text ?? "").trim());
}

function normalizeOnboardingData(value) {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return {};
    }
  }
  return typeof value === "object" ? value : {};
}

function localMonthDay(now) {
  return timezoneLocalMonthDay(now);
}

function editorCalendarDate(now, timeZone, dayOffset) {
  const parts = {};
  const safeTimeZone = normalizeTimeZone(timeZone).timeZone;
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone: safeTimeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(now)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + dayOffset));
  return localDateTimeToUtc({
    year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: parts.hour, minute: parts.minute
  }, safeTimeZone);
}

function inlineEditorCancelKeyboard(target, language, sessionId) {
  return {
    inline_keyboard: [[{
      text: language === "ru" ? "↩ Отмена" : "↩ Cancel",
      callback_data: `ee:${editorTargetKey(target)}:cancel:${sessionId}`
    }]]
  };
}

function editorTargetRef(target, sessionId = null) {
  const reference = {
    targetType: target.type,
    targetId: target.id,
    itemIndex: target.type === "draft" ? target.itemIndex : null
  };
  if (sessionId != null) reference.sessionId = Number(sessionId);
  return reference;
}

function telegramMessageId(result) {
  const value = result?.result?.message_id ?? result?.message_id ?? null;
  return Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
}

async function deactivateTelegramEditorMessages({ session, fallbackChatId, fallbackMessageId, fallbackPromptMessageId, includeEditor = true, token, telegramClient }) {
  const chatId = session?.chat_id ?? fallbackChatId;
  const messageIds = [
    session?.prompt_message_id ?? fallbackPromptMessageId,
    includeEditor ? (session?.message_id ?? fallbackMessageId) : null
  ].filter((id, index, all) => Number.isSafeInteger(Number(id)) && Number(id) > 0 && all.indexOf(id) === index);

  for (const messageId of messageIds) {
    try {
      await deleteMessage(token, chatId, messageId, telegramClient);
    } catch (error) {
      console.error("[telegram] editor message removal failed; clearing keyboard instead", error.message);
      await editMessageReplyMarkup(token, chatId, messageId, { inline_keyboard: [] }, telegramClient)
        .catch((markupError) => console.error("[telegram] editor keyboard cleanup failed", markupError.message));
    }
  }
}

async function startTelegramEditorTextInput({ repository, telegramUserId, target, field, callback, language, now, token, telegramClient }) {
  const started = await repository.startTelegramInputSession(telegramUserId, {
    targetType: target.type,
    targetId: target.id,
    itemIndex: target.type === "draft" ? target.itemIndex : null,
    field,
    chatId: callback.message.chat.id,
    messageId: callback.message.message_id,
    language
  }, now());
  if (started?.outcome !== "started") return started;
  await deactivateTelegramEditorMessages({
    session: started.replacedSession,
    fallbackChatId: callback.message.chat.id,
    includeEditor: false,
    token,
    telegramClient
  });
  const sessionId = Number(started.session?.id);
  let promptMessageId = null;
  try {
    if (!Number.isSafeInteger(sessionId) || sessionId <= 0 || !repository.setTelegramInputSessionPrompt) {
      throw new Error("telegram_editor_session_setup_failed");
    }
    const prompt = await sendMessage(
      token,
      callback.message.chat.id,
      expenseInputPrompt(field, { language }),
      inlineEditorCancelKeyboard(target, language, sessionId),
      telegramClient
    );
    promptMessageId = telegramMessageId(prompt);
    if (!promptMessageId) throw new Error("telegram_editor_prompt_missing_message_id");
    const stored = await repository.setTelegramInputSessionPrompt(telegramUserId, sessionId, {
      ...editorTargetRef(target, sessionId),
      promptMessageId
    }, now());
    if (stored?.outcome !== "stored") throw new Error("telegram_editor_prompt_not_stored");
    return started;
  } catch (error) {
    const closed = await closeTelegramEditorInput({ repository, telegramUserId, target, now, sessionId })
      .catch((closeError) => {
        console.error("[telegram] editor input cleanup failed", closeError.message);
        return { outcome: "none" };
      });
    await deactivateTelegramEditorMessages({
      session: closed?.session,
      fallbackChatId: callback.message.chat.id,
      fallbackPromptMessageId: promptMessageId,
      includeEditor: false,
      token,
      telegramClient
    });
    console.error("[telegram] editor input prompt setup failed", error.message);
    return { outcome: "start_failed" };
  }
}

async function closeTelegramEditorInput({ repository, telegramUserId, target, now, sessionId = null }) {
  if (!repository.closeTelegramInputSessionForTarget) return { outcome: "none" };
  return repository.closeTelegramInputSessionForTarget(telegramUserId, editorTargetRef(target, sessionId), now());
}

async function routeTelegramExpenseInput({ message, rawText, hasVoice, hasPhoto, commandText, user, repository, telegramUserId, language, now, token, telegramClient, miniAppUrl }) {
  if (!repository.getRoutableTelegramInputSession || (!rawText && !hasVoice && !hasPhoto)) return null;
  const session = await repository.getRoutableTelegramInputSession(telegramUserId);
  if (!session) return null;
  if (commandText === "/cancel") {
    const cancelled = await repository.cancelTelegramInputSession?.(telegramUserId, now);
    if (cancelled?.outcome === "cancelled") {
      await deactivateTelegramEditorMessages({
        session: cancelled.session ?? session,
        fallbackChatId: message.chat.id,
        includeEditor: false,
        token,
        telegramClient
      });
    }
    return sendMessage(token, message.chat.id, cancelled?.outcome === "input_in_progress"
      ? (language === "ru" ? "Изменение уже обрабатывается." : "An edit is already being processed.")
      : (language === "ru" ? "Редактирование отменено." : "Editing cancelled."), null, telegramClient);
  }
  if (commandText?.startsWith("/")) return null;
  if (hasVoice || hasPhoto) {
    return sendMessage(token, message.chat.id, language === "ru"
      ? "Сейчас я жду текст для изменения. Отправь значение текстом или нажми «Отмена»."
      : "I am waiting for text for this edit. Send a text value or tap Cancel.", null, telegramClient);
  }

  try {
    const target = await editorTargetForSession(repository, session, telegramUserId);
    if (!target) {
      await repository.closeTelegramInputSessionForTarget?.(telegramUserId, {
        targetType: session.target_type,
        targetId: session.target_id,
        itemIndex: session.item_index ?? null
      }, now);
      await deactivateTelegramEditorMessages({ session, fallbackChatId: message.chat.id, includeEditor: false, token, telegramClient });
      return sendMessage(token, message.chat.id, editorMessageForCode("expense_not_found", language), null, telegramClient);
    }
    const currentCurrency = target.item?.currency ?? target.expense?.currency_original ?? "THB";
    const value = parseEditorText(session.field, rawText, { currentCurrency, now, timeZone: user.timezone, language });
    // Fetching exchange rates may perform I/O. Do it before the input-session
    // transaction claims and locks the session/user rows.
    const prepared = session.target_type === "expense"
      ? await prepareSavedExpenseEditorChange({ repository, telegramUserId, target, field: session.field, value, now })
      : null;
    const consumed = await repository.consumeTelegramInputSession(telegramUserId, {
      sessionId: session.id,
      now,
      apply: async ({ client }) => {
        if (session.target_type === "draft") {
          await applyDraftEditorChange({ repository, telegramUserId, target, field: session.field, value, client, now });
        } else {
          await applySavedExpenseEditorChange({ repository, telegramUserId, target, field: session.field, value, client, prepared, now });
        }
      }
    });
    if (consumed.outcome === "expired") return sendMessage(token, message.chat.id, editorMessageForCode("session_expired", language), null, telegramClient);
    if (consumed.outcome !== "completed") return { ok: true };
    const refreshed = await editorTargetForSession(repository, session, telegramUserId);
    if (!refreshed) return sendMessage(token, message.chat.id, editorMessageForCode("expense_not_found", language), null, telegramClient);
    if (refreshed.type === "expense" && ["amount", "description"].includes(session.field) && session.message_id && session.chat_id != null) {
      await deactivateTelegramEditorMessages({ session, fallbackChatId: message.chat.id, includeEditor: false, token, telegramClient });
      const snapshot = (await repository.dashboard(telegramUserId, now).catch(() => null))?.snapshot;
      const expense = refreshed.expense;
      try {
        if (await tryRefreshSavedExpenseWidget({ token, telegramClient, chatId: session.chat_id,
          messageId: session.message_id, expense, snapshot, language })) return { ok: true };
      } catch {
        return sendMessage(token, message.chat.id, language === "ru"
          ? "Изменение сохранено. Чтобы обновить карточку, отправь /last."
          : "Edit saved. Send /last to open the updated receipt.", null, telegramClient);
      }
      const text = formatSavedSummary(Number(expense.amount_base), snapshot, { language, expenses: [expense] });
      const keyboard = savedExpenseKeyboard(expense.id, miniAppUrl, telegramUserId, language);
      try {
        return await editMessageText(token, session.chat_id, session.message_id, text, keyboard, telegramClient);
      } catch {
        return sendMessage(token, message.chat.id, text, keyboard, telegramClient, null,
          savedExpenseReceiptOptions([expense], snapshot, language));
      }
    }
    const text = formatExpenseEditor(refreshed, { language, timeZone: user.timezone });
    const keyboard = expenseEditorKeyboard(refreshed, { language });
    await deactivateTelegramEditorMessages({ session, fallbackChatId: message.chat.id, token, telegramClient });
    return sendMessage(token, message.chat.id, text, keyboard, telegramClient);
  } catch (error) {
    if (error?.code) return sendMessage(token, message.chat.id, editorMessageForCode(error.code, language), null, telegramClient);
    throw error;
  }
}

async function editorTargetForSession(repository, session, telegramUserId) {
  if (session.target_type === "draft") {
    const draft = await repository.getDraftForTelegramUser(session.target_id, telegramUserId);
    const item = draft?.items?.[Number(session.item_index)];
    return item ? { type: "draft", id: draft.id, itemIndex: Number(session.item_index), item, draft } : null;
  }
  const expense = await repository.getExpenseForTelegramUser?.(session.target_id, telegramUserId);
  return expense ? { type: "expense", id: expense.id, expense } : null;
}

async function handleSavedExpenseWidgetQuery({ query, repository, token, telegramClient, now }) {
  const answer = (data) => callSavedExpenseWidgetApi(token, telegramClient, "answerWidgetQuery", { widgetQueryId: query.id, data });
  const chatId = query.chat?.id;
  const userId = query.from.id;
  const messageId = query.message_id;
  const match = /^sw:([1-9]\d{0,15}):(name|amount|cat:([a-z_]{1,32})|del:(\d{1,15}))$/u.exec(query.data ?? "");
  if (query.type?.type !== "data" || query.chat?.type !== "private" || chatId !== userId
      || !Number.isSafeInteger(messageId) || messageId <= 0 || !match || !Number.isSafeInteger(Number(match[1]))) {
    return answer("failed");
  }
  const id = Number(match[1]);
  const [, , action, category, source] = match;
  let result = "failed";
  try {
    const user = await repository.getUserByTelegramId?.(userId);
    const expense = user && await repository.getExpenseForTelegramUser?.(id, userId);
    if (!expense) return answer("failed");
    const language = user.interface_language ?? "en";
    const target = { type: "expense", id, expense };
    if (category) {
      if (!parseExpenseEditorCallback(`ee:x:${id}:q:cat:${category}`)) return answer("failed");
      const changedAt = now();
      const item = expense.category_slug === category ? expense : (await applySavedExpenseEditorChange({
        repository, telegramUserId: userId, target, field: "category", value: category, now: changedAt
      })).item;
      const { snapshot } = await repository.dashboard(userId, changedAt);
      if (await tryRefreshSavedExpenseWidget({ token, telegramClient, chatId, messageId, expense: item, snapshot, language })) result = "ok";
    } else if (source !== undefined) {
      await repository.deleteExpenseForTelegramUser(id, userId, now());
      const closed = await closeTelegramEditorInput({ repository, telegramUserId: userId, target, now }).catch(() => null);
      if (closed?.session) await deactivateTelegramEditorMessages({
        session: closed.session, fallbackChatId: chatId, includeEditor: false, token, telegramClient
      });
      const replyParameters = Number(source) > 0 ? { message_id: Number(source), allow_sending_without_reply: true } : null;
      const text = botText(language, "expenseDeletedMessage");
      const reply = await sendMessage(token, chatId, text, null, telegramClient, null, { replyParameters }).catch(() => null);
      const removed = reply?.ok === true && await deleteMessage(token, chatId, messageId, telegramClient).catch(() => null);
      if (removed?.ok !== true) {
        await callSavedExpenseWidgetApi(token, telegramClient, "editMessageWidgetData", {
          chatId, messageId, chatData: JSON.stringify({ deleted: true, en: language === "en" })
        }).catch(() => {});
      }
      result = "deleted";
    } else {
      const started = await startTelegramEditorTextInput({
        repository, telegramUserId: userId, target, field: action === "name" ? "description" : "amount",
        callback: { message: { chat: { id: chatId }, message_id: messageId } }, language, now, token, telegramClient
      });
      if (started?.outcome === "started") result = "ok";
    }
  } catch {
    // Leave the widget usable and let the user retry through Telegram.
  }
  return answer(result);
}

async function handleExpenseEditorCallback({ callback, parsed, repository, token, miniAppUrl, telegramClient, language, user, telegramUserId, now }) {
  if (parsed.quickCategory && !callback.message?.message_id) {
    return answerCallback(token, callback.id, editorMessageForCode("expense_not_found", language), telegramClient);
  }
  if (parsed.action === "cancel") {
    if (!parsed.sessionId) {
      return answerCallback(token, callback.id, editorMessageForCode("expense_not_found", language), telegramClient);
    }
    const cancelled = await closeTelegramEditorInput({
      repository,
      telegramUserId,
      target: parsed,
      now,
      sessionId: parsed.sessionId
    });
    const target = await editorTargetForSession(repository, {
      target_type: parsed.type, target_id: parsed.id, item_index: parsed.itemIndex
    }, telegramUserId);
    const message = cancelled?.outcome === "input_in_progress"
      ? (language === "ru" ? "Изменение уже обрабатывается." : "An edit is already being processed.")
      : (language === "ru" ? "Редактирование отменено." : "Editing cancelled.");
    const keepReceipt = target?.type === "expense" && ["amount", "description"].includes(cancelled?.session?.field);
    if (cancelled?.outcome === "cancelled") {
      await deactivateTelegramEditorMessages({
        session: cancelled.session,
        fallbackChatId: callback.message.chat.id,
        fallbackMessageId: callback.message.message_id,
        includeEditor: Boolean(target) && !keepReceipt,
        token,
        telegramClient
      });
    }
    await answerCallback(token, callback.id, target && cancelled?.outcome === "cancelled" ? message : editorMessageForCode("expense_not_found", language), telegramClient);
    if (!target || cancelled?.outcome !== "cancelled" || keepReceipt) return { ok: true };
    return sendMessage(
      token,
      callback.message.chat.id,
      formatExpenseEditor(target, { language, timeZone: user?.timezone }),
      expenseEditorKeyboard(target, { language }),
      telegramClient
    );
  }
  const target = parsed.action === "multi_item_selector" ? null : await editorTargetForSession(repository, {
    target_type: parsed.type, target_id: parsed.id, item_index: parsed.itemIndex
  }, telegramUserId);
  if (parsed.action === "multi_item_selector") {
    const draft = await repository.getDraftForTelegramUser(parsed.id, telegramUserId);
    if (!draft) return answerCallback(token, callback.id, editorMessageForCode("expense_not_found", language), telegramClient);
    const keyboard = { inline_keyboard: draft.items.map((item, index) => [{ text: `${index + 1}. ${item.description}`, callback_data: `ee:d:${draft.id}:${index}:o` }]) };
    return editMessageText(token, callback.message.chat.id, callback.message.message_id, language === "ru" ? "Выбери расход для редактирования." : "Choose an expense to edit.", keyboard, telegramClient);
  }
  if (!target) {
    const closed = await repository.closeTelegramInputSessionForTarget?.(telegramUserId, {
      targetType: parsed.type,
      targetId: parsed.id,
      itemIndex: parsed.type === "draft" ? parsed.itemIndex : null
    }, now());
    await deactivateTelegramEditorMessages({
      session: closed?.session,
      fallbackChatId: callback.message.chat.id,
      fallbackMessageId: callback.message.message_id,
      includeEditor: false,
      token,
      telegramClient
    });
    return answerCallback(token, callback.id, editorMessageForCode("expense_not_found", language), telegramClient);
  }
  if (parsed.action === "receipt") {
    const { chat: { id: chatId }, message_id: messageId } = callback.message;
    await answerCallback(token, callback.id, undefined, telegramClient);
    const expense = target.expense;
    const snapshot = (await repository.dashboard(telegramUserId, now()).catch(() => null))?.snapshot;
    const options = savedExpenseReceiptOptions([expense], snapshot, language);
    const text = parsed.confirmDelete
      ? (language === "ru" ? "Удалить эту трату?" : "Delete this expense?")
      : formatSavedSummary(Number(expense.amount_base), snapshot, { language, expenses: [expense] });
    const keyboard = savedExpenseKeyboard(target.id, miniAppUrl, telegramUserId, language);
    if (options.savedExpenseReceipt) options.savedExpenseReceipt.confirmDelete = parsed.confirmDelete;
    if (parsed.confirmDelete) options.textFallbackKeyboard = { inline_keyboard: [[
      { text: language === "ru" ? "Оставить" : "Keep", callback_data: `ee:x:${target.id}:r:back` },
      { text: language === "ru" ? "Удалить" : "Delete", style: "danger", callback_data: `ee:x:${target.id}:r:delok` }
    ]] };
    return editMessageText(token, chatId, messageId, text, keyboard, telegramClient, options);
  }
  if (parsed.quickCategory) {
    const { chat: { id: chatId }, message_id: messageId } = callback.message;
    const summaryKeyboard = savedExpenseKeyboard(target.id, miniAppUrl, telegramUserId, language);
    const alreadySelected = parsed.action === "category" && target.expense.category_slug === parsed.value;
    if (parsed.action !== "category") {
      const keyboard = parsed.action === "category_menu"
        ? expenseCategoryKeyboard(target, undefined, { language, quickCategory: true })
        : summaryKeyboard;
      await answerCallback(token, callback.id, undefined, telegramClient);
      try {
        return await editMessageReplyMarkup(token, chatId, messageId, keyboard, telegramClient);
      } catch (error) {
        if (!isMessageNotModified(error)) throw error;
        return { ok: true };
      }
    }
    const changedAt = now();
    let expense = target.expense;
    if (!alreadySelected) {
      try {
        ({ item: expense } = await applySavedExpenseEditorChange({
          repository, telegramUserId, target, field: "category", value: parsed.value, now: changedAt
        }));
      } catch (error) {
        return answerCallback(token, callback.id, editorMessageForCode(error.code, language), telegramClient);
      }
    }
    const acknowledgement = alreadySelected
      ? (language === "ru" ? "Уже выбрано." : "Already selected.")
      : (language === "ru" ? "Категория изменена." : "Category updated.");
    await answerCallback(token, callback.id, acknowledgement, telegramClient).catch(() => {});
    const dashboard = await repository.dashboard(telegramUserId, changedAt).catch(() => null);
    const text = formatSavedSummary(Number(expense.amount_base), dashboard?.snapshot, { language, expenses: [expense] });
    try {
      return await editMessageText(
        token, chatId, messageId, text, summaryKeyboard, telegramClient,
        callback.message.rich_message ? savedExpenseReceiptOptions([expense], dashboard?.snapshot, language) : undefined
      );
    } catch (error) {
      if (!isMessageNotModified(error)) throw error;
      return { ok: true };
    }
  }
  const redraw = (nextTarget = target, keyboard = expenseEditorKeyboard(target, { language })) => editMessageText(
    token, callback.message.chat.id, callback.message.message_id,
    formatExpenseEditor(nextTarget, { language, timeZone: user?.timezone }), keyboard, telegramClient
  );
  if (parsed.action === "open") return redraw();
  if (parsed.action === "back") {
    const closed = await closeTelegramEditorInput({ repository, telegramUserId, target, now });
    if (closed?.outcome === "input_in_progress") {
      return answerCallback(token, callback.id, language === "ru" ? "Изменение уже обрабатывается." : "An edit is already being processed.", telegramClient);
    }
    await deactivateTelegramEditorMessages({
      session: closed.session,
      fallbackChatId: callback.message.chat.id,
      fallbackMessageId: callback.message.message_id,
      token,
      telegramClient
    });
    if (target.type === "expense") {
      const dashboard = await repository.dashboard(telegramUserId);
      return sendMessage(
        token, callback.message.chat.id,
        formatSavedSummary(Number(target.expense.amount_base), dashboard.snapshot, { language, expenses: [target.expense] }),
        savedExpenseKeyboard(target.expense.id, miniAppUrl, telegramUserId, language), telegramClient, null,
        savedExpenseReceiptOptions([target.expense], dashboard.snapshot, language)
      );
    }
    return sendMessage(
      token, callback.message.chat.id,
      await renderDraftPreview({ repository, user, items: target.draft.items, language }),
      draftKeyboard(target.draft.id, target.draft.items, miniAppUrl, telegramUserId, language), telegramClient
    );
  }
  if (parsed.action === "field") {
    const started = await startTelegramEditorTextInput({
      repository, telegramUserId, target, field: parsed.field, callback, language, now, token, telegramClient
    });
    if (started?.outcome !== "started") return answerCallback(token, callback.id, started?.outcome === "input_in_progress"
      ? (language === "ru" ? "Изменение уже обрабатывается." : "An edit is already being processed.")
      : (language === "ru" ? "Не удалось начать редактирование. Попробуй ещё раз." : "Could not start editing. Please try again."), telegramClient);
    await answerCallback(token, callback.id, language === "ru" ? "Жду текстовое значение." : "Waiting for a text value.", telegramClient);
    return { ok: true };
  }
  if (parsed.action === "category_menu") return redraw(target, expenseCategoryKeyboard(target, undefined, { language }));
  if (parsed.action === "category_page") return redraw(target, expenseCategoryKeyboard(target, undefined, { language, page: parsed.page }));
  if (parsed.action === "date_menu") return redraw(target, expenseDateKeyboard(target, language));
  if (parsed.action === "budget_menu") return redraw(target, expenseTreatmentKeyboard(target, language));
  if (parsed.action === "category" || parsed.action === "budget_impact" || (parsed.action === "date" && parsed.value !== "custom")) {
    if (parsed.action === "budget_impact" && (target.item ?? target.expense)?.budget_impact === parsed.value) {
      return answerCallback(token, callback.id, language === "ru" ? "Уже выбрано." : "Already selected.", telegramClient);
    }
    const field = parsed.action === "category" ? "category" : (parsed.action === "budget_impact" ? "budget_impact" : "spent_at");
    const value = parsed.action === "date"
      ? editorCalendarDate(now(), user?.timezone, parsed.value === "yesterday" ? -1 : 0)
      : parsed.value;
    try {
      if (parsed.type === "draft") await applyDraftEditorChange({ repository, telegramUserId, target, field, value, now: now() });
      else await applySavedExpenseEditorChange({ repository, telegramUserId, target, field, value, now: now() });
      const refreshed = await editorTargetForSession(repository, { target_type: parsed.type, target_id: parsed.id, item_index: parsed.itemIndex }, telegramUserId);
      await answerCallback(token, callback.id, language === "ru" ? "Изменено." : "Updated.", telegramClient);
      return redraw(refreshed);
    } catch (error) {
      return answerCallback(token, callback.id, editorMessageForCode(error.code ?? "expense_not_found", language), telegramClient);
    }
  }
  if (parsed.action === "date" && parsed.value === "custom") {
    const started = await startTelegramEditorTextInput({
      repository, telegramUserId, target, field: "spent_at", callback, language, now, token, telegramClient
    });
    if (started?.outcome !== "started") return answerCallback(token, callback.id, started?.outcome === "input_in_progress"
      ? (language === "ru" ? "Изменение уже обрабатывается." : "An edit is already being processed.")
      : (language === "ru" ? "Не удалось начать редактирование. Попробуй ещё раз." : "Could not start editing. Please try again."), telegramClient);
    await answerCallback(token, callback.id, language === "ru" ? "Жду текстовое значение." : "Waiting for a text value.", telegramClient);
    return { ok: true };
  }
  if (parsed.action === "delete") return redraw(target, expenseDeleteKeyboard(target, language));
  if (parsed.action === "delete_confirm" && parsed.type === "expense") {
    try {
      await repository.deleteExpenseForTelegramUser(parsed.id, telegramUserId, now());
      const closed = await closeTelegramEditorInput({ repository, telegramUserId, target, now });
      await deactivateTelegramEditorMessages({
        session: closed?.session,
        fallbackChatId: callback.message.chat.id,
        includeEditor: false,
        token,
        telegramClient
      });
      if (!parsed.receipt) {
        await answerCallback(token, callback.id, language === "ru" ? "Расход удалён." : "Expense deleted.", telegramClient);
        return editMessageText(token, callback.message.chat.id, callback.message.message_id, language === "ru" ? "Расход удалён." : "Expense deleted.", null, telegramClient);
      }
      const { chat: { id: chatId }, message_id: messageId, reply_to_message: original } = callback.message;
      await answerCallback(token, callback.id, undefined, telegramClient).catch(() => {});
      const text = botText(language, "expenseDeletedMessage");
      const replyParameters = original?.message_id == null ? null
        : { message_id: original.message_id, allow_sending_without_reply: true };
      try {
        const reply = await sendMessage(token, chatId, text, null, telegramClient, null, { replyParameters });
        const removed = await deleteMessage(token, chatId, messageId, telegramClient);
        if (removed?.ok === true) return reply;
      } catch {
        // The expense is already gone. Fall back to replacing the obsolete receipt.
      }
      return editMessageText(token, chatId, messageId, text, { inline_keyboard: [] }, telegramClient);
    } catch (error) {
      return answerCallback(token, callback.id, editorMessageForCode(error.code ?? "expense_not_found", language), telegramClient);
    }
  }
  return answerCallback(token, callback.id, language === "ru" ? "Недоступно." : "Unavailable.", telegramClient);
}

function parseExpenseEvidenceCallback(data) {
  const parts = String(data ?? "").split(":");
  if (parts[0] !== "ei" || !/^\d+$/u.test(parts[1] ?? "")) return null;
  if (["save", "review", "cancel"].includes(parts[2]) && parts.length === 3) return { importId: parts[1], action: parts[2] };
  if (/^\d+$/u.test(parts[2] ?? "") && ["accounted", "add", "edit"].includes(parts[3]) && parts.length === 4) {
    return { importId: parts[1], candidateId: parts[2], action: parts[3] };
  }
  return null;
}

function parseExpenseEvidenceSessionCallback(data) {
  const parts = String(data ?? "").split(":");
  if (parts[0] !== "es" || !/^[A-Za-z0-9-]+$/u.test(parts[1] ?? "") || parts.length !== 3) return null;
  if (!["start", "add", "finish", "save", "review", "cancel"].includes(parts[2])) return null;
  return { id: parts[1], action: parts[2] };
}

async function handleExpenseEvidenceSessionCallback({ callback, parsed, repository, expenseEvidenceSessionService, activeEvidenceSessions, token, telegramClient, language, user, telegramUserId, trace, now }) {
  const chatId = callback.message?.chat?.id;
  if (!expenseEvidenceSessionService || !user || chatId == null) {
    return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
  }
  if (parsed.action === "start") {
    const imported = await repository.getExpenseEvidenceImport?.(user.id, parsed.id);
    if (!imported) return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
    const started = await expenseEvidenceSessionService.startOrResume({ userId: user.id, chatId });
    if (!started?.id) return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
    const linked = await expenseEvidenceSessionService.linkCompletedImport({ userId: user.id, chatId, sessionId: started.id, imported: { importId: imported.id, state: "ready" } });
    if (linked?.state !== "linked") return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
    activeEvidenceSessions.set(evidenceSessionKey(user.id, chatId), {
      sessionId: started.id,
      expiresAtMs: evidenceSessionExpiry(started.expiresAt, now)
    });
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, evidenceSessionText(language, "started"), telegramClient);
      return editMessageText(token, chatId, callback.message.message_id, evidenceSessionText(language, "started"), expenseEvidenceSessionCollectingKeyboard(started.id, language), telegramClient);
    });
  }

  const active = getActiveEvidenceSession(activeEvidenceSessions, user.id, chatId, now());
  if (!active || String(active.sessionId) !== parsed.id) return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
  if (parsed.action === "add") return answerCallback(token, callback.id, evidenceSessionText(language, "awaiting_photo"), telegramClient);
  if (parsed.action === "finish") {
    const finished = await expenseEvidenceSessionService.finish({ userId: user.id, chatId, sessionId: Number(parsed.id) });
    if (finished?.state !== "ready") return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
    active.ready = true;
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, evidenceSessionText(language, "finished"), telegramClient);
      return editMessageText(token, chatId, callback.message.message_id, expenseEvidenceSessionSummary(finished.preview, language), expenseEvidenceSessionPreviewKeyboard(parsed.id, language), telegramClient);
    });
  }
  if (parsed.action === "cancel") {
    const cancelled = await expenseEvidenceSessionService.cancel({ userId: user.id, chatId, sessionId: Number(parsed.id) });
    if (cancelled?.state !== "cancelled") return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
    activeEvidenceSessions.delete(evidenceSessionKey(user.id, chatId));
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, evidenceSessionText(language, "cancelled"), telegramClient);
      return editMessageText(token, chatId, callback.message.message_id, evidenceSessionText(language, "cancelled"), { inline_keyboard: [] }, telegramClient);
    });
  }
  const candidates = await repository.getExpenseEvidenceSessionCandidates?.({ userId: user.id, sessionId: Number(parsed.id) }) ?? [];
  const unresolved = candidates.filter((candidate) => ["ready", "likely_duplicate"].includes(candidate.status));
  if (["save", "review"].includes(parsed.action)) {
    const candidate = unresolved[0];
    const imported = candidate && await repository.getExpenseEvidenceImport?.(user.id, candidate.importId);
    if (!imported) return answerCallback(token, callback.id, evidenceText(language, "complete"), telegramClient);
    const importedCandidate = imported.candidates.find((item) => String(item.id) === String(candidate.candidateId));
    return showExpenseEvidenceCandidate({ callback, imported, candidate: importedCandidate, repository, user, telegramUserId, token, telegramClient, language, trace });
  }
  return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
}

async function handleExpenseEvidenceCallback({ callback, parsed, repository, expenseEvidenceImportService, activeEvidenceSessions, token, miniAppUrl, telegramClient, language, user, telegramUserId, trace, now }) {
  if (!expenseEvidenceImportService || typeof repository.getExpenseEvidenceImport !== "function") {
    return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
  }
  const imported = await repository.getExpenseEvidenceImport(user?.id, parsed.importId);
  if (!imported) return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);

  if (parsed.action === "edit") {
    const candidate = imported.candidates.find((item) => String(item.id) === parsed.candidateId);
    if (!candidate?.draftId) return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
    const editor = parseExpenseEditorCallback(`ee:d:${candidate.draftId}:0:o`);
    return handleExpenseEditorCallback({ callback, parsed: editor, repository, token, miniAppUrl, telegramClient, language, user, telegramUserId, now });
  }

  const ready = imported.candidates.filter((candidate) => candidate.status === "ready");
  const reviewable = imported.candidates.filter((candidate) => ["ready", "likely_duplicate"].includes(candidate.status));
  if (["save", "review"].includes(parsed.action)) return showExpenseEvidenceCandidate({ callback, imported, candidate: reviewable[0], repository, user, telegramUserId, token, telegramClient, language, trace });
  if (parsed.candidateId && !imported.candidates.some((candidate) => String(candidate.id) === parsed.candidateId && ["ready", "likely_duplicate"].includes(candidate.status))) {
    return answerCallback(token, callback.id, evidenceText(language, "complete"), telegramClient);
  }

  const actions = parsed.action === "cancel"
    ? ready.map((candidate) => ({ candidateId: candidate.id, action: "cancel" }))
    : [{ candidateId: Number(parsed.candidateId), action: parsed.action === "accounted" ? "already_accounted" : "add" }];
  if (!actions.length) return answerCallback(token, callback.id, evidenceText(language, "complete"), telegramClient);
  const result = await expenseEvidenceImportService.resolveImportCandidates({ userId: user.id, importId: parsed.importId, actions });
  const terminal = result.outcomes.every((outcome) => ["saved", "already_accounted", "cancelled"].includes(outcome.state));
  const chatId = callback.message?.chat?.id;
  const activeSession = chatId == null ? null : getActiveEvidenceSession(activeEvidenceSessions, user.id, chatId, now());
  if (activeSession?.ready) {
    const sessionCandidates = await repository.getExpenseEvidenceSessionCandidates?.({ userId: user.id, sessionId: activeSession.sessionId }) ?? [];
    const nextSessionCandidate = sessionCandidates.find((candidate) => ["ready", "likely_duplicate"].includes(candidate.status));
    if (nextSessionCandidate) {
      const nextImport = await repository.getExpenseEvidenceImport(user.id, nextSessionCandidate.importId);
      const nextImportCandidate = nextImport?.candidates.find((candidate) => String(candidate.id) === String(nextSessionCandidate.candidateId));
      if (!nextImport || !nextImportCandidate) return answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
      return showExpenseEvidenceCandidate({ callback, imported: nextImport, candidate: nextImportCandidate, repository, user, telegramUserId, token, telegramClient, language, trace });
    } else {
      activeEvidenceSessions.delete(evidenceSessionKey(user.id, chatId));
    }
  }
  if (parsed.candidateId || !terminal) {
    const refreshed = await repository.getExpenseEvidenceImport(user.id, parsed.importId);
    const candidate = refreshed?.candidates.find((item) => ["ready", "likely_duplicate"].includes(item.status));
    if (candidate) return showExpenseEvidenceCandidate({ callback, imported: refreshed, candidate, repository, user, telegramUserId, token, telegramClient, language, trace });
  }
  return sendTelegramResponse(trace, async () => {
    await answerCallback(token, callback.id, evidenceText(language, "complete"), telegramClient);
    return editMessageText(token, callback.message.chat.id, callback.message.message_id, evidenceText(language, "complete"), { inline_keyboard: [] }, telegramClient);
  });
}

async function showExpenseEvidenceCandidate({ callback, imported, candidate, repository, user, telegramUserId, token, telegramClient, language, trace }) {
  if (!candidate) return answerCallback(token, callback.id, evidenceText(language, "complete"), telegramClient);
  const review = await renderExpenseEvidenceCandidateReview({ imported, candidate, repository, user, telegramUserId, language });
  if (!review) {
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, evidenceText(language, "unavailable"), telegramClient);
      return editMessageText(token, callback.message.chat.id, callback.message.message_id, evidenceText(language, "unavailable"), { inline_keyboard: [] }, telegramClient);
    });
  }
  return sendTelegramResponse(trace, async () => {
    await answerCallback(token, callback.id, evidenceText(language, "review"), telegramClient);
    return editMessageText(token, callback.message.chat.id, callback.message.message_id, review.text, review.replyMarkup, telegramClient);
  });
}

async function renderExpenseEvidenceCandidateReview({ imported, candidate, repository, user, telegramUserId, language }) {
  const draft = candidate.draftId && await repository.getDraftForTelegramUser?.(candidate.draftId, telegramUserId);
  if (!draft?.items?.length || !["pending", "inbox"].includes(draft.status)) return null;
  const preview = await renderDraftPreview({ repository, user, items: draft.items, language });
  const reason = evidenceCandidateReviewReason(candidate, language);
  return {
    text: reason ? `${reason}\n\n${preview}` : preview,
    replyMarkup: expenseEvidenceCandidateKeyboard(imported.id, candidate.id, language)
  };
}

function evidenceCandidateReviewReason(candidate, language) {
  if (!candidate?.dedupeClassification || candidate.dedupeClassification === "new") return "";
  if (candidate.dedupeClassification === "likely_duplicate") {
    return language === "ru"
      ? "⚠️ Похожий расход уже найден. Проверьте, не был ли он учтён."
      : "⚠️ A matching expense already exists. Check whether it was already accounted for.";
  }
  return language === "ru"
    ? "⚠️ Возможный дубликат. Сверьте сумму, дату и описание."
    : "⚠️ Possible duplicate. Check the amount, date, and description.";
}

function evidenceText(language, key) {
  const ru = language === "ru";
  return ({
    unavailable: ru ? "Импорт недоступен." : "This import is unavailable.",
    complete: ru ? "Импорт обработан." : "Import processed.",
    review: ru ? "Проверьте расход." : "Review this expense."
  })[key];
}

function isNonPrivateTelegramChat(chat) {
  const type = String(chat?.type ?? "").toLowerCase();
  return Boolean(type) && type !== "private";
}

export async function handleCallback({ update, repository, token, miniAppUrl, expenseEvidenceImportService, expenseEvidenceSessionService, activeEvidenceSessions, telegramClient, adminAlertService, expenseExportService, trace, now = () => new Date() }) {
  const callback = update.callback_query;
  const [action, draftId, itemIndex, value] = callback.data.split(":");
  const telegramUserId = callback.from.id;
  trace.start("user_context");
  const user = await repository.getUserByTelegramId?.(telegramUserId);
  trace.end("user_context");
  const language = user?.interface_language ?? "en";

  if (isNonPrivateTelegramChat(callback.message?.chat)) {
    return sendTelegramResponse(trace, () => answerCallback(token, callback.id, botText(language, "privateChatRequired"), telegramClient));
  }

  if (action === "pl") {
    const chatId = callback.message?.chat?.id;
    const messageId = callback.message?.message_id;
    const unavailable = () => sendTelegramResponse(trace, () => answerCallback(token, callback.id, plannedReminderText(language, "unavailable"), telegramClient));
    if (!user || callback.message?.chat?.type !== "private" || String(chatId) !== String(telegramUserId)
        || !messageId || !parsePlanLink(callback.data)) return unavailable();
    const result = await repository.linkExpenseToPlan(telegramUserId, callback.data, now());
    if (result.status === "unavailable") return unavailable();
    const title = language === "ru" ? "Платёж отмечен. Трата учтена один раз." : "Payment linked. Expense counted once.";
    await answerCallback(token, callback.id, title, telegramClient).catch(() => {});
    let snapshot;
    try {
      snapshot = (await repository.dashboard(telegramUserId, now()))?.snapshot;
    } catch {
      console.warn("[plan-link] dashboard unavailable after commit");
    }
    try {
      const reminders = await repository.listOutstandingPlannedPaymentReminders(result.planId, result.occurrenceDate);
      await repository.markPlannedPaymentReminderTerminal(result.planId, result.occurrenceDate, "paid");
      await updatePlannedPaymentReminderMessages({ token, reminders, outcome: "paid", source: "telegram", telegramClient });
    } catch {
      console.warn("[plan-link] reminder refresh unavailable after commit");
    }
    const summary = formatSavedSummary(Number(result.expense.amount_base), snapshot, { language, expenses: [result.expense] });
    return sendTelegramResponse(trace, () => safeReplacePlannedReminder({
      token, chatId, messageId, text: `${title}\n\n${summary}`,
      replyMarkup: plannedPaymentSuccessKeyboard(miniAppUrl, telegramUserId, language), telegramClient
    }));
  }

  const evidenceSessionCallback = parseExpenseEvidenceSessionCallback(callback.data);
  if (evidenceSessionCallback) {
    return handleExpenseEvidenceSessionCallback({
      callback, parsed: evidenceSessionCallback, repository, expenseEvidenceSessionService, activeEvidenceSessions,
      token, telegramClient, language, user, telegramUserId, trace, now
    });
  }

  const evidenceCallback = parseExpenseEvidenceCallback(callback.data);
  if (evidenceCallback) {
    return handleExpenseEvidenceCallback({
      callback, parsed: evidenceCallback, repository, expenseEvidenceImportService, activeEvidenceSessions, token, miniAppUrl,
      telegramClient, language, user, telegramUserId, trace, now
    });
  }

  const expenseEditorCallback = parseExpenseEditorCallback(callback.data);
  if (expenseEditorCallback) {
    return handleExpenseEditorCallback({ callback, parsed: expenseEditorCallback, repository, token, miniAppUrl, telegramClient, language, user, telegramUserId, now });
  }

  if (action === "delete_me") {
    if (draftId === "cancel") {
      await repository.cancelAccountDeletion(callback.from.id, { source: ACCOUNT_DELETION_SOURCE_TELEGRAM });
      return sendTelegramResponse(trace, async () => {
        await answerCallback(token, callback.id, botText(language, "cancelledCallback"), telegramClient);
        return editMessageText(token, callback.message.chat.id, callback.message.message_id, accountDeletionText(language, "cancelled"), null, telegramClient);
      });
    }
    if (draftId === "advance") {
      const request = await repository.advanceAccountDeletion(callback.from.id, { source: ACCOUNT_DELETION_SOURCE_TELEGRAM });
      if (!request) {
        return sendTelegramResponse(trace, async () => {
          await answerCallback(token, callback.id, accountDeletionText(language, "expiredCallback"), telegramClient);
          return editMessageText(
            token,
            callback.message.chat.id,
            callback.message.message_id,
            accountDeletionText(language, "expired"),
            null,
            telegramClient
          );
        });
      }
      return sendTelegramResponse(trace, async () => {
        await answerCallback(token, callback.id, botText(language, "savedCallback"), telegramClient);
        return editMessageText(
          token,
          callback.message.chat.id,
          callback.message.message_id,
          accountDeletionText(language, "promptDelete"),
          accountDeletionButtons(language, request.stage),
          telegramClient
        );
      });
    }
  }

  const budgetTopupCallback = parseBudgetTopupCallback(callback.data);
  if (budgetTopupCallback) {
    return handleBudgetTopupCallback({ callback, parsed: budgetTopupCallback, repository, token, miniAppUrl, telegramClient, language, user, trace, now });
  }

  const draftCallback = parseDraftCallback(callback.data);
  if (draftCallback) {
    return handleDraftCallback({ callback, parsed: draftCallback, repository, token, miniAppUrl, expenseEvidenceImportService, telegramClient, adminAlertService, language, user, trace, now });
  }

  if (action === "ppr") {
    return handlePlannedPaymentReminderCallback({
      callback,
      action: draftId,
      plannedExpenseId: Number(itemIndex),
      occurrenceDate: decodePlannedReminderDate(value),
      user,
      telegramUserId,
      language,
      repository,
      token,
      miniAppUrl,
      telegramClient,
      trace,
      now
    });
  }

  if (action === "export") {
    const period = draftId === "all" ? "all" : "month";
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, botText(language, "exportPreparingCallback"), telegramClient);
      const result = await expenseExportService.requestExport({
        telegramUserId,
        chatId: callback.message.chat.id,
        period,
        language
      });
      if (result.status === "sent") return { ok: true };
      return sendMessage(token, callback.message.chat.id, result.message, null, telegramClient);
    });
  }

  if (action === "daily_reminder") {
    return handleDailyReminderCallback({
      callback,
      action: draftId,
      user,
      telegramUserId,
      language,
      repository,
      token,
      telegramClient,
      trace,
      now
    });
  }

  if (action === "onboard_lang") {
    const selectedLanguage = ["en", "ru"].includes(draftId) ? draftId : "en";
    trace.start("db_save");
    await updateOnboardingLanguage(repository, telegramUserId, selectedLanguage);
    trace.end("db_save");
    await syncUserCommandMenuSafely({
      token,
      telegramClient,
      chatId: callback.message.chat.id,
      language: selectedLanguage,
      onboardingStep: "budget_setup"
    });
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, selectedLanguage === "ru" ? "Язык выбран" : "Language selected", telegramClient);
      return sendMessage(token, callback.message.chat.id, onboardingText(selectedLanguage, "introBudgetSetup"), null, telegramClient);
    });
  }

  if (action === "plan_confirm") {
    trace.start("db_save");
    await repository.confirmPlannedDraft(draftId, telegramUserId);
    trace.end("db_save");
    await safeRecordAppEvent(repository, user?.id, "expense_draft_confirmed", { draftType: "planned" });
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, botText(language, "savedCallback"), telegramClient);
      return sendMessage(token, callback.message.chat.id, botText(language, "plannedSaved"), appKeyboard(miniAppUrl, telegramUserId, language), telegramClient);
    });
  }

  if (action === "plan_cancel") {
    trace.start("db_save");
    await repository.cancelPlannedDraft(draftId, telegramUserId);
    trace.end("db_save");
    await safeRecordAppEvent(repository, user?.id, "expense_draft_cancelled", { draftType: "planned" });
    const chatId = callback.message.chat.id;
    const messageId = callback.message.message_id;
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, botText(language, "cancelledCallback"), telegramClient);
      if (messageId) {
        try {
          return await editMessageText(token, chatId, messageId, botText(language, "plannedCancelMessage"), { inline_keyboard: [] }, telegramClient);
        } catch (error) {
          console.error("[telegram] editing cancelled planned draft failed, falling back to new message", error.message);
        }
      }
      return sendMessage(token, chatId, botText(language, "plannedCancelMessage"), null, telegramClient);
    });
  }

  if (action === "cat") {
    trace.start("db_save");
    const draft = await repository.getDraftForTelegramUser(draftId, telegramUserId);
    const items = updateDraftItem(draft, Number(itemIndex), { category_slug: value, category_source: "user", needs_review: false, confidence: 0.9 });
    const updated = await repository.updateDraftItems(draftId, telegramUserId, items);
    trace.end("db_save");
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, botText(language, "categoryUpdatedCallback"), telegramClient);
      return sendMessage(token, callback.message.chat.id, await renderDraftPreview({ repository, user, items: updated.items, language }), draftKeyboard(updated.id, updated.items, miniAppUrl, telegramUserId, language), telegramClient);
    });
  }

  if (action === "amount") {
    trace.start("db_save");
    const draft = await repository.getDraftForTelegramUser(draftId, telegramUserId);
    const current = draft.items[Number(itemIndex)];
    const amount = Math.max(Number(current.amount) + Number(value), 1);
    const items = updateDraftItem(draft, Number(itemIndex), { amount });
    const updated = await repository.updateDraftItems(draftId, telegramUserId, items);
    trace.end("db_save");
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, botText(language, "amountUpdatedCallback"), telegramClient);
      return sendMessage(token, callback.message.chat.id, await renderDraftPreview({ repository, user, items: updated.items, language }), draftKeyboard(updated.id, updated.items, miniAppUrl, telegramUserId, language), telegramClient);
    });
  }

  if (action === "impact") {
    trace.start("db_save");
    const impact = normalizeBudgetImpact(value);
    const draft = await repository.getDraftForTelegramUser(draftId, telegramUserId);
    const items = updateDraftItem(draft, Number(itemIndex), { budget_impact: impact });
    const updated = await repository.updateDraftItems(draftId, telegramUserId, items);
    trace.end("db_save");
    const text = await renderDraftPreview({ repository, user, items: updated.items, language });
    const replyMarkup = draftKeyboard(updated.id, updated.items, miniAppUrl, telegramUserId, language);
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, language === "ru" ? "Тип обновлен" : "Type updated", telegramClient);
      if (callback.message?.message_id) {
        return editMessageText(token, callback.message.chat.id, callback.message.message_id, text, replyMarkup, telegramClient);
      }
      return sendMessage(token, callback.message.chat.id, text, replyMarkup, telegramClient);
    });
  }

  if (action === "confirm") {
    return handleConfirmDraft(trace, token, telegramClient, callback, draftId, telegramUserId, language, miniAppUrl, repository, user, adminAlertService, now, expenseEvidenceImportService);
  }

  if (action === "cancel") {
    return handleCancelDraft(trace, token, telegramClient, callback, draftId, telegramUserId, language, repository, user, now);
  }

  if (action === "inbox") {
    trace.start("db_save");
    await repository.moveDraftToInbox(draftId, telegramUserId);
    trace.end("db_save");
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, botText(language, "movedCallback"), telegramClient);
      return sendMessage(token, callback.message.chat.id, botText(language, "movedToInbox"), inboxDraftKeyboard(miniAppUrl, telegramUserId, draftId, language), telegramClient);
    });
  }

  return sendTelegramResponse(trace, async () => {
    await answerCallback(token, callback.id, botText(language, "openMiniAppCallback"), telegramClient);
      return sendMessage(token, callback.message.chat.id, botText(language, "editInMiniApp"), appKeyboard(miniAppUrl, telegramUserId, language), telegramClient);
  });
}

async function handleBudgetTopupCallback({ callback, parsed, repository, token, miniAppUrl, telegramClient, language, user, trace, now }) {
  const telegramUserId = callback.from.id;
  const chatId = callback.message?.chat?.id;
  const messageId = callback.message?.message_id;
  if (parsed.action === "cancel") {
    trace.start("db_save");
    const outcome = await repository.cancelBudgetTopupDraft(parsed.id, telegramUserId, now());
    trace.end("db_save");
    if (outcome.cancelled) {
      await safeRecordAppEvent(repository, user?.id, "budget_topup_draft_cancelled", {});
    }
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, botText(language, "cancelledCallback"), telegramClient);
      const text = botText(language, "budgetTopupCancelled");
      const replyMarkup = budgetTopupMiniAppKeyboard(miniAppUrl, telegramUserId, language);
      if (messageId) {
        try {
          return await editMessageText(token, chatId, messageId, text, replyMarkup, telegramClient);
        } catch {}
      }
      return sendMessage(token, chatId, text, replyMarkup, telegramClient);
    });
  }
  if (parsed.action === "undo") {
    trace.start("db_save");
    const result = await repository.undoBudgetTopup(parsed.id, telegramUserId, now());
    trace.end("db_save");
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, result.undone ? botText(language, "savedCallback") : botText(language, "technicalError"), telegramClient);
      const text = result.undone
        ? formatBudgetTopupUndoSuccess(result.topup, result.dashboardSnapshot, language)
        : botText(language, "budgetTopupUndoExpired");
      const replyMarkup = result.undone
        ? budgetTopupMiniAppKeyboard(miniAppUrl, telegramUserId, language)
        : { inline_keyboard: [] };
      if (messageId) {
        try {
          return await editMessageText(token, chatId, messageId, text, replyMarkup, telegramClient);
        } catch {}
      }
      return sendMessage(token, chatId, text, replyMarkup, telegramClient);
    });
  }

  trace.start("db_save");
  const result = await repository.confirmBudgetTopupDraft(parsed.id, telegramUserId, now());
  trace.end("db_save");
  if (result.outcome === "expired") {
    return sendTelegramResponse(trace, () => answerCallback(token, callback.id, botText(language, "budgetTopupExpired"), telegramClient));
  }
  if (result.outcome === "replaced_by_newer") {
    return sendTelegramResponse(trace, () => answerCallback(token, callback.id, botText(language, "budgetTopupReplacedByNewer"), telegramClient));
  }
  if (result.outcome === "wrong_month") {
    return sendTelegramResponse(trace, () => answerCallback(token, callback.id, botText(language, "budgetTopupWrongMonth"), telegramClient));
  }
  if (!result.alreadySaved) {
    await safeRecordAppEvent(repository, user?.id, "budget_topup_draft_confirmed", {
      kind: result.topup?.kind,
      currency: result.topup?.currency_original,
      amountBase: Number(result.topup?.amount_base ?? 0)
    });
  }
  return sendTelegramResponse(trace, async () => {
    await answerCallback(token, callback.id, result.alreadySaved ? botText(language, "alreadySavedCallback") : botText(language, "savedCallback"), telegramClient);
    const text = formatBudgetTopupSuccess(result.topup, result.dashboardSnapshot, language);
    const replyMarkup = budgetTopupSuccessKeyboard(result.topup.id, miniAppUrl, telegramUserId, language);
    if (messageId) {
      try {
        return await editMessageText(token, chatId, messageId, text, replyMarkup, telegramClient);
      } catch {}
    }
    return sendMessage(token, chatId, text, replyMarkup, telegramClient);
  });
}

async function handleDraftCallback({ callback, parsed, repository, token, miniAppUrl, expenseEvidenceImportService, telegramClient, adminAlertService, language, user, trace, now }) {
  const telegramUserId = callback.from.id;
  if (parsed.action === "confirm") {
    return handleConfirmDraft(trace, token, telegramClient, callback, parsed.draftId, telegramUserId, language, miniAppUrl, repository, user, adminAlertService, now, expenseEvidenceImportService);
  }
  if (parsed.action === "cancel") {
    return handleCancelDraft(trace, token, telegramClient, callback, parsed.draftId, telegramUserId, language, repository, user, now);
  }
  if (parsed.action === "review") {
    trace.start("db_save");
    await repository.moveDraftToInbox(parsed.draftId, telegramUserId);
    trace.end("db_save");
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, botText(language, "movedCallback"), telegramClient);
      return sendMessage(token, callback.message.chat.id, botText(language, "movedToInbox"), inboxDraftKeyboard(miniAppUrl, telegramUserId, parsed.draftId, language), telegramClient);
    });
  }
  if (parsed.action === "type" || parsed.action === "category" || parsed.action === "currency") {
    const draft = await repository.getDraftForTelegramUser(parsed.draftId, telegramUserId);
    let items;
    let toast;
    if (parsed.action === "type") {
      const impact = parsed.value === "l" ? "large_oneoff" : "regular";
      if (draft?.items?.[0]?.budget_impact === impact) {
        return sendTelegramResponse(trace, () => answerCallback(
          token, callback.id, language === "ru" ? "Уже выбрано." : "Already selected.", telegramClient
        ));
      }
      items = updateDraftItem(draft, 0, { budget_impact: impact });
      toast = language === "ru" ? "Тип обновлен" : "Type updated";
    } else if (parsed.action === "category") {
      const slug = categorySlugFromCode(parsed.value);
      if (!slug) return sendTelegramResponse(trace, () => answerCallback(token, callback.id, botText(language, "technicalError"), telegramClient));
      items = updateDraftItem(draft, 0, { category_slug: slug, category_source: "user", needs_review: false, confidence: 0.9 });
      toast = botText(language, "categoryUpdatedCallback");
    } else {
      const index = Number(parsed.itemIndex);
      const item = draft?.items?.[index];
      if (!item || item.review_reason !== "currency_ambiguous" || item.currency != null || !item.currency_candidates?.includes(parsed.value)) {
        return sendTelegramResponse(trace, () => answerCallback(token, callback.id, botText(language, "technicalError"), telegramClient));
      }
      items = updateDraftItem(draft, index, {
        currency: parsed.value,
        currency_candidates: undefined,
        review_reason: undefined
      });
      toast = language === "ru" ? "Валюта выбрана" : "Currency selected";
    }
    const updated = await repository.updateDraftItems(parsed.draftId, telegramUserId, items);
    return redrawDraft(trace, token, telegramClient, callback, updated, language, miniAppUrl, telegramUserId, repository, user, toast);
  }
}

async function redrawDraft(trace, token, telegramClient, callback, updated, language, miniAppUrl, telegramUserId, repository, user, toast) {
  const text = await renderDraftPreview({ repository, user, items: updated.items, language });
  const replyMarkup = draftKeyboard(updated.id, updated.items, miniAppUrl, telegramUserId, language);
  return sendTelegramResponse(trace, async () => {
    await answerCallback(token, callback.id, toast, telegramClient).catch(() => {});
    if (callback.message?.message_id) {
      return editMessageText(token, callback.message.chat.id, callback.message.message_id, text, replyMarkup, telegramClient);
    }
    return sendMessage(token, callback.message.chat.id, text, replyMarkup, telegramClient);
  });
}

async function handleConfirmDraft(trace, token, telegramClient, callback, draftId, telegramUserId, language, miniAppUrl, repository, user, adminAlertService, now, expenseEvidenceImportService) {
  const startedAt = performance.now();
  const chatId = callback.message?.chat?.id;
  const messageId = callback.message?.message_id;
  let callbackAckSucceeded = false;
  let callbackAckMs = null;
  const callbackAckStartedAt = performance.now();
  const callbackAckPromise = answerCallback(token, callback.id, botText(language, "draftSavingCallback"), telegramClient, { requestTimeoutMs: 2_000 })
    .then(() => { callbackAckSucceeded = true; })
    .catch((error) => console.error("[telegram] confirming draft callback acknowledgement failed", error.message))
    .finally(() => { callbackAckMs = elapsedSince(callbackAckStartedAt); });

  trace.start("db_save");
  let result;
  let outcome;
  let persistenceError = null;
  const dbSaveStartedAt = performance.now();
  let dbSaveMs = null;
  try {
    result = await repository.confirmDraftWithExplicitAcceptance(draftId, telegramUserId, { planLinkAt: now() });
    dbSaveMs = elapsedSince(dbSaveStartedAt);
    outcome = result.alreadySaved ? "already_saved" : "success";
    trace.end("db_save");
  } catch (error) {
    dbSaveMs = elapsedSince(dbSaveStartedAt);
    trace.end("db_save", {}, false, error);
    if (error instanceof DraftCanceledError) outcome = "cancelled";
    else if (error instanceof CategoryRequiredError) outcome = "category_required";
    else if (error?.code === "expense_source_month_closed") outcome = "closed_month";
    else if (error?.code === "expense_invalid_amount") outcome = "invalid_amount";
    else if (error?.code === "expense_invalid_currency") outcome = "invalid_currency";
    else if (error?.code === "expense_invalid_date") outcome = "invalid_date";
    else if (error?.code === "expense_future_date") outcome = "future_date";
    else if (error?.code === "expense_operation_not_supported") outcome = "unsupported_operation";
    else {
      outcome = "failed";
      persistenceError = error;
      console.error("[telegram] saving draft failed", error.message);
    }
  }

  const expenses = Array.isArray(result?.expenses) ? result.expenses : [];
  const successfulSave = outcome === "success" || outcome === "already_saved";
  let summaryBuildMs = null;
  let text;
  let replyMarkup;
  let receiptOptions = {};
  if (successfulSave) {
    const evidenceCandidate = await expenseEvidenceImportService?.getActiveCandidateForDraft?.({ userId: user?.id, draftId });
    if (evidenceCandidate && !result.alreadySaved) {
      await expenseEvidenceImportService.markCandidateSavedAfterDraftConfirmation({ userId: user.id, draftId });
      const imported = await repository.getExpenseEvidenceImport?.(user.id, evidenceCandidate.importId);
      const nextCandidate = imported?.candidates.find((candidate) => ["ready", "likely_duplicate"].includes(candidate.status));
      if (nextCandidate) {
        const review = await renderExpenseEvidenceCandidateReview({ imported, candidate: nextCandidate, repository, user, telegramUserId, language });
        text = review?.text ?? evidenceText(language, "unavailable");
        replyMarkup = review?.replyMarkup ?? { inline_keyboard: [] };
      } else {
        text = evidenceText(language, "complete");
        replyMarkup = { inline_keyboard: [] };
      }
    }
    if (!text) {
      const summaryStartedAt = performance.now();
      ({ text, replyMarkup, ...receiptOptions } = savedCaptureResult(result, miniAppUrl, telegramUserId, language));
      summaryBuildMs = elapsedSince(summaryStartedAt);
    }
  } else if (outcome === "cancelled") {
    text = botText(language, "draftCanceledMessage");
    replyMarkup = { inline_keyboard: [] };
  } else {
    const errorTextKeys = {
      category_required: "chooseCategoryAlert",
      closed_month: "draftClosedMonth",
      invalid_amount: "draftInvalidAmount",
      invalid_currency: "draftInvalidCurrency",
      invalid_date: "draftInvalidDate",
      future_date: "draftFutureDate",
      unsupported_operation: "draftUnsupportedOperation"
    };
    text = botText(language, errorTextKeys[outcome] ?? "draftSaveFailed");
  }

  const terminal = await sendConfirmDraftTerminalResponse({
    trace, outcome, token, telegramClient, chatId, messageId, text, replyMarkup,
    sourceMessageId: callback.message?.reply_to_message?.message_id, ...receiptOptions
  });
  const userResultMs = elapsedSince(startedAt);
  await callbackAckPromise;

  let cleanupMs = null;
  const backgroundTasks = [];
  if (outcome === "failed" && persistenceError) {
    backgroundTasks.push(safeNotifyAdminError(adminAlertService, persistenceError, {
      source: "telegram", route: "telegram_confirm", stage: "db_save", userId: user?.id
    }));
  }
  if (terminal.telegramUpdateMode === "failed" && terminal.error) {
    backgroundTasks.push(safeNotifyAdminError(adminAlertService, terminal.error, {
      source: "telegram", route: "telegram_confirm", stage: "telegram_update", userId: user?.id
    }));
  }
  if (outcome === "success" && !result.alreadySaved) {
    backgroundTasks.push(
      safeRecordAppEvent(repository, user?.id, "expense_draft_confirmed", { draftType: "regular" }),
      ...expenses.map(() => safeRecordAppEvent(repository, user?.id, "expense_saved", { draftType: "regular" }))
    );
  }
  if (successfulSave || outcome === "cancelled") {
    const cleanupStartedAt = performance.now();
    backgroundTasks.push(safeConfirmDraftCleanup({
      repository, telegramUserId, draftId, now, chatId, messageId,
      clearOriginalDraftKeyboard: terminal.clearOriginalDraftKeyboard,
      token, telegramClient
    }).finally(() => {
      cleanupMs = elapsedSince(cleanupStartedAt);
    }));
  }
  await Promise.allSettled(backgroundTasks);

  const totalMs = elapsedSince(startedAt);
  await safeRecordAppEvent(repository, null, "draft_confirm_processing_completed", {
    outcome,
    callbackAckMs,
    callbackAckSucceeded,
    dbSaveMs,
    summaryBuildMs,
    telegramUpdateMs: terminal.telegramUpdateMs,
    telegramUpdateSucceeded: terminal.telegramUpdateSucceeded,
    telegramUpdateMode: terminal.telegramUpdateMode,
    userResultMs,
    cleanupMs,
    totalMs,
    expenseCount: successfulSave ? expenses.length : 0,
    source: "telegram"
  });
  return { ok: true };
}

async function sendConfirmDraftTerminalResponse({ trace, outcome, token, telegramClient, chatId, messageId, sourceMessageId, text, replyMarkup, savedExpenseReceipt }) {
  const startedAt = performance.now();
  const keepDraftActive = !["success", "already_saved", "cancelled"].includes(outcome);
  let telegramUpdateMode = keepDraftActive ? "send" : "edit";
  let telegramUpdateSucceeded = false;
  let terminalError = null;
  try {
    await sendTelegramResponse(trace, async () => {
      if (keepDraftActive) {
        await sendMessage(token, chatId, text, null, telegramClient);
        return;
      }
      if (savedExpenseReceipt) {
        const replyParameters = sourceMessageId ? { message_id: sourceMessageId, allow_sending_without_reply: true } : null;
        const widget = await trySendSavedExpenseWidget({ token, telegramClient, chatId, replyMarkup, options: { savedExpenseReceipt, replyParameters } });
        if (widget) {
          telegramUpdateMode = "widget";
          if (messageId) await deactivateTelegramEditorMessages({
            fallbackChatId: chatId, fallbackMessageId: messageId, token, telegramClient
          });
          return;
        }
      }
      if (messageId) {
        try {
          await editMessageText(token, chatId, messageId, text, replyMarkup, telegramClient);
          return;
        } catch (error) {
          console.error("[telegram] editing terminal draft confirmation failed, falling back to new message", error.message);
        }
      }
      telegramUpdateMode = "fallback_send";
      await sendMessage(token, chatId, text, replyMarkup, telegramClient);
    });
    telegramUpdateSucceeded = true;
  } catch (error) {
    telegramUpdateMode = "failed";
    terminalError = error;
    console.error("[telegram] terminal draft confirmation delivery failed", error.message);
  }
  return {
    telegramUpdateMs: elapsedSince(startedAt),
    telegramUpdateSucceeded,
    telegramUpdateMode,
    error: terminalError,
    clearOriginalDraftKeyboard: telegramUpdateSucceeded && telegramUpdateMode === "fallback_send" && Boolean(messageId)
  };
}

async function safeConfirmDraftCleanup({ repository, telegramUserId, draftId, now, chatId, messageId, clearOriginalDraftKeyboard, token, telegramClient }) {
  try {
    const closed = await closeTelegramEditorInput({
      repository,
      telegramUserId,
      target: { type: "draft", id: Number(draftId), itemIndex: undefined },
      now
    });
    await deactivateTelegramEditorMessages({
      session: closed?.session,
      fallbackChatId: chatId,
      includeEditor: false,
      token,
      telegramClient
    });
    if (clearOriginalDraftKeyboard) {
      await editMessageReplyMarkup(token, chatId, messageId, { inline_keyboard: [] }, telegramClient)
        .catch((error) => console.error("[telegram] old draft keyboard cleanup failed", error.message));
    }
  } catch (error) {
    console.error("[telegram] confirmed draft editor cleanup failed", error.message);
  }
}

async function handleCancelDraft(trace, token, telegramClient, callback, draftId, telegramUserId, language, repository, user, now) {
  const chatId = callback.message?.chat?.id;
  const messageId = callback.message?.message_id;
  const sourceMessageId = callback.message?.reply_to_message?.message_id;
  trace.start("db_save");
  const outcome = await repository.cancelDraft(draftId, telegramUserId);
  trace.end("db_save");
  if (!outcome.canceled) {
    const reasonKey = outcome.reason === "already_confirmed" ? "alreadySavedCallback"
      : outcome.reason === "already_cancelled" ? "draftCanceledAlert"
      : "technicalError";
    return sendTelegramResponse(trace, () => answerCallback(token, callback.id, botText(language, reasonKey), telegramClient));
  }
  await safeRecordAppEvent(repository, user?.id, "expense_draft_cancelled", { draftType: "regular" });
  const closed = await closeTelegramEditorInput({
    repository,
    telegramUserId,
    target: { type: "draft", id: Number(draftId), itemIndex: undefined },
    now
  });
  await deactivateTelegramEditorMessages({
    session: closed?.session,
    fallbackChatId: chatId,
    includeEditor: false,
    token,
    telegramClient
  });
  return sendTelegramResponse(trace, async () => {
    await answerCallback(token, callback.id, botText(language, "cancelledCallback"), telegramClient);
    const text = botText(language, "draftCanceledMessage");
    if (messageId) {
      try {
        return await editMessageText(token, chatId, messageId, text, { inline_keyboard: [] }, telegramClient);
      } catch (error) {
        console.error("[telegram] editing cancelled draft failed, falling back to new message", error.message);
        await editMessageReplyMarkup(token, chatId, messageId, { inline_keyboard: [] }, telegramClient)
          .catch((markupError) => console.error("[telegram] could not clear old draft keyboard", markupError.message));
      }
    }
    const replyParameters = sourceMessageId == null ? null : {
      message_id: sourceMessageId,
      allow_sending_without_reply: true
    };
    try {
      return await sendMessage(
        token,
        chatId,
        text,
        { inline_keyboard: [] },
        telegramClient,
        null,
        { replyParameters, retryPlainText: false }
      );
    } catch (error) {
      if (!replyParameters) throw error;
      console.error("[telegram] replying with cancelled draft failed, falling back without reply", error.message);
      return sendMessage(token, chatId, text, { inline_keyboard: [] }, telegramClient);
    }
  });
}

async function handleDailyReminderCallback({ callback, action, user, telegramUserId, language, repository, token, telegramClient, trace, now }) {
  const chatId = callback.message.chat.id;
  const messageId = callback.message.message_id;
  const normalized = normalizeTimeZone(user?.timezone);
  const timezoneUsed = normalized.timeZone;
  const localDate = timezoneLocalDateKey(now(), timezoneUsed);

  if (action === "add") {
    trace.start("db_save");
    await repository.recordAppEvent?.(user?.id ?? null, "daily_reminder_clicked_add", {
      local_date: localDate,
      clicked_at: now().toISOString()
    });
    trace.end("db_save");
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, language === "ru" ? "Напиши расход" : "Send an expense", telegramClient);
      return sendMessage(token, chatId, dailyReminderText(language, "addHint"), null, telegramClient);
    });
  }

  if (action === "no_spending") {
    trace.start("db_save");
    await repository.createNoSpendingMark?.(user.id, localDate, timezoneUsed);
    await repository.recordAppEvent?.(user.id, "daily_reminder_clicked_no_spending", {
      local_date: localDate,
      clicked_at: now().toISOString()
    });
    trace.end("db_save");
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, language === "ru" ? "Отмечено" : "Marked", telegramClient);
      return editMessageText(token, chatId, messageId, dailyReminderText(language, "noSpendingDone"), { inline_keyboard: [] }, telegramClient);
    });
  }

  if (action === "disable") {
    trace.start("db_save");
    await repository.setDailyEntryReminderEnabled?.(telegramUserId, false);
    await repository.recordAppEvent?.(user.id, "daily_reminder_disabled", {
      local_date: localDate,
      clicked_at: now().toISOString()
    });
    trace.end("db_save");
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, language === "ru" ? "Отключено" : "Disabled", telegramClient);
      return editMessageText(token, chatId, messageId, dailyReminderText(language, "disabledDone"), { inline_keyboard: [] }, telegramClient);
    });
  }

  return sendTelegramResponse(trace, async () => {
    await answerCallback(token, callback.id, botText(language, "openMiniAppCallback"), telegramClient);
    return sendMessage(token, chatId, botText(language, "editInMiniApp"), null, telegramClient);
  });
}

async function handlePlannedPaymentReminderCallback({
  callback,
  action,
  plannedExpenseId,
  occurrenceDate,
  user,
  telegramUserId,
  language,
  repository,
  token,
  miniAppUrl,
  telegramClient,
  trace,
  now
}) {
  const chatId = callback.message.chat.id;
  const messageId = callback.message.message_id;
  const context = occurrenceDate
    ? await repository.getPlannedPaymentReminderForTelegramUser?.(
      plannedExpenseId,
      telegramUserId,
      occurrenceDate
    )
    : null;
  if (!context) {
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, plannedReminderText(language, "unavailable"), telegramClient);
      return editMessageText(
        token,
        chatId,
        messageId,
        plannedReminderText(language, "unavailable"),
        { inline_keyboard: [] },
        telegramClient
      );
    });
  }

  if (action === "p") {
    await answerCallback(token, callback.id, plannedReminderText(language, "saving"), telegramClient)
      .catch((error) => console.error("[planned-reminder] callback acknowledgement failed", error.message));
    let expense;
    try {
      expense = await repository.payPlannedExpenseForTelegramUser(
        plannedExpenseId,
        telegramUserId,
        now(),
        { occurrenceDate }
      );
    } catch (error) {
      const terminalKey = error.code === "already_paid"
        ? "alreadyPaid"
        : ["invalid_occurrence", "future_occurrence"].includes(error.code)
          ? "invalidOccurrence"
          : "unavailable";
      if (error.code !== "already_paid" && !["invalid_occurrence", "future_occurrence", "not_found"].includes(error.code)) {
        throw error;
      }
      if (error.code === "already_paid") {
        await repository.markPlannedPaymentReminderTerminal?.(plannedExpenseId, occurrenceDate, "paid");
      }
      return safeReplacePlannedReminder({
        token,
        chatId,
        messageId,
        text: plannedReminderText(language, terminalKey),
        replyMarkup: { inline_keyboard: [] },
        telegramClient
      });
    }

    let dashboardSnapshot = null;
    try {
      dashboardSnapshot = (await repository.dashboard(telegramUserId, now()))?.snapshot ?? null;
    } catch (error) {
      console.warn("[planned-reminder] dashboard summary unavailable after commit", {
        plannedExpenseId,
        occurrenceDate,
        message: error?.message
      });
    }
    const text = formatSavedSummary(Number(expense.amount_base), dashboardSnapshot, {
      language,
      expenses: [expense]
    });
    await repository.markPlannedPaymentReminderTerminal?.(plannedExpenseId, occurrenceDate, "paid");
    await safeRecordAppEvent(repository, user?.id, "planned_payment_reminder_paid_clicked", {
      local_date: occurrenceDate,
      recurrence: context.recurrence,
      source: "telegram",
      outcome: "paid"
    });
    return safeReplacePlannedReminder({
      token,
      chatId,
      messageId,
      text,
      replyMarkup: plannedPaymentSuccessKeyboard(miniAppUrl, telegramUserId, language),
      telegramClient
    });
  }

  if (action === "s") {
    const timezoneUsed = normalizeTimeZone(user?.timezone ?? context.timezone).timeZone;
    const nextReminderLocalDate = nextDateKey(timezoneLocalDateKey(now(), timezoneUsed));
    const snoozed = await repository.snoozePlannedPaymentReminderForTelegramUser?.(
      plannedExpenseId,
      telegramUserId,
      occurrenceDate,
      nextReminderLocalDate,
      timezoneUsed
    );
    await safeRecordAppEvent(repository, user?.id, "planned_payment_reminder_snoozed", {
      local_date: occurrenceDate,
      recurrence: context.recurrence,
      source: "telegram",
      outcome: snoozed ? "snoozed" : "stale"
    });
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, plannedReminderText(language, "snoozedToast"), telegramClient);
      return editMessageText(
        token,
        chatId,
        messageId,
        plannedReminderText(language, snoozed ? "snoozed" : "unavailable"),
        { inline_keyboard: [] },
        telegramClient
      );
    });
  }

  if (action === "d") {
    await safeRecordAppEvent(repository, user?.id, "planned_payment_reminder_disable_started", {
      local_date: occurrenceDate,
      recurrence: context.recurrence,
      source: "telegram"
    });
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, plannedReminderText(language, "confirmDisableToast"), telegramClient);
      return editMessageText(
        token,
        chatId,
        messageId,
        plannedDisableConfirmationText(language, context.description),
        plannedPaymentDisableConfirmationKeyboard(plannedExpenseId, occurrenceDate, language),
        telegramClient
      );
    });
  }

  if (action === "c") {
    const timezoneUsed = normalizeTimeZone(user?.timezone ?? context.timezone).timeZone;
    const sentLocalDate = String(
      context.last_sent_local_date ?? timezoneLocalDateKey(now(), timezoneUsed)
    ).slice(0, 10);
    const deliveryReason = occurrenceDate === sentLocalDate ? "due_today" : "snoozed";
    return sendTelegramResponse(trace, async () => {
      await answerCallback(token, callback.id, plannedReminderText(language, "cancelled"), telegramClient);
      return editMessageText(
        token,
        chatId,
        messageId,
        formatPlannedPaymentReminder(context, language, {
          occurrenceDate,
          localDate: sentLocalDate,
          deliveryReason
        }),
        plannedPaymentReminderKeyboard(plannedExpenseId, occurrenceDate, miniAppUrl, telegramUserId, language),
        telegramClient
      );
    });
  }

  if (action === "y") {
    await answerCallback(token, callback.id, plannedReminderText(language, "disabling"), telegramClient);
    const disabled = await repository.deactivatePlannedExpense(telegramUserId, plannedExpenseId, now());
    if (!disabled) {
      return safeReplacePlannedReminder({
        token,
        chatId,
        messageId,
        text: plannedReminderText(language, "unavailable"),
        replyMarkup: { inline_keyboard: [] },
        telegramClient
      });
    }
    const outstanding = await repository.listOutstandingPlannedPaymentReminders(plannedExpenseId);
    if (!outstanding.some((reminder) =>
      Number(reminder.tg_chat_id) === Number(chatId)
      && Number(reminder.tg_message_id) === Number(messageId))) {
      outstanding.push({
        ...context,
        tg_chat_id: chatId,
        tg_message_id: messageId,
        interface_language: language
      });
    }
    await updatePlannedPaymentReminderMessages({
      token,
      reminders: outstanding,
      outcome: "disabled",
      source: "telegram",
      telegramClient
    });
    await repository.markAllPlannedPaymentRemindersTerminal(plannedExpenseId, "disabled");
    await safeRecordAppEvent(repository, user?.id, "planned_payment_reminder_disabled", {
      local_date: occurrenceDate,
      recurrence: context.recurrence,
      source: "telegram",
      outcome: "disabled"
    });
    return { ok: true };
  }

  return answerCallback(token, callback.id, plannedReminderText(language, "unavailable"), telegramClient);
}

function decodePlannedReminderDate(value) {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(String(value ?? ""));
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function nextDateKey(value) {
  const [year, month, day] = String(value).split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return next.toISOString().slice(0, 10);
}

function plannedDisableConfirmationText(language, description) {
  const safeDescription = escapeTelegramHtml(description);
  return language === "ru"
    ? `Отключить плановую оплату «${safeDescription}»?\n\nБудущие неоплаченные вхождения исчезнут из плана. Уже оплаченные расходы сохранятся. Сегодняшний уже зафиксированный дневной лимит не изменится.`
    : `Disable planned payment “${safeDescription}”?\n\nFuture unpaid occurrences will leave the plan. Paid expenses will remain. Today’s fixed daily limit will not change.`;
}

function plannedReminderText(language, key) {
  const messages = language === "ru"
    ? {
      saving: "Сохраняю…",
      alreadyPaid: "Эта оплата уже отмечена.",
      invalidOccurrence: "Эту плановую оплату сейчас нельзя отметить.",
      unavailable: "Эта плановая оплата больше недоступна.",
      snoozedToast: "Напомню завтра",
      snoozed: "⏰ Напомню завтра вечером.",
      confirmDisableToast: "Нужно подтверждение",
      cancelled: "Отменено",
      disabling: "Отключаю…",
      disabled: "🔕 Плановая оплата отключена."
    }
    : {
      saving: "Saving…",
      alreadyPaid: "This payment is already marked as paid.",
      invalidOccurrence: "This planned payment cannot be marked now.",
      unavailable: "This planned payment is no longer available.",
      snoozedToast: "I’ll remind you tomorrow",
      snoozed: "⏰ I’ll remind you tomorrow evening.",
      confirmDisableToast: "Confirmation required",
      cancelled: "Cancelled",
      disabling: "Disabling…",
      disabled: "🔕 Planned payment disabled."
    };
  return messages[key] ?? messages.unavailable;
}

async function safeReplacePlannedReminder({ token, chatId, messageId, text, replyMarkup, telegramClient }) {
  try {
    return await editMessageText(token, chatId, messageId, text, replyMarkup, telegramClient);
  } catch (error) {
    console.error("[planned-reminder] message edit failed after commit", error.message);
    return sendMessage(token, chatId, text, replyMarkup, telegramClient);
  }
}

function dailyReminderText(language, key) {
  const ru = language === "ru";
  const messages = {
    addHint: ru
      ? "Напиши трату текстом или голосом — я добавлю."
      : "Send an expense by text or voice — I’ll add it.",
    noSpendingDone: ru
      ? "Отлично, отметил день без трат ✅"
      : "Done — marked today as no spending ✅",
    disabledDone: ru
      ? "Окей, больше не буду напоминать вечером."
      : "Okay, I won’t send evening reminders anymore."
  };
  return messages[key];
}

async function updateOnboardingLanguage(repository, telegramUserId, language) {
  if (repository.updateOnboardingLanguage) {
    return repository.updateOnboardingLanguage(telegramUserId, language);
  }
  await repository.updateUserSettings?.(telegramUserId, {
    monthlyBudgetAmount: 45000,
    baseCurrency: "THB",
    displayCurrency: "USD",
    usdThbRate: 32.65,
    weeklyBudgetAmount: null,
    interfaceLanguage: language,
    onboardingStep: "budget_setup"
  });
  await repository.setOnboardingStep?.(telegramUserId, "budget_setup");
  await repository.updateOnboardingData?.(telegramUserId, {});
  return null;
}

async function syncUserCommandMenuSafely({ token, telegramClient, chatId, language, onboardingStep }) {
  if (telegramClient && typeof telegramClient.setMyCommands !== "function") return;
  try {
    await syncTelegramUserCommandMenu({
      token,
      telegramClient,
      chatId,
      language,
      onboardingStep
    });
  } catch (error) {
    console.warn("[telegram] user command menu sync failed", error.message);
  }
}

function updateDraftItem(draft, index, patch) {
  if (!draft?.items?.[index]) throw new Error("Draft item not found");
  return draft.items.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item);
}

function normalizeBudgetImpact(value) {
  return ["regular", "planned", "large_oneoff"].includes(value) ? value : "regular";
}

export async function sendWeeklyReports({ repository, token, miniAppUrl, now = new Date() }) {
  const reportKey = localDateKey(now);
  const users = await repository.listUsersPendingWeeklyReport(reportKey);
  for (const user of users) {
    const dashboard = await repository.dashboard(Number(user.telegram_user_id), now);
    if (!dashboard) continue;
    await sendMessage(
      token,
      Number(user.telegram_user_id),
      formatWeeklyReport(dashboard, { language: user.interface_language ?? "en" }),
      appKeyboard(miniAppUrl, Number(user.telegram_user_id), user.interface_language ?? "en")
    );
    await repository.markWeeklyReportSent(user.id, reportKey);
  }
}

export function shouldSendWeeklyReport(now = new Date()) {
  const weekday = timezoneLocalWeekday(now);
  const hour = timezoneLocalHour(now);
  return weekday === 0 && hour >= 20;
}

function localDateKey(now) {
  return timezoneLocalDateKey(now);
}

async function sendTelegramResponse(trace, fn) {
  trace.start("telegram_response");
  try {
    const result = await fn();
    trace.end("telegram_response");
    return result;
  } catch (error) {
    trace.end("telegram_response", {}, false, error);
    throw error;
  }
}

let logMessageIdSequence = 0;
function nextLogMessageId() {
  logMessageIdSequence += 1;
  return logMessageIdSequence;
}

async function sendMessage(token, chatId, text, replyMarkup, telegramClient, plainTextFallback = null, options = {}) {
  const { replyParameters = null, retryPlainText = true, signal = null, requestTimeoutMs = 15_000 } = options;
  if (options.savedExpenseReceipt) {
    const widget = await trySendSavedExpenseWidget({ token, telegramClient, chatId, replyMarkup, options });
    if (widget) return widget;
  }
  const clientMessage = {
    chatId,
    text,
    replyMarkup,
    ...(replyParameters ? { replyParameters } : {}),
    ...(signal ? { signal } : {})
  };
  if (telegramClient) {
    try {
      return await telegramClient.sendMessage(clientMessage);
    } catch (error) {
      if (!retryPlainText || !shouldRetryPlainText(error)) throw error;
      return telegramClient.sendMessage({
        ...clientMessage,
        text: plainTextFallback ?? stripTelegramHtml(text)
      });
    }
  }
  if (!token) {
    const logMessageId = nextLogMessageId();
    console.log("[telegram:sendMessage]", { chatId, text, replyMarkup });
    return { ok: true, result: { message_id: logMessageId } };
  }
  const body = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    reply_parameters: replyParameters,
    reply_markup: replyMarkup
  };
  try {
    return await telegramRequest(token, "sendMessage", body, { signal, requestTimeoutMs });
  } catch (error) {
    if (!retryPlainText || !shouldRetryPlainText(error)) throw error;
    console.error("[telegram] sendMessage HTML rejected, retrying plain text", error.message);
    return telegramRequest(token, "sendMessage", {
      ...body,
      text: plainTextFallback ?? stripTelegramHtml(text),
      parse_mode: undefined
    }, { signal, requestTimeoutMs });
  }
}

export async function sendTelegramMessage({ token, chatId, text, replyMarkup = null, replyParameters = null, telegramClient = null, signal = null, requestTimeoutMs = 15_000, savedExpenseReceipt }) {
  return sendMessage(token, chatId, text, replyMarkup, telegramClient, null, { replyParameters, signal, requestTimeoutMs, savedExpenseReceipt });
}

export async function sendTelegramDocument({ token, telegramClient = null, chatId, filename, content, contentType, caption = null }) {
  if (telegramClient?.sendDocument) {
    return telegramClient.sendDocument({ chatId, filename, content, contentType, caption });
  }
  if (!token) {
    console.log("[telegram:sendDocument]", {
      chatId,
      filename,
      contentType,
      caption,
      bytes: Buffer.isBuffer(content) ? content.length : Buffer.byteLength(String(content ?? ""))
    });
    return { ok: true };
  }
  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (caption) form.set("caption", caption);
  const fileContent = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ""), "utf8");
  form.set("document", new Blob([fileContent], { type: contentType ?? "text/csv; charset=utf-8" }), filename);
  return telegramRequest(token, "sendDocument", form);
}

export async function updateDraftMessageToSaved({ token, draft, text, replyMarkup, telegramClient, savedExpenseReceipt }) {
  const chatId = draft?.tg_chat_id;
  const messageId = draft?.tg_message_id;
  if (!chatId || !messageId) {
    console.log("[telegram] no stored message reference for draft", draft?.id);
    return;
  }
  try {
    await editMessageText(token, chatId, messageId, text, replyMarkup, telegramClient, { savedExpenseReceipt });
  } catch (error) {
    if (isMessageNotModified(error)) return;
    console.error("[telegram] update draft message to saved failed; sending fallback", error.message);
    try { await sendMessage(token, chatId, text, replyMarkup, telegramClient); }
    catch (sendError) { console.error("[telegram] fallback saved message failed", sendError.message); }
    try { await editMessageReplyMarkup(token, chatId, messageId, { inline_keyboard: [] }, telegramClient); }
    catch (markupError) { console.error("[telegram] could not clear old draft keyboard", markupError.message); }
  }
}

export async function updateTelegramMessageAfterExpenseDelete({ token, draft, remainingExpenses, dashboardSnapshot, language, miniAppUrl, telegramUserId, telegramClient }) {
  const replyMarkup = savedSummaryKeyboard(miniAppUrl, telegramUserId, language);
  let text;
  if (Array.isArray(remainingExpenses) && remainingExpenses.length > 0) {
    const total = remainingExpenses.reduce((sum, expense) => sum + Number(expense.amount_base ?? 0), 0);
    text = formatSavedSummary(total, dashboardSnapshot ?? {}, { language, expenses: remainingExpenses });
  } else {
    text = botText(language, "expenseDeletedMessage");
  }
  await updateDraftMessageToSaved({ token, draft, text, replyMarkup, telegramClient });
}

export async function updatePlannedPaymentReminderMessages({
  token,
  reminders,
  outcome,
  source = "mini_app",
  telegramClient
}) {
  for (const reminder of reminders ?? []) {
    const language = reminder.interface_language === "ru" ? "ru" : "en";
    const text = outcome === "disabled"
      ? language === "ru"
        ? source === "telegram"
          ? "🔕 Плановая оплата отключена."
          : "🔕 Плановая оплата отключена в Mini App."
        : source === "telegram"
          ? "🔕 Planned payment disabled."
          : "🔕 Planned payment disabled in Mini App."
      : language === "ru"
        ? source === "telegram" ? "✅ Оплата отмечена." : "✅ Оплата отмечена в Mini App."
        : source === "telegram" ? "✅ Payment marked as paid." : "✅ Payment marked as paid in Mini App.";
    try {
      await editMessageText(
        token,
        reminder.tg_chat_id,
        reminder.tg_message_id,
        text,
        { inline_keyboard: [] },
        telegramClient
      );
    } catch (error) {
      console.warn("[planned-reminder] Mini App sync edit failed", {
        outcome,
        message: error?.message
      });
    }
  }
}

export async function updateDraftMessageToDraftState({ token, draft, items, miniAppUrl, telegramUserId, language, repository, user, telegramClient }) {
  const chatId = draft?.tg_chat_id;
  const messageId = draft?.tg_message_id;
  if (!chatId || !messageId) {
    console.log("[telegram] no stored message reference for draft", draft?.id);
    return;
  }
  const text = await renderDraftPreview({ repository, user, items: items ?? [], language });
  const replyMarkup = draftKeyboard(draft.id, items ?? [], miniAppUrl, telegramUserId, language);
  try {
    await editMessageText(token, chatId, messageId, text, replyMarkup, telegramClient);
  } catch (error) {
    if (isMessageNotModified(error)) return;
    console.error("[telegram] update draft message to draft state failed; sending fallback", error.message);
    try { await sendMessage(token, chatId, text, replyMarkup, telegramClient); }
    catch (sendError) { console.error("[telegram] fallback draft preview failed", sendError.message); }
    try { await editMessageReplyMarkup(token, chatId, messageId, { inline_keyboard: [] }, telegramClient); }
    catch (markupError) { console.error("[telegram] could not clear old draft keyboard", markupError.message); }
  }
}

export async function updateDraftMessageToCanceled({ token, draft, text, telegramClient }) {
  const chatId = draft?.tg_chat_id;
  const messageId = draft?.tg_message_id;
  if (!chatId || !messageId) return;
  try {
    await editMessageText(token, chatId, messageId, text, { inline_keyboard: [] }, telegramClient);
  } catch (error) {
    if (isMessageNotModified(error)) return;
    console.error("[telegram] update draft message to canceled failed; sending fallback", error.message);
    try { await sendMessage(token, chatId, text, { inline_keyboard: [] }, telegramClient); }
    catch (sendError) { console.error("[telegram] fallback canceled message failed", sendError.message); }
    try { await editMessageReplyMarkup(token, chatId, messageId, { inline_keyboard: [] }, telegramClient); }
    catch (markupError) { console.error("[telegram] could not clear old draft keyboard", markupError.message); }
  }
}

export function draftCanceledMessageText(language) {
  return botText(language, "draftCanceledMessage");
}

export function savedSummaryKeyboard(miniAppUrl, telegramUserId, language) {
  return appKeyboard(miniAppUrl, telegramUserId, language);
}

async function editMessageText(token, chatId, messageId, text, replyMarkup, telegramClient, options = {}) {
  if (options.savedExpenseReceipt) {
    const receipt = await tryDeliverSavedExpenseReceipt({ token, telegramClient, chatId, messageId, replyMarkup, options });
    if (receipt) return receipt;
  }
  replyMarkup = options.textFallbackKeyboard ?? replyMarkup;
  if (telegramClient) {
    return telegramClient.editMessageText({ chatId, messageId, text, replyMarkup, ...(options.signal ? { signal: options.signal } : {}) });
  }
  if (!token) {
    console.log("[telegram:editMessageText]", { chatId, messageId, text, replyMarkup });
    return { ok: true };
  }
  const body = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    reply_markup: replyMarkup
  };
  try {
    return await telegramRequest(token, "editMessageText", body, options);
  } catch (error) {
    if (isMessageNotModified(error)) {
      console.log("[telegram] editMessageText: message is not modified, ignoring");
      return { ok: true };
    }
    if (!shouldRetryPlainText(error)) throw error;
    console.error("[telegram] editMessageText HTML rejected, retrying plain text", error.message);
    return telegramRequest(token, "editMessageText", {
      ...body,
      text: stripTelegramHtml(text),
      parse_mode: undefined
    }, options);
  }
}

async function tryDeliverSavedExpenseReceipt({ token, telegramClient, chatId, messageId, replyMarkup, options }) {
  if (!replyMarkup?.inline_keyboard || (telegramClient ? !telegramClient.editRichMessage : !token)) return null;
  const richMessage = buildSavedExpenseReceipt(options.savedExpenseReceipt);
  if (!richMessage) return null;
  const richMarkup = {
    inline_keyboard: replyMarkup.inline_keyboard
      .map((row) => row.filter((button) => !/:q:cm$|:del$/u.test(button.callback_data ?? "")))
      .filter((row) => row.length)
  };
  try {
    if (telegramClient) {
      return await telegramClient.editRichMessage({ chatId, messageId, richMessage, replyMarkup: richMarkup });
    }
    const body = {
      chat_id: chatId,
      message_id: messageId,
      rich_message: richMessage,
      reply_markup: richMarkup
    };
    return await telegramRequest(token, "editMessageText", body, {
      signal: options.signal,
      requestTimeoutMs: Math.min(options.requestTimeoutMs ?? 2500, 2500)
    });
  } catch (error) {
    if (isMessageNotModified(error)) return { ok: true };
    return null;
  }
}

async function trySendSavedExpenseWidget({ token, telegramClient, chatId, replyMarkup, options }) {
  if (!(Number(chatId) > 0) || !replyMarkup?.inline_keyboard || (telegramClient ? !telegramClient.sendWidget : !token)) return null;
  const widget = buildSavedExpenseWidget(options.savedExpenseReceipt, options.replyParameters?.message_id);
  if (!widget) return null;
  const widgetMarkup = { inline_keyboard: replyMarkup.inline_keyboard
    .map((row) => row.filter((button) => button.web_app).map((button) => ({ ...button, style: "success" })))
    .filter((row) => row.length) };
  const replyParameters = options.replyParameters;
  const signal = options.signal;
  try {
    const response = telegramClient
      ? await telegramClient.sendWidget({ chatId, ...widget, replyMarkup: widgetMarkup, allowQueries: true, replyParameters, signal })
      : await telegramRequest(token, "sendWidget", {
        chat_id: chatId, html: widget.html, chat_data: widget.chatData, width: widget.width, allow_queries: true,
        protect_content: true, reply_parameters: replyParameters, reply_markup: widgetMarkup
      }, { signal, requestTimeoutMs: Math.min(options.requestTimeoutMs ?? 2500, 2500) });
    if (response?.ok !== true) throw new TelegramTerminalDeliveryError();
    return response;
  } catch (error) {
    if (error?.status === 400 || error?.status === 404) {
      const reason = String(error.body ?? error.message).match(
        /\bINPUT_MEDIA_WIDGET_(?:TOO_LARGE|HTML_INVALID|DATA_TOO_LARGE|DATA_INVALID)\b/
      )?.[0] ?? "rejected";
      console.warn("[telegram] saved expense widget rejected", { status: error.status, reason });
      return null;
    }
    throw error;
  }
}

async function tryRefreshSavedExpenseWidget({ token, telegramClient, chatId, messageId, expense, snapshot, language }) {
  if (telegramClient ? !telegramClient.editMessageWidgetData : !token) return false;
  const chatData = savedExpenseWidgetData({ expense, snapshot, language });
  if (!chatData) return false;
  try {
    const result = await callSavedExpenseWidgetApi(token, telegramClient, "editMessageWidgetData", { chatId, messageId, chatData });
    return result?.ok === true;
  } catch (error) {
    if (isMessageNotModified(error)) return true;
    if (error?.status === 400 || error?.status === 404) return false;
    throw error;
  }
}

async function callSavedExpenseWidgetApi(token, telegramClient, method, params) {
  if (telegramClient?.[method]) return telegramClient[method](params);
  if (telegramClient || !token) return { ok: false };
  const body = method === "answerWidgetQuery" ? { widget_query_id: params.widgetQueryId, data: params.data }
    : { chat_id: params.chatId, message_id: params.messageId, chat_data: params.chatData };
  return telegramRequest(token, method, body, { requestTimeoutMs: 2500 });
}

async function editMessageReplyMarkup(token, chatId, messageId, replyMarkup, telegramClient) {
  if (telegramClient) return telegramClient.editMessageReplyMarkup?.({ chatId, messageId, replyMarkup });
  if (!token) {
    console.log("[telegram:editMessageReplyMarkup]", { chatId, messageId, replyMarkup });
    return { ok: true };
  }
  return telegramRequest(token, "editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: replyMarkup });
}

async function deleteMessage(token, chatId, messageId, telegramClient, options = {}) {
  if (telegramClient) {
    return telegramClient.deleteMessage({ chatId, messageId, ...(options.signal ? { signal: options.signal } : {}) });
  }
  if (!token) {
    console.log("[telegram:deleteMessage]", { chatId, messageId });
    return { ok: true };
  }
  return telegramRequest(token, "deleteMessage", {
    chat_id: chatId,
    message_id: messageId
  }, options);
}

async function answerCallback(token, callbackQueryId, text, telegramClient, options = {}) {
  const callbackId = String(callbackQueryId);
  if (!options.force && preAcknowledgedTelegramCallbacks.has(callbackId)) return { ok: true };
  if (telegramClient) {
    let request;
    try {
      request = telegramClient.answerCallbackQuery({ callbackQueryId, text });
    } catch (error) {
      request = Promise.reject(error);
    }
    return withPromiseTimeout(
      request,
      options.requestTimeoutMs ?? 15_000,
      "Telegram answerCallbackQuery timed out"
    );
  }
  if (!token) return { ok: true };
  return telegramRequest(token, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text
  }, options);
}

async function withPromiseTimeout(promise, timeoutMs, message) {
  let timeoutId;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

async function telegramRequest(token, method, body, options = {}) {
  const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: isFormData ? undefined : { "content-type": "application/json" },
    body: isFormData ? body : JSON.stringify(cleanTelegramBody(body)),
    signal: deadlineSignal(options.signal ?? null, options.requestTimeoutMs ?? 15_000)
  });
  if (!response.ok) {
    const responseBody = await response.text();
    const error = new Error(`Telegram ${method} failed: ${response.status} ${responseBody}`);
    error.status = response.status;
    error.body = responseBody;
    throw error;
  }
  return response.json();
}

function shouldRetryPlainText(error) {
  return error?.status === 400;
}

export function isMessageNotModified(error) {
  if (!error || error?.status !== 400) return false;
  const text = `${error.body ?? ""} ${error.message ?? ""}`;
  return /message is not modified/i.test(text);
}

function stripTelegramHtml(text) {
  return String(text ?? "")
    .replaceAll(/<\/?b>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function cleanTelegramBody(body) {
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value != null));
}

function looksLikeNonExpenseIntent(text) {
  const source = String(text ?? "").trim();
  if (!source || !hasAmountToken(source)) return false;
  return [
    /(?<![\p{L}\p{N}])перев(?:еди|ел|ела|ести)(?![\p{L}\p{N}])[\s\S]*\d/iu,
    /(?<![\p{L}\p{N}])запланируй(?![\p{L}\p{N}])[\s\S]*\d/iu,
    /(?<![\p{L}\p{N}])отлож(?:и|ил|ила)(?![\p{L}\p{N}])[\s\S]*\d/iu,
    /(?<![\p{L}\p{N}])снял(?![\p{L}\p{N}])[\s\S]*(?<![\p{L}\p{N}])(?:со\s+сч[её]та|с\s+карты)(?![\p{L}\p{N}])[\s\S]*\d/iu,
    /^(?:please\s+)?transfer(?:\s+money)?\s+\d/iu,
    /\bsend(?:\s+money)?\b[\s\S]*\d/iu,
    /\bplanned\s+payment\b[\s\S]*\d/iu,
    /\breserve\b[\s\S]*\d/iu
  ].some((pattern) => pattern.test(source));
}

function hasAmountToken(text) {
  return /[$฿₽€₾]?\s*\d/u.test(text);
}

function nonExpenseGuardText(text) {
  if (!/[а-яё]/iu.test(String(text ?? ""))) {
    return "This does not look like a regular expense. Try: \"top up the budget 500\" or \"add 500 to budget\".";
  }
  return "Похоже, это не обычный расход — возможно, пополнение бюджета, плановая оплата или перевод. Попробуй: «пополни бюджет 500» или «добавь 500 к бюджету».";
}

function createPerfTrace({ update, logger }) {
  const startedAt = performance.now();
  const traceId = createTraceId();
  const messageType = resolveMessageType(update);
  const initialMessageMetadata = messageMetadata(update, messageType);
  const starts = new Map();
  const durations = new Map();
  let queueWaitMs = null;
  let admissionMs = null;
  let llmParseMetadata = {};
  let captureKey = null;
  let captureAttempt = null;
  let finished = false;

  const trace = {
    start(stage, metadata = {}) {
      starts.set(stage, performance.now());
      logStage(`${stage}_start`, 0, true, metadata);
    },

    end(stage, metadata = {}, success = true, error = null) {
      const started = starts.get(stage);
      const durationMs = started ? elapsedSince(started) : 0;
      starts.delete(stage);
      durations.set(stage, (durations.get(stage) ?? 0) + durationMs);
      logStage(`${stage}_end`, durationMs, success, metadata, error);
    },

    event(stage, metadata = {}, success = true, error = null) {
      logStage(stage, 0, success, metadata, error);
    },

    linkCapture(capture) {
      const key = telegramCaptureKey(capture?.captureId);
      if (!key) return;
      captureKey = key;
      captureAttempt = Number.isInteger(Number(capture?.attemptNumber)) && Number(capture.attemptNumber) > 0
        ? Number(capture.attemptNumber)
        : null;
      trace.event("capture_linked", { captureState: capture?.state });
    },

    elapsed() {
      return elapsedSince(startedAt);
    },

    setAdmissionMs(value) {
      admissionMs = Number.isFinite(Number(value)) ? Number(value) : null;
    },

    failActive(stages, error) {
      for (const stage of stages) {
        if (starts.has(stage)) {
          trace.end(stage, {}, false, error);
        }
      }
    },

    finish(success, error = null) {
      if (finished) return;
      trace.failActive([...starts.keys()], error);
      finished = true;
      logStage("total_done", elapsedSince(startedAt), success, {}, error);
      logSummary(success, error);
    },

    getDurations() {
      return Object.fromEntries(durations.entries());
    },

    getMetadata() {
      return {
        queueWaitMs,
        admissionMs,
        llmParse: { ...llmParseMetadata },
        captureKey,
        captureAttempt,
        audioDurationSec: initialMessageMetadata.audioDurationSec
      };
    }
  };

  trace.event("message_received", initialMessageMetadata);
  return trace;

  function logStage(stage, durationMs, success, metadata = {}, error = null) {
    if (stage === "queue_job_start" && Number.isFinite(Number(metadata.queueWaitMs))) {
      queueWaitMs = Number(metadata.queueWaitMs);
    }
    if (stage === "llm_parse_start" || stage === "llm_parse_end") {
      llmParseMetadata = { ...llmParseMetadata, ...pickLlmMetadata(metadata) };
    }
    const payload = {
      traceId,
      messageType,
      stage,
      durationMs,
      totalMs: elapsedSince(startedAt),
      success,
      ...metadata
    };
    if (captureKey) payload.captureKey = captureKey;
    if (captureAttempt != null) payload.captureAttempt = captureAttempt;
    if (error) payload.error = error.message;
    logger(formatPerfStage(payload));
  }

  function logSummary(success, error = null) {
    const parts = [
      "[perf]",
      `traceId=${traceId}`,
      `type=${messageType}`,
      `total=${elapsedSince(startedAt)}ms`
    ];
    if (captureKey) parts.push(`captureKey=${captureKey}`);
    if (captureAttempt != null) parts.push(`captureAttempt=${captureAttempt}`);
    appendDuration(parts, "download", durations.get("telegram_file_download"));
    appendDuration(parts, "transcription", durations.get("transcription"));
    appendDuration(parts, "llm", durations.get("llm_parse"));
    appendDuration(parts, "db", durations.get("db_save"));
    appendDuration(parts, "telegram", durations.get("telegram_response"));
    if (!success) parts.push("success=false");
    if (error) parts.push(`error=${formatPerfValue(error.message)}`);
    logger(parts.join(" "));
  }
}

function pickLlmMetadata(metadata) {
  return Object.fromEntries(
    Object.entries({
      model: metadata.model,
      promptChars: metadata.promptChars,
      responseChars: metadata.responseChars,
      fallback: metadata.fallback,
      parserEngine: metadata.parserEngine,
      parserRoute: metadata.parserRoute,
      fallbackReason: metadata.fallbackReason,
      localFastPathAccepted: metadata.localFastPathAccepted,
      localFastPathRejectReason: metadata.localFastPathRejectReason,
      categoryResolution: metadata.categoryResolution,
      localAcceptanceLevel: metadata.localAcceptanceLevel,
      localCandidate: metadata.localCandidate,
      llmSkipped: metadata.llmSkipped,
      fastPathMode: metadata.fastPathMode,
      shadowDisagreement: metadata.shadowDisagreement,
      criticalShadowDisagreement: metadata.criticalShadowDisagreement,
      categoryOnlyShadowDisagreement: metadata.categoryOnlyShadowDisagreement,
      shadowDisagreementFields: metadata.shadowDisagreementFields,
      localParseMs: metadata.localParseMs,
      localEvaluateMs: metadata.localEvaluateMs,
      llmHttpMs: metadata.llmHttpMs,
      llmDecodeNormalizeMs: metadata.llmDecodeNormalizeMs,
      parserTotalMs: metadata.parserTotalMs
    }).filter(([, value]) => value !== undefined)
  );
}

function resolveMessageType(update) {
  if (update.callback_query) return "callback";
  const message = update.message;
  if (message?.text) return "text";
  if (message?.voice || message?.audio) return "voice";
  if (message?.photo) return "photo";
  return "unknown";
}

function messageMetadata(update, messageType) {
  const message = update.message;
  if (!message) return {};
  const metadata = {};
  if (messageType === "text") {
    metadata.textChars = String(message.text ?? "").length;
  }
  if (messageType === "voice") {
    const voice = message.voice ?? message.audio;
    metadata.audioDurationSec = voice?.duration;
    if (voice?.file_size) metadata.fileSizeKb = Math.round(Number(voice.file_size) / 1024);
  }
  return metadata;
}

function createTraceId() {
  return `tg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function telegramCaptureKey(captureId) {
  if (captureId == null) return null;
  try {
    const id = BigInt(String(captureId));
    return id > 0n ? `tgc_${id.toString(36)}` : null;
  } catch {
    return null;
  }
}

function elapsedSince(startedAt) {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

function appendDuration(parts, label, durationMs) {
  if (Number.isFinite(durationMs)) parts.push(`${label}=${durationMs}ms`);
}

function formatPerfStage(payload) {
  const fields = Object.entries(payload)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${formatPerfValue(value)}`);
  return `[perf:stage] ${fields.join(" ")}`;
}

function formatPerfValue(value) {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const text = String(value).replaceAll(/\s+/g, " ").slice(0, 160);
  return /^[A-Za-z0-9_.:/-]+$/.test(text) ? text : JSON.stringify(text);
}

function onboardingText(language, key, values = {}) {
  const lang = language === "ru" ? "ru" : "en";
  const currency = values.currency ?? "THB";
  const messages = {
    ru: {
      language: "Choose language / Выбери язык:",
      languageRetry: "Please choose a language: English or Русский.",
      introBudgetSetup: [
        "Money Flow помогает заносить расходы текстом или голосом.",
        "Например: <b>кофе 70 бат и обед 180</b>.",
        "Понятный одиночный расход сохраню сразу. Если нужно что-то уточнить, покажу черновик.",
        "",
        "Теперь отправь валюту и месячный бюджет одним сообщением: <b>THB 42000</b> или <b>USD 2000</b>."
      ].join("\n"),
      budgetSetupRetry: "Не понял валюту и месячный бюджет. Напиши, например: <b>THB 42000</b> или <b>USD 2000</b>.",
      budgetSetupCurrencyMissing: "Бюджет понял. Теперь напиши код валюты. Например, <b>THB</b>, <b>USD</b>, <b>RUB</b>, 🇮🇳 <b>INR</b> или 🇮🇩 <b>IDR</b>.",
      budgetSetupAmountMissing: `Ок, считаем в <b>${currency}</b>. Теперь отправь месячный бюджет, например: <b>42000</b> или <b>42k</b>.`,
      baseCurrency: [
        "Сначала быстро настроим учет.",
        "",
        "Напиши базовую валюту, в которой считать бюджет:",
        "<b>THB</b>, <b>USD</b>, <b>RUB</b>, <b>IDR</b>, <b>EUR</b>, <b>BYN</b> или <b>GEL</b>."
      ].join("\n"),
      baseCurrencyRetry: "Не понял валюту. Напиши, например: <b>THB</b>, <b>USD</b>, <b>RUB</b> или <b>IDR</b>.",
      monthlyBudget: `Ок, считаем в <b>${currency}</b>.\n\nТеперь напиши месячный бюджет. Например: <b>42000</b> или <b>42к</b>.`,
      monthlyBudgetRetry: `Не понял бюджет. Напиши сумму в ${currency}, например: <b>42000</b> или <b>42к</b>.`,
      openingSpend: [
        "Месяц уже начался.",
        "",
        `Сколько примерно ты уже потратил с 1 числа? Можно написать <b>0</b> или <b>пропустить</b>.`
      ].join("\n"),
      openingSpendRetry: `Не понял сумму. Напиши, например: <b>1500</b>, <b>1.5к</b> или <b>пропустить</b>.`,
      complete: "Готово, настройка завершена. Теперь можно писать расходы текстом или голосом.",
      monthlyBudget: `Ок, считаем в <b>${currency}</b>.\n\nСколько ты обычно планируешь тратить в месяц? Например: <b>42000</b> или <b>42к</b>.`,
      currentMonthBudget: [
        "Месяц уже начался",
        "",
        "Сколько ты хочешь оставить на расходы до конца этого месяца?",
        "",
        `<b>Бюджет до конца месяца</b> в ${currency}.`,
        "",
        "Это нужно только для первого месяца. Со следующего месяца мы будем использовать твой обычный месячный бюджет."
      ].join("\n"),
      currentMonthBudgetRetry: `Не понял бюджет до конца месяца. Напиши сумму в ${currency}, например: <b>15000</b> или <b>15к</b>.`
    },
    en: {
      language: "Choose language:",
      languageRetry: "Please choose a language: English or Russian.",
      introBudgetSetup: [
        "Money Flow helps you save expenses from text or voice.",
        "Write or dictate expenses like: <b>coffee 70 baht and lunch 180</b>.",
        "I will save a clear single expense right away. If anything needs review, I will show a draft.",
        "",
        "Now send your currency and monthly budget in one message, for example: <b>THB 42000</b> or <b>USD 2000</b>."
      ].join("\n"),
      budgetSetupRetry: "I did not understand the currency and monthly budget. Send, for example: <b>THB 42000</b> or <b>USD 2000</b>.",
      budgetSetupCurrencyMissing: "Got the monthly budget. Now send a currency code such as <b>THB</b>, <b>USD</b>, <b>RUB</b>, 🇮🇳 <b>INR</b> or 🇮🇩 <b>IDR</b>.",
      budgetSetupAmountMissing: `Good, I will count in <b>${currency}</b>. Now send your monthly budget, for example: <b>20000</b> or <b>20k</b>.`,
      baseCurrency: [
        "First, let's set up your account.",
        "",
        "Tell me your base currency for budgeting:",
        "<b>THB</b>, <b>USD</b>, <b>RUB</b>, <b>IDR</b>, <b>EUR</b>, <b>BYN</b>, or <b>GEL</b>."
      ].join("\n"),
      baseCurrencyRetry: "I did not understand the currency. Send, for example: <b>THB</b>, <b>USD</b>, <b>RUB</b>, or <b>IDR</b>.",
      monthlyBudget: `Good, I will count in <b>${currency}</b>.\n\nNow send your monthly budget. For example: <b>20000</b> or <b>20k</b>.`,
      monthlyBudgetRetry: `I did not understand the budget. Send an amount in ${currency}, for example: <b>20000</b> or <b>20k</b>.`,
      openingSpend: [
        "The month has already started.",
        "",
        "How much have you already spent from the 1st? You can send <b>0</b> or <b>skip</b>."
      ].join("\n"),
      openingSpendRetry: "I did not understand the amount. Send, for example: <b>1500</b>, <b>1.5k</b>, or <b>skip</b>.",
      complete: "Setup is complete. Now you can send expenses by text or voice.",
      monthlyBudget: `Good, I will count in <b>${currency}</b>.\n\nHow much do you usually plan to spend per month? For example: <b>20000</b> or <b>20k</b>.`,
      currentMonthBudget: [
        "The month has already started",
        "",
        "How much do you want to keep for spending until the end of this month?",
        "",
        `<b>Budget until the end of the month</b> in ${currency}.`,
        "",
        "This is only needed for your first month. Starting next month, we’ll use your regular monthly budget."
      ].join("\n"),
      currentMonthBudgetRetry: `I did not understand the budget until the end of the month. Send an amount in ${currency}, for example: <b>15000</b> or <b>15k</b>.`
    }
  };
  return messages[lang][key];
}

function helpText(language, photos, photoSessions) {
  if (language === "ru") {
    return [
      "❓ <b>Как пользоваться Money Flow</b>",
      "",
      "Просто отправь расход сообщением:",
      "<b>кофе 120</b>",
      "<b>такси 350</b>",
      "",
      "Можно также отправить голосовое сообщение.",
      ...(photos ? ["Чтобы разобрать фото чека или скриншот, скрой личные данные и отправь изображение в чат. Проверь суммы перед сохранением."] : []),
      ...(photos && photoSessions ? ["Если добавляешь несколько фото, в конце нажми «Готово»."] : []),
      "",
      "/last — изменить последний расход",
      "/whatif 500 — прикинуть покупку в валюте бюджета без записи",
      "«Добавь в бюджет 5000» — разовое пополнение",
      "",
      "Полная история, план и настройки — в Mini App."
    ].join("\n");
  }
  return [
    "❓ <b>How to use Money Flow</b>",
    "",
    "Just send an expense as a message:",
    "<b>coffee 120</b>",
    "<b>taxi 350</b>",
    "",
    "You can also send a voice message.",
    ...(photos ? ["Hide personal details and send a receipt photo or screenshot here. Check the amounts before saving."] : []),
    ...(photos && photoSessions ? ["When adding multiple photos, tap Finish after the last one."] : []),
    "",
    "/last — edit the latest expense",
    "/whatif 500 — check a purchase in your budget currency without recording it",
    "“Add 5000 to my budget” — a one-time top-up",
    "",
    "Your full history, plan, and settings are in the Mini App."
  ].join("\n");
}

function botText(language, key, values = {}) {
  const lang = language === "ru" ? "ru" : "en";
  const messages = {
    ru: {
      queuedBehindPrevious: "Принял ещё одно сообщение. Сначала закончу предыдущий расход, потом обработаю это.",
      userQueueFull: "Я уже разбираю несколько твоих сообщений. Чтобы не перепутать расходы, дождись результата и отправь следующее чуть позже.",
      globalQueueDelayed: "Сейчас обработка может занять чуть больше времени. Я принял сообщение и разберу его по очереди.",
      globalQueueFull: "Сейчас обработка временно занята. Дождись, пожалуйста, результата по предыдущим сообщениям и отправь это ещё раз чуть позже.",
      jobProcessingFailed: "Не получилось обработать это сообщение. Попробуй отправить его ещё раз.",
      parseFailed: "Не получилось разобрать расход. Попробуй написать проще: <b>кофе 70 бат</b>.",
      parseFailedWithTranscript: `Я услышал: «${formatTranscriptForTelegram(values.transcript)}». Но не смог разобрать расход. Попробуй ещё раз: <b>кофе 70 бат</b>.`,
      draftPersistFailed: "Не получилось сохранить расход. Попробуй отправить его ещё раз.",
      budgetTopupParseFailed: "Не удалось безопасно разобрать пополнение бюджета. Напиши сумму ещё раз.",
      budgetTopupCancelled: "Ок, не учитываю это в бюджете.",
      budgetTopupExpired: "Это пополнение уже устарело. Напиши сумму ещё раз, и я добавлю её к бюджету.",
      budgetTopupReplacedByNewer: "Это пополнение уже не активно — есть более новое. Подтверди его кнопками ниже.",
      budgetTopupWrongMonth: "В MVP пополнения можно добавлять только к текущему месяцу. Для прошлого месяца это пополнение не сохранено.",
      budgetTopupUndoExpired: "Это пополнение уже нельзя отменить через кнопку. Открой Mini App или напиши мне, если нужно исправить бюджет.",
      transcriptionFailed: "Не смог разобрать голосовое. Попробуй ещё раз или напиши текстом: кофе 70 бат",
      paid_provider_limit_reached: "Лимит обработки на сегодня исчерпан. Попробуй позже или введи расход вручную.",
      paid_provider_disabled: "Автоматическая обработка временно недоступна. Введи расход вручную позже.",
      voice_message_too_long: "Голосовое слишком длинное. Отправь запись до 60 секунд или введи расход текстом.",
      amountNotFound: "Не нашел сумму. Напиши так: <b>кофе 70 бат</b>.",
      amountNotFoundWithTranscript: `Я услышал: «${formatTranscriptForTelegram(values.transcript)}». Но не нашёл сумму. Напиши, например: <b>кофе 70 бат</b>`,
      unsupportedPhoto: "Фото чеков пока не умею читать. Отправь расход текстом или голосом: кофе 70 бат",
      amountUpdatedCallback: "Сумма обновлена",
      cancelledCallback: "Отменено",
      cancelDraftMessage: "❌ Запись отменена",
      plannedCancelMessage: "❌ Плановая трата отменена",
      categoryUpdatedCallback: "Категория обновлена",
      draftCancelled: "Черновик отменен.",
      draftCanceledMessage: "🗑 Черновик отменён, расход не сохранён",
      expenseDeletedMessage: "🗑 Запись удалена.\nРасход удалён из Mini App и больше не учитывается.",
      chooseCategoryAlert: "Сначала выберите категорию.",
      draftCanceledAlert: "Этот черновик уже отменён.",
      alreadySavedCallback: "Уже сохранено",
      editInMiniApp: "Редактирование доступно в Mini App.",
      privateChatRequired: "Для защиты данных используй Money Flow только в личном чате с ботом.",
      exportChoosePeriod: "Экспорт расходов в CSV. Выбери период:",
      exportPreparingCallback: "Готовлю экспорт",
      expenseProcessing: `<tg-emoji emoji-id="${EXPENSE_PROCESSING_CUSTOM_EMOJI_ID}">🎲</tg-emoji> Заношу расход…`,
      draftSavingCallback: "Сохраняю…",
      draftSaveFailed: "⚠️ Не удалось сохранить расход. Попробуйте ещё раз.",
      draftClosedMonth: "⚠️ Этот месяц уже закрыт. Расход не сохранён.",
      draftInvalidAmount: "⚠️ Проверьте сумму расхода и попробуйте снова.",
      draftInvalidCurrency: "⚠️ Выберите поддерживаемую валюту и попробуйте снова.",
      draftInvalidDate: "⚠️ Проверьте дату расхода и попробуйте снова.",
      draftFutureDate: "⚠️ Нельзя сохранить расход с будущей датой.",
      draftUnsupportedOperation: "⚠️ Эту операцию нельзя сохранить как обычный расход.",
      movedCallback: "Перенесено",
      movedToInbox: "Перенес в Inbox. Можно разобрать позже в Mini App.",
      openMiniApp: "Открыть Mini App:",
      openMiniAppCallback: "Открой Mini App для изменения",
      plannedCancelled: "Плановая трата отменена.",
      plannedSaved: "Плановая трата добавлена. В день оплаты нажми «Оплатить», и она попадет в расходы.",
      savedCallback: "Сохранено",
      start: [
        "Привет. Я помогу быстро вести расходы.",
        "",
        "Напиши или надиктуй, например:",
        "<b>кофе 70 бат и обед 180</b>",
        "",
        "Понятный одиночный расход сохраню сразу. Если нужно что-то уточнить, покажу черновик."
      ].join("\n"),
      technicalError: "⚠️ Что-то пошло не так. Попробуйте ещё раз.",
      unsupported: "Пока умею принимать только текстовые и голосовые расходы."
    },
    en: {
      queuedBehindPrevious: "Got one more message. I’ll finish the previous expense first, then process this one.",
      userQueueFull: "I’m already processing several of your messages. To avoid mixing up expenses, please wait for the result and send the next one a bit later.",
      globalQueueDelayed: "Processing may take a little longer right now. I’ve received your message and will handle it in order.",
      globalQueueFull: "Processing is temporarily busy right now. Please wait for the previous messages to finish and send this again a bit later.",
      jobProcessingFailed: "I couldn’t process this message. Please try sending it again.",
      parseFailed: "I couldn’t parse the expense. Try a simpler message: <b>coffee 70 baht</b>.",
      parseFailedWithTranscript: `I heard: “${formatTranscriptForTelegram(values.transcript)}”. But I couldn’t parse the expense. Try again: <b>coffee 70 baht</b>.`,
      draftPersistFailed: "I couldn’t save the expense. Please send it again.",
      budgetTopupParseFailed: "I could not safely parse this budget top-up. Send the amount again.",
      budgetTopupCancelled: "Okay, I will not count it in your budget.",
      budgetTopupExpired: "This budget top-up has expired. Send the amount again and I’ll add it to your budget.",
      budgetTopupReplacedByNewer: "This top-up is no longer active — there’s a newer one. Use the buttons on the most recent message.",
      budgetTopupWrongMonth: "For the MVP, budget top-ups can be added only to the current month. This previous-month top-up was not saved.",
      budgetTopupUndoExpired: "This top-up can no longer be undone from the button. Open the Mini App or message me if you need to fix the budget.",
      transcriptionFailed: "I couldn’t understand the voice message. Try again or type it: coffee 70 baht",
      paid_provider_limit_reached: "Today’s processing limit is reached. Try later or enter the expense manually.",
      paid_provider_disabled: "Automatic processing is temporarily unavailable. Please enter the expense manually later.",
      voice_message_too_long: "The voice message is too long. Send up to 60 seconds or enter the expense as text.",
      amountNotFound: "I did not find an amount. Try: <b>coffee 70 baht</b>.",
      amountNotFoundWithTranscript: `I heard: “${formatTranscriptForTelegram(values.transcript)}”. But I couldn’t find an amount. Try: <b>coffee 70 baht</b>`,
      unsupportedPhoto: "I can’t read receipt photos yet. Send the expense by text or voice: coffee 70 baht",
      amountUpdatedCallback: "Amount updated",
      cancelledCallback: "Cancelled",
      cancelDraftMessage: "❌ Entry cancelled",
      plannedCancelMessage: "❌ Planned expense cancelled",
      categoryUpdatedCallback: "Category updated",
      draftCancelled: "Draft cancelled.",
      draftCanceledMessage: "🗑 Draft cancelled, expense not saved",
      expenseDeletedMessage: "🗑 Entry deleted.\nThis expense was deleted in Mini App and no longer counts.",
      chooseCategoryAlert: "Please choose a category first.",
      draftCanceledAlert: "This draft was canceled.",
      alreadySavedCallback: "Already saved",
      editInMiniApp: "Editing is available in Mini App.",
      privateChatRequired: "To protect your data, use Money Flow only in a private chat with the bot.",
      exportChoosePeriod: "Export expenses to CSV. Choose a period:",
      exportPreparingCallback: "Preparing export",
      expenseProcessing: `<tg-emoji emoji-id="${EXPENSE_PROCESSING_CUSTOM_EMOJI_ID}">🎲</tg-emoji> Adding expense…`,
      draftSavingCallback: "Saving…",
      draftSaveFailed: "⚠️ Could not save this expense. Please try again.",
      draftClosedMonth: "⚠️ This month is already closed. The expense was not saved.",
      draftInvalidAmount: "⚠️ Check the expense amount and try again.",
      draftInvalidCurrency: "⚠️ Choose a supported currency and try again.",
      draftInvalidDate: "⚠️ Check the expense date and try again.",
      draftFutureDate: "⚠️ An expense with a future date cannot be saved.",
      draftUnsupportedOperation: "⚠️ This operation cannot be saved as a regular expense.",
      movedCallback: "Moved",
      movedToInbox: "Moved to Inbox. You can review it later in Mini App.",
      openMiniApp: "Open Mini App:",
      openMiniAppCallback: "Open Mini App to edit",
      plannedCancelled: "Planned expense cancelled.",
      plannedSaved: "Planned expense added. On the payment day, tap Pay and it will be saved as an expense.",
      savedCallback: "Saved",
      start: [
        "Hi. I will help you track expenses quickly.",
        "",
        "Write or dictate, for example:",
        "<b>coffee 70 baht and lunch 180</b>",
        "",
        "I will save a clear single expense right away. If anything needs review, I will show a draft."
      ].join("\n"),
      technicalError: "⚠️ Something went wrong. Please try again.",
      unsupported: "For now I can accept only text and voice expenses."
    }
  };
  return messages[lang][key];
}

function formatTranscriptForTelegram(transcript) {
  return escapeTelegramHtml(truncateText(String(transcript ?? "").trim(), 140));
}

function expenseEvidenceImportSummary(candidateCount, language) {
  if (language === "ru") {
    const ending = candidateCount % 10 >= 2 && candidateCount % 10 <= 4 && (candidateCount % 100 < 10 || candidateCount % 100 >= 20) ? "а" : candidateCount === 1 ? "" : "ов";
    return `Готово к проверке: ${candidateCount} расход${ending}.`;
  }
  return `Ready to review: ${candidateCount} expense${candidateCount === 1 ? "" : "s"}.`;
}

function evidenceSessionKey(userId, chatId) {
  return `${userId}:${chatId}`;
}

function evidenceSessionExpiry(expiresAt, now) {
  const parsed = new Date(expiresAt).getTime();
  return Number.isFinite(parsed) ? parsed : now().getTime() + 15 * 60 * 1000;
}

function getActiveEvidenceSession(activeEvidenceSessions, userId, chatId, currentTime) {
  const key = evidenceSessionKey(userId, chatId);
  const active = activeEvidenceSessions?.get(key);
  if (!active) return null;
  if (active.expiresAtMs <= currentTime.getTime()) {
    activeEvidenceSessions.delete(key);
    return null;
  }
  return active;
}

function evidenceSessionText(language, key) {
  const ru = language === "ru";
  return ({
    started: ru ? "Добавьте фото, затем нажмите «Готово»." : "Add photos, then tap Finish.",
    added: ru ? "Фото добавлено. Добавьте ещё или нажмите «Готово»." : "Photo added. Add another or tap Finish.",
    awaiting_photo: ru ? "Пришлите JPEG или PNG изображение." : "Send a JPEG or PNG image.",
    finished: ru ? "Подготовлен общий просмотр." : "Batch preview is ready.",
    cancelled: ru ? "Сессия отменена." : "Session cancelled."
  })[key];
}

function expenseEvidenceSessionSummary(preview, language) {
  const importCount = Number(preview?.importCount ?? 0);
  const unresolvedCount = Number(preview?.unresolvedCount ?? 0);
  if (language === "ru") return `Готово: ${importCount} ${pluralizeRussian(importCount, "изображение", "изображения", "изображений")}, ${unresolvedCount} ${pluralizeRussian(unresolvedCount, "расход", "расхода", "расходов")} к проверке.`;
  return `Ready: ${importCount} image${importCount === 1 ? "" : "s"}, ${unresolvedCount} expense${unresolvedCount === 1 ? "" : "s"} to review.`;
}

function pluralizeRussian(value, one, few, many) {
  const lastTwo = value % 100;
  if (lastTwo >= 11 && lastTwo <= 14) return many;
  const last = value % 10;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

function truncateText(text, maxLength) {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function escapeTelegramHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
