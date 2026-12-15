import assert from "node:assert/strict";
import test from "node:test";

import { createExpenseDraftFromText, createMiniAppQuickCaptureDraft, createShortcutExpenseDraft, createTelegramExpenseDraft, ExpenseTextNotRecognizedError } from "../src/expenseDraftService.js";
import { createExpenseParser } from "../src/expenseParser.js";

test("purchase questions cannot be saved as expenses outside chat either", async () => {
  await assert.rejects(createExpenseDraftFromText({
    user: { base_currency: "THB" }, text: "Если куплю кофе за 200 бат?",
    expenseParser: { parse: () => assert.fail("a preview must never enter capture") }
  }), { code: "purchase_preview_only" });
});

test("travel mode defaults only unqualified expenses in Telegram, Mini App and Shortcuts", async () => {
  const claim = async () => ({ state: "claimed", claimVersion: 1 });
  const complete = async ({ items }) => ({ draft: { items } });
  const repository = {
    createDraft: async () => ({ id: 42 }),
    claimShortcutRequest: claim, completeShortcutRequest: complete,
    claimMiniAppQuickCaptureRequest: claim, completeMiniAppQuickCaptureRequest: complete
  };
  const expenseParser = createExpenseParser();
  for (const capture of [createTelegramExpenseDraft, createMiniAppQuickCaptureDraft, createShortcutExpenseDraft]) {
    for (const [travel, text, expected] of [
      ["INR", "кофе 200", "INR"], ["IDR", "кофе 25000", "IDR"],
      ["INR", "кофе 50 бат", "THB"], ["INR", "кофе 5 долларов", "USD"],
      ["INR", "кофе 25000 индонезийских рупий", "IDR"], ["IDR", "кофе 200 ₹", "INR"],
      ["INR", "кофе 200 рупий", null], [null, "кофе 200", "THB"]
    ]) {
      const user = { id: 7, base_currency: "THB", travel_currency: travel, display_currency: "USD" };
      const { draft } = await capture({ user, tokenId: 9, clientRequestId: "trip", text, expenseParser, repository });
      assert.equal(draft.items[0].currency, expected, `${capture.name} ${text}`);
      if (!expected) assert.equal(draft.items[0].needs_review, true);
    }
  }
});

test("shared expense draft service creates the parser draft and records only safe source metadata", async () => {
  const calls = [];
  const draft = await createExpenseDraftFromText({
    user: { id: 7, base_currency: "THB", timezone: "Asia/Bangkok" },
    text: "coffee 120 baht",
    source: "miniapp",
    expenseParser: { parse: async () => ({ expenses: [{ description: "coffee", amount: 120 }] }) },
    repository: {
      createDraft: async (...args) => { calls.push(["draft", ...args]); return { id: 42 }; },
      recordAppEvent: async (...args) => calls.push(["event", ...args])
    }
  });
  assert.deepEqual(draft, { id: 42, items: [{ description: "coffee", amount: 120 }] });
  assert.deepEqual(calls, [
    ["draft", 7, "coffee 120 baht", [{ description: "coffee", amount: 120 }]],
    ["event", 7, "quick_entry_draft_created", { source: "miniapp" }]
  ]);
});

test("shared expense draft service pins paid usage to the internal user", async () => {
  let receivedOptions;
  await createExpenseDraftFromText({
    user: { id: 7, base_currency: "THB", timezone: "Asia/Bangkok" },
    text: "thing 80",
    source: "telegram",
    parserOptions: { rolloutUserId: 900001, usageUserId: 900001 },
    expenseParser: {
      async parse(_text, options) {
        receivedOptions = options;
        return { expenses: [{ description: "thing", amount: 80 }] };
      }
    },
    repository: { async createDraft() { return { id: 42 }; } }
  });

  assert.equal(receivedOptions.userId, 7);
  assert.equal(receivedOptions.rolloutUserId, 900001);
  assert.equal(receivedOptions.usageUserId, 7);
});

test("shared expense draft service rejects parser results without ordinary expenses", async () => {
  await assert.rejects(
    () => createExpenseDraftFromText({
      user: { id: 7 }, text: "hello", source: "ios_shortcut",
      expenseParser: { parse: async () => ({ expenses: [] }) }, repository: {}
    }),
    ExpenseTextNotRecognizedError
  );
});

test("Shortcut completed replay is returned before the parser is invoked", async () => {
  let parserCalls = 0;
  const result = await createShortcutExpenseDraft({
    user: { id: 7 }, tokenId: 9, clientRequestId: "request-123", text: "coffee 120",
    expenseParser: { parse: async () => { parserCalls += 1; return { expenses: [] }; } },
    repository: {
      claimShortcutRequest: async () => {
        return { state: "completed", draft: { id: 42, items: [{ description: "coffee", amount: 120 }] } };
      }
    }
  });
  assert.equal(parserCalls, 0);
  assert.equal(result.draft.id, 42);
});

