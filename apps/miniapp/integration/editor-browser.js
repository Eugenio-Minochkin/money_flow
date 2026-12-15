import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";

let browser;
let dist;
test.before(async () => {
  dist = await mkdtemp(join(tmpdir(), "money-flow-browser-"));
  execFileSync(process.execPath, ["apps/miniapp/build.mjs", "--outdir", dist]);
  browser = await chromium.launch(process.env.MONEY_FLOW_BROWSER === "chromium" ? {} : { channel: "chrome" });
});
test.after(async () => {
  await browser?.close();
  if (dist) await rm(dist, { recursive: true, force: true });
});

const spentAt = "2026-10-31T12:30:45.678Z";
const expense = { id: 1, amount_original: 200, currency_original: "USD", amount_base: 200,
  description: "Monitor", budget_impact: "large_oneoff", category_slug: "electronics", tags: [], spent_at: spentAt };
const draft = { id: 7, version: 1, status: "inbox", items: [
  { amount: 100, currency: null, currency_candidates: ["ARS", "MXN"], review_reason: "currency_ambiguous",
    needs_review: true, description: "Coffee", category_slug: "food_cafe", category_source: "parser", spent_at: spentAt }
] };

async function openApp(t, { query = "", device = "America/New_York", profile = "Asia/Bangkok", api } = {}) {
  const page = await browser.newPage({ timezoneId: device, viewport: { width: 390, height: 844 } });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.clock.setFixedTime(new Date("2026-11-01T03:30:00Z"));
  const user = { base_currency: "USD", display_currency: "USD", timezone: profile, interface_language: "en" };
  const routes = {
    "/api/dashboard": { user, snapshot: { month: 200, monthlyBudget: 1000, display: { currency: "USD" } } },
    "/api/expenses": { expenses: [expense] },
    "/api/drafts/recovery-preview": { drafts: [], totalUnresolved: 0 },
    "/api/drafts/7": { draft },
    "/api/drafts/7/confirm": { expenses: [] },
    "/api/expenses/1": { expense },
    "/api/startup-timing": {},
    "/api/quick-access/events": {}
  };
  await page.route("**/*", async route => {
    const path = new URL(route.request().url()).pathname;
    if (["/", "/app.js", "/styles.css"].includes(path)) {
      return route.fulfill({ path: join(dist, path === "/" ? "index.html" : path.slice(1)) });
    }
    if (path === "/js/telegram-web-app.js") return route.fulfill({ contentType: "text/javascript", body: "" });
    if (api && await api(path, route)) return;
    if (Object.hasOwn(routes, path)) return route.fulfill({ json: routes[path] });
    return route.fulfill({ status: 404, body: "" });
  });
  await page.goto("http://localhost/?telegramUserId=1&" + query);
  await page.locator("#openQuickEntryButton").waitFor();
  return page;
}

async function useTelegramInsets(page) {
  await page.addStyleTag({ content: `:root {
    --tg-content-safe-area-inset-top: 42px;
    --tg-fullscreen-control-extra-top: 57px !important;
    --tg-content-safe-area-inset-bottom: 0px;
    --tg-safe-area-inset-bottom: 34px;
  }` });
}

test("fullscreen content scrolls under Telegram while actions and bottom tabs stay clear", async t => {
  const page = await openApp(t, { query: "view=settings" });
  await useTelegramInsets(page);
  const nav = page.locator(".bottom-tabs");
  const shell = page.locator(".shell");
  const before = await nav.boundingBox();
  assert.ok(before.y + before.height <= 844 - 34, "tabs overlap the home indicator");
  const compact = await shell.boundingBox();
  assert.equal(compact.y, 99);
  const first = page.locator("#settingsTab > :first-child");
  const start = (await first.boundingBox()).y;
  assert.ok(start > 99);
  await page.evaluate(() => document.body.classList.add("is-fullscreen"));
  const frame = await shell.boundingBox();
  assert.equal(frame.y, 0, "scrolling surface should extend to the top edge");
  assert.ok(frame.y + frame.height <= before.y);
  assert.equal((await first.boundingBox()).y, start);
  await shell.evaluate(el => { el.scrollTop = 83; });
  assert.equal((await first.boundingBox()).y, start - 83);
  assert.ok(await shell.evaluate(el => document.elementFromPoint(60, 75) === el),
    "controls behind Telegram must not receive taps");
  await page.mouse.move(195, 75);
  await page.mouse.wheel(0, 50);
  await page.waitForFunction(() => document.querySelector(".shell").scrollTop > 83);
  await page.locator("#budgetInput").evaluate(el => el.scrollIntoView({ block: "start" }));
  assert.ok((await page.locator("#budgetInput").boundingBox()).y >= 99);
  await page.locator("#expenseExportBlock summary").click();
  await shell.evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.ok(await shell.evaluate(el => el.scrollTop > 0 && el.scrollWidth === el.clientWidth));
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  assert.deepEqual(await nav.boundingBox(), before);
  const last = await page.locator("#deleteAccountSection").boundingBox();
  assert.ok(last.y + last.height < before.y);
  await page.locator('[data-tab="plan"]').click();
  assert.equal(await shell.evaluate(el => el.scrollTop), 0);
  assert.deepEqual(await nav.boundingBox(), before);

  const top = (await page.locator("#planTab > :first-child").boundingBox()).y;
  assert.equal(top, start);
  for (const tab of ["dashboard", "history", "settings"]) {
    await page.locator(`[data-tab="${tab}"]`).click();
    assert.equal((await page.locator(`#${tab}Tab > :first-child`).boundingBox()).y, top, tab);
  }
});

