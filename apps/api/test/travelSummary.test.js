import assert from "node:assert/strict";
import test from "node:test";
import { createRepository } from "../src/repository.js";
import * as reportFormat from "../src/reportFormat.js";
import * as reportService from "../src/reportService.js";

const trip = {
  id: 7, started_at: new Date("2026-03-07T20:00:00Z"), ended_at: new Date("2026-03-09T05:00:00Z"),
  created_at: new Date("2025-06-01T00:00:00Z"), timezone: "America/New_York",
  base_currency: "USD", interface_language: "en"
};
const categories = [
  { category_slug: "food_cafe", base_currency: "USD", total: "125.34" },
  { category_slug: "home", base_currency: "USD", total: "100.11" }
];

function repository({ period = trip, items = categories, home = 350 } = {}) {
  return createRepository({ async query(sql, params) {
    if (sql.includes("JOIN users")) {
      assert.match(sql, /telegram_user_id = \$1/);
      assert.match(sql, /p.id = \$2/);
      assert.deepEqual(params, [100, "9"]);
      return { rows: period ? [period] : [] };
    }
    assert.equal(params[0], trip.id);
    if (sql.includes("no_spending_marks")) {
      assert.match(sql, /travel_periods/);
      assert.deepEqual(params[1], new Date("2026-02-28T05:00:00Z"));
      assert.deepEqual(params[2], new Date("2026-03-07T05:00:00Z"));
      return { rows: home == null ? [] : [{ total: home }] };
    }
    assert.match(sql, /spent_at >= \$2 AND spent_at < \$3/);
    assert.deepEqual(params, [trip.id, period.started_at, period.ended_at]);
    return { rows: items };
  } });
}

test("travel summary uses exact trip instants and three local dates across a DST jump", async () => {
  const summary = await repository().getTravelSummary(100, "9");
  assert.equal(summary.total, 225.45);
  assert.equal(summary.days, 3);
  assert.equal(summary.homeDaily, 50);
  const text = reportFormat.formatTravelSummary(summary);
  assert.match(text, /Mar 7, 2026/);
  assert.match(text, /Mar 9, 2026/);
  assert.match(text, /225.45 USD/);
  assert.match(text, /75.15 USD/);
  assert.match(text, /Food &amp; Cafés — 125.34 USD/);
  assert.match(text, /Home — 100.11 USD/);
  assert.match(text, /50.00 USD/);
  assert.doesNotMatch(text, /food_cafe|<script>/);
});

test("travel summary omits a missing baseline and never pretends all historic base currencies match", async () => {
  const period = { ...trip, interface_language: "ru" };
  const current = await repository({ period, home: null }).getTravelSummary(100, "9");
  assert.match(reportFormat.formatTravelSummary(current), /Еда и кафе/);
  assert.doesNotMatch(reportFormat.formatTravelSummary(current), /До поездки/);
  const mixed = await repository({ period, items: [...categories, { ...categories[0], base_currency: "THB" }] })
    .getTravelSummary(100, "9");
  assert.match(reportFormat.formatTravelSummary(mixed), /разных валютах/);
  assert.doesNotMatch(reportFormat.formatTravelSummary(mixed), /225|350|USD/);
});

test("a trip that predates tracking or has no expenses does not create an invented spending total", async () => {
  for (const [period, message] of [[{ ...trip, started_at: null }, /start time/], [trip, /No expenses/]]) {
    const summary = await repository({ period, items: [] }).getTravelSummary(100, "9");
    const text = reportFormat.formatTravelSummary(summary);
    assert.match(text, message);
    assert.doesNotMatch(text, /USD|Average/);
  }
});

test("the saved end of trip is independent of delivery, and missing ownership cannot send any report", async () => {
  for (const period of [null, trip]) {
    const sent = [];
    const result = await reportService.sendTravelSummary({
      repository: repository({ period }), telegramUserId: 100, endedTripId: "9",
      sendMessage: async (message) => { sent.push(message); throw new Error("simulated failure"); }
    });
    assert.equal(result, "failed");
    assert.equal(sent.length, period ? 1 : 0);
    if (period) assert.equal(sent[0].chatId, 100);
  }
  const result = await reportService.sendTravelSummary({
    repository: repository(), telegramUserId: 100, endedTripId: "9",
    sendMessage: async () => ({ ok: true, result: { message_id: 1 } })
  });
  assert.equal(result, "sent");
});