test("Shortcut concurrent request waits for the completed draft without invoking the parser", async () => {
  let parserCalls = 0;
  const result = await createShortcutExpenseDraft({
    user: { id: 7 }, tokenId: 9, clientRequestId: "request-other-process", text: "coffee 120",
    expenseParser: { parse: async () => { parserCalls += 1; return { expenses: [] }; } },
    repository: {
      claimShortcutRequest: async () => ({ state: "processing" }),
      waitForShortcutRequest: async () => ({ state: "completed", draft: { id: 46, items: [{ description: "coffee", amount: 120 }] } })
    }
  });
  assert.equal(parserCalls, 0);
  assert.equal(result.draft.id, 46);
  assert.equal(result.replayed, true);
});

test("Shortcut parser failure releases a processing claim for a later retry", async () => {
  const calls = [];
  let claims = 0;
  let parserFails = true;
  const repository = {
    claimShortcutRequest: async () => { claims += 1; return { state: "claimed", claimVersion: claims }; },
    releaseShortcutRequest: async (...args) => calls.push(args),
    completeShortcutRequest: async ({ items, claimVersion }) => ({ draft: { id: 45, items, claimVersion } })
  };
  const input = {
    user: { id: 7 }, tokenId: 9, clientRequestId: "request-456", text: "coffee 120", repository,
    expenseParser: { parse: async () => {
      if (parserFails) throw new Error("parser unavailable");
      return { expenses: [{ description: "coffee", amount: 120 }] };
    } }
  };
  await assert.rejects(
    () => createShortcutExpenseDraft(input),
    /parser unavailable/
  );
  assert.deepEqual(calls, [[9, 7, "request-456", 1]]);
  assert.equal(claims, 1);
  parserFails = false;
  const retry = await createShortcutExpenseDraft(input);
  assert.equal(retry.draft.id, 45);
  assert.equal(retry.draft.claimVersion, 2);
  assert.equal(claims, 2);
});

test("Shortcut parses after a short-lived claim and before the persistence transaction", async () => {
  let transactionOpen = false;
  const result = await createShortcutExpenseDraft({
    user: { id: 7 }, tokenId: 9, clientRequestId: "request-transaction-boundary", text: "coffee 120",
    expenseParser: { parse: async () => {
      assert.equal(transactionOpen, false);
      return { expenses: [{ description: "coffee", amount: 120 }] };
    } },
    repository: {
      claimShortcutRequest: async () => ({ state: "claimed" }),
      completeShortcutRequest: async ({ items }) => {
        transactionOpen = true;
        assert.deepEqual(items, [{ description: "coffee", amount: 120 }]);
        return { draft: { id: 43, items } };
      }
    }
  });
  assert.equal(result.draft.id, 43);
});

test("Same-process concurrent Shortcut retries share one parser call and draft", async () => {
  let parserCalls = 0;
  let resolveParser;
  const parserDone = new Promise((resolve) => { resolveParser = resolve; });
  const repository = {
    claimShortcutRequest: async () => ({ state: "claimed" }),
    completeShortcutRequest: async ({ items }) => ({ draft: { id: 44, items } }),
    recordAppEvent: async () => {}
  };
  const input = {
    user: { id: 7 }, tokenId: 9, clientRequestId: "request-concurrent", text: "coffee 120", repository,
    expenseParser: { parse: async () => {
      parserCalls += 1;
      await parserDone;
      return { expenses: [{ description: "coffee", amount: 120 }] };
    } }
  };
  const first = createShortcutExpenseDraft(input);
  const second = createShortcutExpenseDraft(input);
  resolveParser();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(parserCalls, 1);
  assert.equal(firstResult.draft.id, 44);
  assert.equal(secondResult.draft.id, 44);
  assert.equal(firstResult.replayed, false);
  assert.equal(secondResult.replayed, true);
});

test("Mini App Quick Capture replays a completed user request without parsing another draft", async () => {
  let parserCalls = 0;
  const result = await createMiniAppQuickCaptureDraft({
    user: { id: 7 }, clientRequestId: "miniapp-request-123", text: "coffee 120",
    expenseParser: { parse: async () => { parserCalls += 1; return { expenses: [] }; } },
    repository: {
      claimMiniAppQuickCaptureRequest: async () => ({
        state: "completed", draft: { id: 42, items: [{ description: "coffee", amount: 120 }] }
      })
    }
  });

  assert.equal(parserCalls, 0);
  assert.equal(result.replayed, true);
  assert.equal(result.draft.id, 42);
});