test("Plan keeps fields, payment actions and disclosures inside narrow cards", async t => {
  const page = await openApp(t, { api: async (path, route) => {
    if (path !== "/api/dashboard") return false;
    await route.fulfill({ json: {
      user: { base_currency: "THB", display_currency: "USD", timezone: "Asia/Bangkok", interface_language: "ru" },
      snapshot: { month: 200, monthlyBudget: 1000, display: { currency: "USD" } },
      plannedExpenses: [
        { id: 1, amount: 1234567, currency: "THB", recurrence: "monthly", due_day: 22,
          description: "Абонемент на занятия в бассейне", category_slug: "sport_activities" },
        { id: 2, amount: 100, currency: "THB", recurrence: "monthly", due_day: 1, paid_occurrence_dates: ["2026-11-01"],
          description: "Музыка", category_slug: "subscriptions" }
      ]
    } });
    return true;
  } });
  await useTelegramInsets(page);
  await page.locator('[data-tab="plan"]').click();
  const box = selector => page.locator(selector).boundingBox();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 650 });
    const summary = await box(".planned-summary-card");
    await page.locator(".plan-info-disclosure summary").click();
    const info = await box(".plan-info-disclosure__body");
    assert.ok(info.x >= summary.x && info.x + info.width <= summary.x + summary.width);
    await page.locator(".plan-info-disclosure summary").click();

    await page.locator("#reserveSummaryButton").click();
    const amount = await box("#reserveAmountInput");
    assert.equal(await page.locator("#reserveCurrency").innerText(), "THB");
    assert.equal((await box("#reserveTitleInput")).width, amount.width);
    assert.equal((await box("#reserveForm [type=submit]")).width, amount.width);
    await page.locator("#reserveSummaryButton").click();
    await page.locator("#togglePlannedForm").click();
    assert.equal(await page.locator("[name=planned-currency]").inputValue(), "THB");
    assert.equal((await box("[name=planned-currency]")).width, (await box("[name=planned-description]")).width);
    await page.locator("[name=planned-recurrence]").selectOption("one_off");
    assert.ok(await page.locator("[name=planned-due_date]").isVisible());
    assert.equal((await box("#plannedForm [type=submit]")).width, (await box("[name=planned-description]")).width);
    await page.locator("#cancelPlannedForm").click();

    const pay = await box("[data-pay-planned='1']");
    assert.equal(pay.x, (await box("[data-edit-planned='1'] .dashboard-expense-icon")).x);
    const card = page.locator("[data-edit-planned='1']");
    assert.ok(await card.locator(".planned-expense-card__status").evaluate(el =>
      el.clientHeight < 2 * parseFloat(getComputedStyle(el).lineHeight)), "status wraps under a large amount");
    assert.equal(await page.locator("[data-pay-planned='2']").count(), 0);
    assert.ok(await page.locator(".planned-expense-card__status--paid").isVisible());
    await page.locator(".shell").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.locator("[data-planned-overflow] summary").last().click();
    await page.waitForFunction(() => {
      const menu = document.querySelector(".planned-expense-card__menu[open]");
      return menu && menu.getBoundingClientRect().bottom <= document.querySelector(".shell").getBoundingClientRect().bottom;
    });
    const menu = await box(".planned-expense-card__menu[open] .planned-expense-card__overflow");
    assert.ok(await page.locator("[data-undo-planned='2']").isVisible());
    assert.ok(menu.x >= summary.x && menu.x + menu.width <= summary.x + summary.width);
    assert.ok(menu.y + menu.height <= (await box(".bottom-tabs")).y);
    assert.ok(await page.locator("#planTab").evaluate(el => el.scrollWidth === el.clientWidth));
    await page.locator("[data-planned-overflow] summary").last().click();
    await page.locator("[data-edit-planned='1']").click();
    const modal = await box(".edit-modal");
    assert.ok(modal.y >= 99 && modal.y + modal.height <= 650 - 34, "editor overlaps system controls");
    assert.equal(await page.locator("[name=planned-amount]").inputValue(), "1234567");
    await page.locator("#closeEditModalButton").click();
  }
});

