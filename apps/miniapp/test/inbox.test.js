import test from "node:test";
import assert from "node:assert/strict";

import {
  inboxCountLabel,
  inboxDraftDescription,
  inboxSummaryPreview,
  inboxDraftAmounts,
  reviewAcceptanceConfirmMessage,
  reviewAcceptanceErrorMessage,
  reviewAcceptancePrimaryAction,
  reviewAcceptanceReviewAction,
  reviewAcceptanceSummary,
  reviewAcceptanceTitle,
  smartSaveRecoveryPrimaryAction,
  smartSaveRecoveryReviewAction,
  smartSaveRecoverySummary,
  shouldShowInboxOnDashboard,
  updateFirstInboxItemCategory
} from "../src/inbox.js";

test("formats item-aware explicit acceptance backlog copy", () => {
  const preview = { itemCount: 5, draftCount: 4, acceptItemCount: 3, requiresInputItemCount: 2 };

  assert.equal(reviewAcceptanceTitle(preview, "ru"), "5 трат в 4 черновиках");
  assert.equal(reviewAcceptanceSummary(preview, "ru"), "3 можно сохранить как есть · 2 требуют исправления");
  assert.equal(reviewAcceptancePrimaryAction(preview.acceptItemCount, "ru"), "Сохранить 3 как есть");
  assert.equal(reviewAcceptanceReviewAction(preview, "ru"), "Разобрать 2");
  assert.equal(reviewAcceptanceTitle({ itemCount: 1, draftCount: 1 }, "en"), "1 expense in 1 draft");
  assert.equal(reviewAcceptanceTitle({ itemCount: 3, draftCount: 2 }, "ru"), "3 траты в 2 черновиках");
  assert.equal(reviewAcceptanceTitle({ itemCount: 21, draftCount: 11 }, "ru"), "21 трата в 11 черновиках");
  assert.equal(reviewAcceptanceTitle({ drafts: [{ items: [{}] }] }, "ru"), "1 трата в 1 черновике");
  assert.equal(reviewAcceptanceSummary({ requiresInputItemCount: 1 }, "ru"), "1 требует исправления");
  assert.equal(reviewAcceptanceSummary({ acceptItemCount: 1, requiresInputItemCount: 0 }, "en"), "1 can be saved as is");
});

test("explicit acceptance confirmation and errors are actionable in RU and EN", () => {
  assert.equal(
    reviewAcceptanceConfirmMessage(3, "ru"),
    "Сохранить эти расходы как есть?\n\nСуммы, даты и текущие категории будут приняты.\nКатегории, в которых бот сомневался, можно будет исправить позже в Истории.\n\nСохранить 3"
  );
  assert.equal(reviewAcceptanceErrorMessage({ body: { error: "category_required" } }, "ru"), "Нужно выбрать категорию");
  assert.equal(reviewAcceptanceErrorMessage({ body: { error: "expense_source_month_closed" } }, "ru"), "Этот месяц уже закрыт");
  assert.equal(reviewAcceptanceErrorMessage({ body: { error: "expense_invalid_amount" } }, "en"), "Check the expense amount");
  assert.equal(reviewAcceptanceErrorMessage(new TypeError("Failed to fetch"), "en"), "Could not save. Please try again");
});

test("formats Smart Save recovery counts and actions", () => {
  const preview = { totalUnresolved: 18, safeCount: 14, reviewCount: 4, itemCount: 20 };

  assert.equal(smartSaveRecoverySummary(preview, "ru"), "14 можно сохранить сразу · 6 на проверку");
  assert.equal(smartSaveRecoveryPrimaryAction(preview.safeCount, "ru"), "Сохранить 14");
  assert.equal(smartSaveRecoveryReviewAction(preview.reviewCount, "ru"), "Разобрать 4");
  assert.equal(smartSaveRecoverySummary({ safeCount: 1, itemCount: 3 }, "en"), "1 can be saved now · 2 to review");
  assert.equal(smartSaveRecoverySummary({ safeCount: 0, itemCount: 3 }, "ru"), "3 на проверку");
  assert.equal(smartSaveRecoverySummary({ itemCount: 3, drafts: [{ items: [
    { description: "Кофе", review_reason: "currency_ambiguous", currency: null }
  ] }] }, "ru"), "Выбери валюту · Кофе");
  assert.equal(smartSaveRecoverySummary({ safeCount: 2, itemCount: 2 }, "ru"), "2 можно сохранить сразу");
});