test("concurrent Mini App Quick Capture retries share one parser call and draft", async () => {
  let parserCalls = 0;
  let resolveParser;
  const parserDone = new Promise((resolve) => { resolveParser = resolve; });
  const input = {
    user: { id: 7 }, clientRequestId: "miniapp-request-concurrent", text: "coffee 120",
    expenseParser: { parse: async () => {
      parserCalls += 1;
      await parserDone;
      return { expenses: [{ description: "coffee", amount: 120 } ] };
    } },
    repository: {
      claimMiniAppQuickCaptureRequest: async () => ({ state: "claimed", claimVersion: 1 }),
      completeMiniAppQuickCaptureRequest: async ({ items }) => ({ draft: { id: 44, items } }),
      recordAppEvent: async () => {}
    }
  };

  const first = createMiniAppQuickCaptureDraft(input);
  const second = createMiniAppQuickCaptureDraft(input);
  resolveParser();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(parserCalls, 1);
  assert.equal(firstResult.draft.id, 44);
  assert.equal(secondResult.draft.id, 44);
});

test("Telegram completed message replay returns its original draft without parsing", async () => {
  let parserCalls = 0;
  const result = await createTelegramExpenseDraft({
    user: { id: 7 }, chatId: 10, messageId: 55, text: "coffee 120",
    expenseParser: { parse: async () => { parserCalls += 1; return { expenses: [] }; } },
    repository: {
      claimTelegramExpenseCapture: async () => ({
        state: "completed",
        draft: { id: 42, items: [{ description: "coffee", amount: 120 }] }
      })
    }
  });

  assert.equal(parserCalls, 0);
  assert.equal(result.replayed, true);
  assert.equal(result.draft.id, 42);
});

test("concurrent Telegram delivery shares one parser call and one draft", async () => {
  let parserCalls = 0;
  let resolveParser;
  const parserDone = new Promise((resolve) => { resolveParser = resolve; });
  const input = {
    user: { id: 7 }, chatId: 10, messageId: 56, text: "coffee 120",
    expenseParser: { parse: async () => {
      parserCalls += 1;
      await parserDone;
      return { expenses: [{ description: "coffee", amount: 120 }] };
    } },
    repository: {
      claimTelegramExpenseCapture: async () => ({ state: "claimed", claimVersion: 1 }),
      completeTelegramExpenseCapture: async ({ items }) => ({ draft: { id: 44, items } }),
      releaseTelegramExpenseCapture: async () => {}
    }
  };

  const first = createTelegramExpenseDraft(input);
  const second = createTelegramExpenseDraft(input);
  resolveParser();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(parserCalls, 1);
  assert.equal(firstResult.draft.id, 44);
  assert.equal(secondResult.draft.id, 44);
  assert.equal(firstResult.replayed, false);
  assert.equal(secondResult.replayed, true);
});


test("Telegram draft creation waits for the mutation barrier before persisting", async () => {
  let releaseBarrier;
  const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
  let persisted = false;
  const operation = createTelegramExpenseDraft({
    user: { id: 7 }, chatId: 10, messageId: 58, text: "coffee 120",
    expenseParser: { parse: async () => ({ expenses: [{ description: "coffee", amount: 120 }] }) },
    repository: {
      claimTelegramExpenseCapture: async () => ({ state: "claimed", claimVersion: 3 }),
      completeTelegramExpenseCapture: async ({ claimVersion }) => {
        assert.equal(claimVersion, 3);
        persisted = true;
        return { draft: { id: 45, items: [{ description: "coffee", amount: 120 }] } };
      },
      releaseTelegramExpenseCapture: async () => {}
    },
    onBeforePersist: () => barrier
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(persisted, false);
  releaseBarrier();
  const result = await operation;
  assert.equal(persisted, true);
  assert.equal(result.draft.id, 45);
});

test("Telegram pre-persist safety hook can persist a review marker with the draft", async () => {
  let storedItems;
  const result = await createExpenseDraftFromText({
    user: { id: 7 }, text: "coffee 120", source: "telegram",
    expenseParser: { parse: async () => ({ expenses: [{ description: "coffee", amount: 120, currency: "THB" }] }) },
    repository: { createDraft: async (_userId, _sourceText, items) => { storedItems = items; return { id: 47, items }; } },
    onBeforePersist: async ({ items }) => ({ items: items.map((item) => ({ ...item, needs_review: true })) })
  });

  assert.equal(storedItems[0].needs_review, true);
  assert.equal(result.items[0].needs_review, true);
});