test("currency settings show the budget unit and keep the secondary currency switch with its picker", async t => {
  const page = await openApp(t, { query: "view=settings" });
  await page.setViewportSize({ width: 375, height: 812 });
  assert.match(await page.locator("label:has(#budgetInput)").innerText(), /USD/);
  const picker = page.locator("#displayCurrencyPicker");
  await picker.locator("summary").click();
  assert.equal(await picker.locator("#displayCurrencyFollowsBaseInput").isVisible(), true);
  assert.equal(await page.locator("#displayCurrencyInput option:checked").innerText(), "USD — US Dollar");
  await page.locator("#travelCurrencyPicker summary").click();
  assert.equal(await picker.locator("#displayCurrencyInput").isVisible(), false);
  assert.equal(await page.locator("#travelCurrencyInput").isVisible(), true);
  assert.equal(await page.locator("#travelCurrencySearch").evaluate(el => getComputedStyle(el).fontSize), "16px");
});

test("switching to budget currency only keeps the custom value and restores it if saving fails", async t => {
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path === "/api/dashboard") {
      await route.fulfill({ json: {
        user: { base_currency: "THB", display_currency: "USD", travel_currency: "INR", interface_language: "en" },
        snapshot: { baseCurrency: "THB", month: 400, monthlyBudget: 800,
          display: { currency: "USD", month: 0, monthEstimateAvailable: false } }
      } });
    } else if (path === "/api/settings") {
      await route.fulfill({ status: 500, json: { error: "failed" } });
    } else return false;
    return true;
  } });
  await page.locator("#displayCurrencyPicker summary").click();
  const request = page.waitForRequest(req => new URL(req.url()).pathname === "/api/settings");
  await page.locator("#displayCurrencyFollowsBaseInput").click();
  const { settings } = (await request).postDataJSON();
  assert.equal(settings.displayCurrencyFollowsBase, true);
  assert.equal(settings.displayCurrency, "USD");
  await page.locator("#displayCurrencyInput").waitFor();
  assert.equal(await page.locator("#displayCurrencySummary").innerText(), "USD");
  await page.locator('[data-tab="dashboard"]').click();
  assert.equal(await page.locator("#travelStatus").isVisible(), true);
  assert.equal(await page.locator("#travelMonth").isVisible(), false);
});

test("choosing a time zone sends the selected value and clears the search", async t => {
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path !== "/api/settings") return false;
    await route.fulfill({ json: { user: { base_currency: "USD", display_currency: "USD", timezone: "Europe/Paris" } } });
    return true;
  } });
  const picker = page.locator("#timezonePickerButton");
  await picker.click();
  const first = page.locator("#timezoneOptions button").first();
  assert.ok(await first.evaluate(el => el.scrollHeight <= el.clientHeight), "time zone row clips the region");
  await page.locator("#timezoneSearch").fill("Paris");
  const saved = page.waitForRequest(request => new URL(request.url()).pathname === "/api/settings");
  await page.locator('[data-timezone="Europe/Paris"]').click();
  assert.equal((await saved).postDataJSON().settings.timezone, "Europe/Paris");
  assert.match(await picker.innerText(), /Paris/);
  assert.equal(await picker.getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator("#timezoneSearch").inputValue(), "");
});