test("shows the original currencies and unresolved values without guessing a budget-currency total", () => {
  const draft = {
    source_text: "кофе и такси",
    items: [
      { amount: 10, currency: "USD", description: "кофе" },
      { amount: 200, currency: "THB", description: "такси" }
    ]
  };

  assert.equal(inboxDraftDescription(draft), "кофе, такси");
  assert.equal(inboxDraftAmounts(draft, "ru"), "10,00 USD + 200 THB");
  const unresolved = { items: [{ amount: 100, currency: null, description: "кофе", review_reason: "currency_ambiguous" }] };
  assert.equal(inboxDraftAmounts(unresolved, "ru"), "100 · уточни валюту");
  assert.equal(inboxSummaryPreview([unresolved], "ru"), "кофе · 100 · уточни валюту");
  assert.equal(inboxDraftAmounts({ items: [{ amount: 70, currency: "THB" }, { amount: 120, currency: "thb" }] }, "en"), "190 THB");
  assert.equal(inboxDraftAmounts({ items: [{ amount: null, currency: "THB" }] }, "en"), "Check amount");
});

test("updates first inbox item category and marks it reviewed", () => {
  const draft = {
    items: [
      { amount: 70, description: "кофе", category_slug: "other", needs_review: true, confidence: 0.3 },
      { amount: 120, description: "такси", category_slug: "transport", needs_review: false, confidence: 0.9 }
    ]
  };

  const items = updateFirstInboxItemCategory(draft, "food_cafe");

  assert.equal(items[0].category_slug, "food_cafe");
  assert.equal(items[0].needs_review, false);
  assert.equal(items[0].confidence, 0.9);
  assert.equal(items[1].category_slug, "transport");
  assert.notEqual(items, draft.items);
});

test("shows dashboard inbox when there are drafts to review", () => {
  assert.equal(shouldShowInboxOnDashboard([]), false);
  assert.equal(shouldShowInboxOnDashboard([{ id: 1, status: "inbox" }]), true);
});

test("inboxCountLabel formats Russian draft counts with correct pluralization", () => {
  assert.equal(inboxCountLabel(1, "ru"), "Нужно проверить 1 трату");
  assert.equal(inboxCountLabel(2, "ru"), "Нужно проверить 2 траты");
  assert.equal(inboxCountLabel(5, "ru"), "Нужно проверить 5 трат");
  assert.equal(inboxCountLabel(11, "ru"), "Нужно проверить 11 трат");
  assert.equal(inboxCountLabel(21, "ru"), "Нужно проверить 21 трату");
  assert.equal(inboxCountLabel(22, "ru"), "Нужно проверить 22 траты");
  assert.equal(inboxCountLabel(25, "ru"), "Нужно проверить 25 трат");
});

test("inboxCountLabel formats English draft counts with singular/plural", () => {
  assert.equal(inboxCountLabel(1, "en"), "Review 1 expense");
  assert.equal(inboxCountLabel(2, "en"), "Review 2 expenses");
  assert.equal(inboxCountLabel(5, "en"), "Review 5 expenses");
});

test("inboxCountLabel never leaves a bare count placeholder", () => {
  for (const language of ["ru", "en"]) {
    assert.doesNotMatch(inboxCountLabel(2, language), /:\s*\d/);
    assert.doesNotMatch(inboxCountLabel(2, language), /\{count\}/);
  }
  assert.equal(inboxCountLabel(0, "ru"), "Нужно проверить 0 трат");
});

test("inboxSummaryPreview shows the first draft and the remaining count", () => {
  const drafts = [
    { items: [{ description: "молоко", amount: 20, currency: "THB" }] },
    { items: [{ description: "такси", amount: 120, currency: "THB" }] },
    { items: [{ description: "кофе", amount: 80, currency: "THB" }] }
  ];
  const format = (amount, currency) => `${amount} ${currency}`;

  assert.equal(inboxSummaryPreview(drafts.slice(0, 1), "ru", format), "молоко · 20 THB");
  assert.equal(inboxSummaryPreview(drafts, "ru", format), "молоко · 20 THB · + ещё 2");
  assert.equal(inboxSummaryPreview(drafts, "en", format), "молоко · 20 THB · + 2 more");
});
