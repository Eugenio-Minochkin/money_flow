import test from "node:test";
import assert from "node:assert/strict";
import * as budget from "../src/budget.js";

const snapshot = Object.freeze({ freeRemaining: 16200, reserve: { amount: 3000 }, daysLeftInMonth: 17 });

test("purchase preview protects planned money and separates reserve use from overspending", () => {
  assert.equal(typeof budget.previewPurchase, "function");
  assert.deepEqual(budget.previewPurchase(snapshot, 3000), {
    free: 13200, reserveLeft: 3000, reserveUsed: 0, shortfall: 0, perDay: 825
  });
  assert.deepEqual(budget.previewPurchase(snapshot, 16500), {
    free: 0, reserveLeft: 2700, reserveUsed: 300, shortfall: 0, perDay: 0
  });
  assert.deepEqual(budget.previewPurchase(snapshot, 20000), {
    free: 0, reserveLeft: 0, reserveUsed: 3000, shortfall: 800, perDay: 0
  });
});

test("purchase preview handles an already depleted reserve, cents and the last day", () => {
  assert.equal(typeof budget.previewPurchase, "function");
  assert.deepEqual(budget.previewPurchase({ ...snapshot, freeRemaining: -2700, daysLeftInMonth: 1 }, 301.15), {
    free: 0, reserveLeft: 0, reserveUsed: 300, shortfall: 1.15, perDay: null
  });
  for (const amount of [0, -1, NaN, Infinity, 1.111, 1e16]) assert.equal(budget.previewPurchase(snapshot, amount), null);
  assert.equal(budget.previewPurchase({ daysLeftInMonth: 3 }, 1), null);
  assert.equal(budget.previewPurchase({ freeRemaining: 1.02, daysLeftInMonth: 4, baseCurrency: "USD" }, 0.01).perDay, 0.33);
});