test("travel mode saves independently, shows the month equivalent and restores a failed change", async t => {
  let travel = null;
  const writes = [];
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path === "/api/dashboard") {
      await route.fulfill({ json: {
        user: { base_currency: "THB", display_currency: "USD", travel_currency: travel, interface_language: "ru" },
        snapshot: { baseCurrency: "THB", month: 400, monthlyBudget: 800, display: { currency: "USD", month: 12.5 } }
      } });
    } else if (path.startsWith("/api/settings")) {
      const body = route.request().postDataJSON();
      writes.push([path, route.request().method(), body]);
      if (body.travelCurrency === "IDR") await route.fulfill({ status: 500, json: { error: "failed" } });
      else {
        travel = body.travelCurrency;
        await route.fulfill({ json: { travelCurrency: travel } });
      }
    } else return false;
    return true;
  } });
  const picker = page.locator("#travelCurrencyPicker summary");
  const select = page.locator("#travelCurrencyInput");
  await picker.click();
  assert.equal(await select.inputValue(), "");
  await page.locator("#travelCurrencySearch").fill("Индия");
  await select.selectOption("INR");
  await page.locator("#travelCurrencySummary").filter({ hasText: "INR" }).waitFor();
  assert.match(await select.locator("option:checked").textContent(), /^INR — индийская рупия$/i);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], ["/api/settings/travel-currency", "PATCH", { telegramUserId: "1", travelCurrency: "INR" }]);
  await page.reload();
  await page.locator('[data-tab="dashboard"]').click();
  const trip = page.locator("#travelStatus");
  await trip.waitFor();
  assert.match(await trip.innerText(), /без валюты.*INR/i);
  assert.doesNotMatch(await trip.innerText(), /USD/);
  const month = page.locator(".hero-metric #travelMonth");
  assert.match(await month.innerText(), /за весь месяц/i);
  assert.match(await month.innerText(), /12[,.]50 USD/);
  assert.match(await page.locator("#quickEntryText").getAttribute("placeholder"), /INR/);
  await trip.click();
  assert.match(await page.locator("#travelHint").innerText(), /200 INR/);
  await select.selectOption("IDR");
  await page.waitForFunction(() => document.querySelector("#travelCurrencyInput").value === "INR");
  assert.equal(await page.locator("#baseCurrencyInput").inputValue(), "THB");
  assert.equal(await page.locator("#displayCurrencyInput").inputValue(), "USD");
  await page.locator("#endTravelButton").click();
  await page.locator("#travelCurrencySummary").filter({ hasText: "Выкл" }).waitFor();
  await page.locator('[data-tab="dashboard"]').click();
  assert.equal(await trip.isVisible(), false);
  assert.equal(await month.isVisible(), false);
  assert.equal(writes.at(-1)[2].travelCurrency, null);
  assert.doesNotMatch(await page.locator("#quickEntryText").getAttribute("placeholder"), /INR/);
});

test("Siri setup discards an expired preparation and can activate a fresh key", async t => {
  const activations = [];
  let prepared = 0;
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path === "/api/quick-access") await route.fulfill({ json: { iosShortcutUrl: "https://www.icloud.com/shortcuts/example" } });
    else if (path === "/api/quick-access-token-preparations") {
      await route.fulfill({ json: { preparationId: ++prepared, token: "synthetic-" + prepared } });
    } else if (path.endsWith("/activate")) {
      activations.push(path);
      if (activations.length === 1) await route.fulfill({ status: 409, json: { error: "quick_access_preparation_expired" } });
      else await route.fulfill({ json: { ok: true } });
    } else return false;
    return true;
  } });
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => { throw new Error("denied"); } } });
    window.Telegram = { WebApp: { openLink: () => { throw new Error("opening blocked"); } } };
  });
  await page.locator("#openShortcutSetupButton").click();
  for (const id of [1, 2]) {
    await page.locator("#shortcutSetupPrimaryButton").click();
    await page.locator("#copyShortcutKeyButton").click();
    await page.locator("#showShortcutKeyButton").click();
    const field = page.locator("#shortcutKeyFallbackValue");
    assert.equal(await field.inputValue(), "synthetic-" + id);
    await page.locator("#openShortcutAfterManualCopyButton").click();
    await page.locator("#shortcutSetupErrorState").waitFor();
    assert.equal(await field.inputValue(), "");
    assert.match(await page.locator("#shortcutSetupErrorState").innerText(), id === 1 ? /new key/i : /open shortcut/i);
    assert.equal(activations.at(-1), "/api/quick-access-token-preparations/" + id + "/activate");
  }
  assert.equal(await page.locator("#installShortcutLink").isVisible(), true);
  assert.equal(activations.length, 2);
});

test("Siri setup shows a missing installation link without claiming the Shortcut is ready", async t => {
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path !== "/api/quick-access") return false;
    await route.fulfill({ json: { iosShortcutUrl: null, shortcutConfigured: true } });
    return true;
  } });
  await page.locator("#openShortcutSetupButton").click();
  await page.locator("#shortcutSetupUnavailableState").waitFor();
  assert.equal(await page.locator("#quickAccessConfiguredBadge").isVisible(), false);
  assert.match(await page.locator("#shortcutSetupUnavailableState").innerText(), /iCloud/);
  assert.equal(await page.locator("#shortcutSetupPrimaryButton").isVisible(), false);
});

test("closing Siri setup discards a preparation that arrives after reopening", async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path === "/api/quick-access") await route.fulfill({ json: { iosShortcutUrl: "https://www.icloud.com/shortcuts/example" } });
    else if (path === "/api/quick-access-token-preparations") {
      await pending;
      await route.fulfill({ json: { preparationId: 1, token: "synthetic" } });
    } else return false;
    return true;
  } });
  await page.locator("#openShortcutSetupButton").click();
  await page.locator("#shortcutSetupPrimaryButton").click();
  await page.locator("#closeShortcutSetupButton").click();
  await page.locator("#openShortcutSetupButton").click();
  release();
  await page.locator("#shortcutSetupPrimaryButton:enabled").waitFor({ state: "attached" });
  assert.equal(await page.locator("#shortcutSetupPreparedState").isVisible(), false);
});

test("full draft editor requires an explicit candidate before confirming pesos", async t => {
  const page = await openApp(t, { query: "draftId=7" });
  const currency = page.locator("[name=draft-0-currency]");
  await currency.waitFor({ state: "attached" });
  assert.equal(await currency.inputValue(), "");
  assert.deepEqual(await currency.locator("option").evaluateAll(nodes => nodes.map(n => n.value)), ["", "ARS", "MXN"]);
  const writes = [];
  page.on("request", request => { if (request.method() === "PATCH") writes.push(request.postDataJSON()); });
  await page.locator("#confirmDraftButton").click();
  assert.equal(await currency.evaluate(el => el.validity.valueMissing), true);
  await currency.selectOption("MXN");
  const confirmation = page.waitForRequest("**/api/drafts/7/confirm");
  await page.locator("#confirmDraftButton").click();
  await confirmation;
  assert.deepEqual(writes.map(body => body.items[0].currency), ["MXN"]);
});

test("quick review offers the same explicit currency choice", async t => {
  const page = await openApp(t, { api: async (path, route) => {
    if (path !== "/api/quick-entry") return false;
    await route.fulfill({ json: { draft } });
    return true;
  } });
  await page.locator("#openQuickEntryButton").click();
  await page.locator("#quickEntryText").fill("coffee 100 pesos");
  await page.locator("#quickEntrySubmit").click();
  await page.locator("#quickCaptureReviewSubmit").waitFor();
  const currency = page.locator("#quickCaptureReview select[name$='-currency']");
  assert.equal(await currency.count(), 1);
  assert.equal(await currency.inputValue(), "");
  assert.deepEqual(await currency.locator("option").evaluateAll(nodes => nodes.map(n => n.value)), ["", "ARS", "MXN"]);
  await currency.selectOption("ARS");
  const patch = page.waitForRequest(request => request.method() === "PATCH");
  await page.locator("#quickCaptureReviewSubmit").click();
  assert.equal((await patch).postDataJSON().items[0].currency, "ARS");
});

test("Inbox category edits retain the pending currency choice, and Confirm opens its editor", async t => {
  const inboxDraft = { ...draft, created_at: spentAt };
  const page = await openApp(t, { api: async (path, route) => {
    if (path !== "/api/drafts/recovery-preview") return false;
    await route.fulfill({ json: { drafts: [inboxDraft], reviewDraftIds: [draft.id], reviewCount: 1, totalUnresolved: 1 } });
    return true;
  } });
  const row = page.locator("#dashboardInboxDrafts [data-draft-row]");
  const patch = page.waitForRequest(request => request.method() === "PATCH");
  await row.locator("[data-inbox-category=transport]").click();
  const body = (await patch).postDataJSON();
  assert.equal(body.expectedVersion, draft.version);
  assert.equal(body.items[0].category_slug, "transport");
  assert.equal(body.items[0].currency, null);
  await row.locator("[data-confirm-draft]").click();
  assert.equal(await page.locator("[name=draft-0-currency]").inputValue(), "");
});

test("reopening Quick Capture after a lost response replays one operation; a new entry gets a new key", async t => {
  const keys = [];
  const page = await openApp(t, { api: async (path, route) => {
    if (path !== "/api/quick-entry") return false;
    keys.push(route.request().postDataJSON().clientRequestId);
    if (keys.length === 1) await route.abort("failed");
    else await route.fulfill({ json: { saved: { expenses: [expense] } } });
    return true;
  } });
  const open = page.locator("#openQuickEntryButton");
  const submit = page.locator("#quickEntrySubmit");
  await open.click();
  await page.locator("#quickEntryText").fill("coffee 20 USD");
  await submit.click();
  await page.locator("#quickEntryStatus").getByText(/reach the server/).waitFor();
  await page.locator("#quickEntryBackdrop").click({ position: { x: 10, y: 10 } });
  await open.click();
  await page.locator("#quickEntryText").fill("coffee 20 USD ");
  await submit.click();
  await page.locator("#quickEntrySheet").waitFor({ state: "hidden" });
  assert.equal(keys[0], keys[1]);
  await page.locator("#toast").waitFor({ state: "hidden", timeout: 10_000 });
  await open.click();
  await page.locator("#quickEntryText").fill("coffee 20 USD");
  await submit.click();
  await page.locator("#quickEntrySheet").waitFor({ state: "hidden" });
  assert.notEqual(keys[2], keys[1]);
});

test("history description edits preserve impact and the exact instant with a different device timezone", async t => {
  const page = await openApp(t, { query: "view=history" });
  await page.locator("#historyList [data-edit-expense]").click();
  await page.locator("[name=expense-description]").fill("Edited monitor");
  const patch = page.waitForRequest(request => request.method() === "PATCH");
  await page.locator("#expenseForm button[type=submit]").click();
  const item = (await patch).postDataJSON().expense;
  assert.equal(item.budget_impact, "large_oneoff");
  assert.equal(item.spent_at, spentAt);
});

test("retrying a review after the confirm response is lost recovers the saved receipt", async t => {
  let confirmed = false;
  const versions = [];
  const page = await openApp(t, { api: async (path, route) => {
    if (path === "/api/quick-entry") await route.fulfill({ json: { draft } });
    else if (path === "/api/drafts/7" && route.request().method() === "PATCH") {
      if (confirmed) await route.fulfill({ status: 409, json: { error: "draft_already_confirmed" } });
      else await route.fulfill({ json: { draft: { ...draft, version: 2, items: route.request().postDataJSON().items } } });
    } else if (path === "/api/drafts/7/confirm") {
      versions.push(route.request().postDataJSON().expectedVersion);
      if (confirmed) await route.fulfill({ json: { expenses: [expense], alreadySaved: true } });
      else { confirmed = true; await route.abort("failed"); }
    } else return false;
    return true;
  } });
  await page.locator("#openQuickEntryButton").click();
  await page.locator("#quickEntryText").fill("coffee 100 pesos");
  await page.locator("#quickEntrySubmit").click();
  await page.locator("#quickCaptureReview select[name$='-currency']").selectOption("MXN");
  await page.locator("#quickCaptureReviewSubmit").click();
  await page.locator("#quickCaptureReviewStatus:not(:empty)").waitFor();
  await page.locator("#quickCaptureReviewSubmit").click();
  await page.locator("#quickEntrySheet").waitFor({ state: "hidden" });
  assert.deepEqual(versions, [2, 2]);
});

test("edited wall time uses the profile timezone across a month boundary", async t => {
  const page = await openApp(t, { query: "view=history" });
  await page.locator("#historyList [data-edit-expense]").click();
  await page.locator("#expenseForm summary").click();
  await page.locator("[name=expense-spent_at]").fill("2026-11-01T00:15");
  const patch = page.waitForRequest(request => request.method() === "PATCH");
  await page.locator("#expenseForm button[type=submit]").click();
  assert.equal((await patch).postDataJSON().expense.spent_at, "2026-10-31T17:15:00.000Z");
});

test("dashboard uses the profile day for one-off payments while the device is still in October", async t => {
  const page = await openApp(t, { api: async (path, route) => {
    if (path !== "/api/dashboard") return false;
    await route.fulfill({ json: { user: { timezone: "Asia/Bangkok", interface_language: "en", base_currency: "USD" },
      snapshot: { month: 0, display: {} }, plannedExpenses: [{ id: 9, amount: 20, currency: "USD",
        description: "Rent", recurrence: "one_off", due_date: "2026-11-01", category_slug: "home" }] } });
    return true;
  } });
  await page.locator("#safeToSpend").waitFor();
  assert.equal(await page.locator("#plannedNotice [data-occurrence-date='2026-11-01']").count(), 1);
});
