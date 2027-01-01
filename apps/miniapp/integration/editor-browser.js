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

test("Dashboard and History distinguish draft and item counts without inventing exchange rates", async t => {
  const mixed = { ...draft, id: 8, created_at: spentAt, items: [
    { amount: 10, currency: "USD", description: "Lunch" },
    { amount: 200, currency: "THB", description: "Taxi" }
  ] };
  const safe = { ...draft, id: 9, created_at: spentAt, items: [{ amount: 7, currency: "USD", description: "Tea" }] };
  const page = await openApp(t, { api: async (path, route) => {
    if (path !== "/api/drafts/recovery-preview") return false;
    await route.fulfill({ json: {
      drafts: [{ ...draft, created_at: spentAt }, mixed, safe], totalUnresolved: 3, itemCount: 4, safeCount: 1, safeDraftIds: [9],
      reviewCount: 2, reviewDraftIds: [7, 8], requiresInputDraftIds: [7], requiresInputItemCount: 1, acceptItemCount: 3
    } });
    return true;
  } });
  const summary = page.locator("#dashboardInboxBlock summary");
  await summary.waitFor();
  assert.match(await summary.innerText(), /4 expenses in 3 drafts/);
  assert.equal(await page.locator("#dashboardInboxDrafts").isVisible(), false);
  assert.equal(await page.locator("#saveSafeDraftsButton").isVisible(), true);
  await summary.click();
  const preview = await page.locator("#dashboardInboxDrafts").innerText();
  assert.match(preview, /10,00 USD \+ 200 THB/);
  assert.match(preview, /100 · choose currency/);
  assert.doesNotMatch(preview, /210,00 USD|100,00 USD/);
  await page.locator("[data-tab=history]").click();
  await page.locator("#reviewDraftsOneByOneButton").click();
  assert.equal(await page.locator("#inboxTitle").innerText(), "4 expenses in 3 drafts");
  assert.match(await page.locator("#inboxDrafts").innerText(), /100 · choose currency/);
});

test("Dashboard drilldown opens top expenses and starts a fresh month for a category", async t => {
  const monitor = { ...expense, amount_base: 18300000, category_slug: "gear" };
  const taxi = { ...expense, id: 2, description: "Taxi", category_slug: "transport", budget_impact: "regular" };
  const queries = [];
  const page = await openApp(t, { query: "view=history&period=custom&fromDate=2026-10-01&toDate=2026-10-31&category=transport",
    api: async (path, route) => {
      if (path === "/api/dashboard") {
        await route.fulfill({ json: { user: { base_currency: "IDR", interface_language: "ru" },
          snapshot: { baseCurrency: "IDR", monthlyBudget: 20000000, month: 18300200 },
          analytics: { largestWeek: taxi, largestMonth: monitor },
          topCategories: [{ category_slug: "gear", total: 18300000 }] } });
      } else if (path === "/api/expenses") {
        queries.push(new URL(route.request().url()).searchParams);
        await route.fulfill({ json: { expenses: [monitor, taxi] } });
      } else return false;
      return true;
    } });
  await page.setViewportSize({ width: 320, height: 667 });
  await page.locator("#historyList [data-edit-expense='2']").waitFor();
  await page.locator("#historyRefinements summary").click();
  await page.locator("#historyImpact").selectOption("regular");
  await page.locator("#historySearch").fill("Taxi");
  await page.locator("[data-tab=dashboard]").click();
  await page.locator("#activityDisclosure summary").click();
  await page.locator("#largestExpenses [data-edit-expense='1']").click();
  assert.equal(await page.locator("#expenseForm [name$='-budget_impact']").inputValue(), "large_oneoff");
  await page.locator("#closeEditModalButton").click();
  await page.locator("#categoriesDisclosure summary").click();
  assert.ok(await page.locator("#dashboardTab").evaluate(el => el.scrollWidth === el.clientWidth));
  await page.locator("#topCategories button").first().click();
  await page.locator("#historyList [data-edit-expense='1']").waitFor();
  assert.equal(await page.locator("#historyList [data-edit-expense]").count(), 1);
  assert.equal(queries.length, 2);
  assert.equal(queries[1].get("period"), "month");
  assert.equal(queries[1].get("search"), "");
  assert.equal(queries[1].has("fromDate"), false);
});

test("History remains usable when draft recovery fails and retries independently", async t => {
  let attempts = 0;
  let savedReads = 0;
  const page = await openApp(t, { query: "view=history", api: async (path, route) => {
    if (path === "/api/expenses") savedReads++;
    if (path !== "/api/drafts/recovery-preview") return false;
    await route.fulfill(++attempts === 1 ? { status: 500, json: { error: "failed" } } : { json: { drafts: [] } });
    return true;
  } });
  await page.locator("#historyList [data-edit-expense]").waitFor();
  assert.match(await page.locator("#historyPeriodSummary").innerText(), /200,00 USD/);
  await page.locator("#retryHistoryInbox").click();
  await page.locator("#historyInboxError").waitFor({ state: "hidden" });
  assert.equal(savedReads, 1);
  assert.equal(attempts, 2);
});

test("History filters, drilldown and editing keep a report range and work on a narrow screen", async t => {
  const expenses = [
    { ...expense, amount_base: 18300000, amount_original: 18300000, currency_original: "IDR", category_slug: "gear", tags: ["work"] },
    { ...expense, id: 2, description: "Shoes", amount_base: 30, category_slug: "gear", budget_impact: "regular" },
    { ...expense, id: 3, description: "Lunch", amount_base: 10, category_slug: "food_cafe" },
    ...["home", "health", "transport", "subscriptions", "other"].map((category_slug, i) => (
      { ...expense, id: 4 + i, amount_base: 6 - i, category_slug }
    ))
  ];
  for (const period of ["custom", "month"]) {
    const query = "view=history&period=" + period + "&monthKey=2026-10&fromDate=2026-10-01&toDate=2026-10-31&category=gear";
    const queries = [];
    const page = await openApp(t, { query, api: async (path, route) => {
      if (path === "/api/dashboard") {
        await route.fulfill({ json: { user: { base_currency: "IDR", interface_language: "ru" },
          snapshot: { baseCurrency: "IDR", monthlyBudget: 20000000, month: 18300040 } } });
      } else if (path === "/api/expenses") {
        queries.push(new URL(route.request().url()).searchParams);
        await route.fulfill({ json: { expenses } });
      } else return false;
      return true;
    } });
    await page.setViewportSize({ width: 320, height: 667 });
    const rows = page.locator("#historyList [data-edit-expense]");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    assert.equal(queries[0].get("fromDate"), "2026-10-01");
    assert.equal(queries[0].get("toDate"), "2026-10-31");
    await page.locator("#historyRefinements summary").click();
    await page.locator("#historyCurrency").selectOption("IDR");
    await page.locator("#historyTag").selectOption("work");
    await page.locator("#historyImpact").selectOption("large_oneoff");
    assert.equal(await rows.count(), 1);
    await page.locator("#resetHistoryFilters").click();
    assert.equal(await rows.count(), expenses.length);
    await page.locator("#historyAnalytics summary").click();
    assert.equal(await page.locator("#historyTab").evaluate(el => el.scrollWidth === el.clientWidth), true);
    assert.equal(await page.locator("#historyCategoryRanking").evaluate(el =>
      el.getBoundingClientRect().top > document.querySelector("#historyCategoryDonut").getBoundingClientRect().bottom), true);
    assert.equal(await page.locator("#historyDonutTotal").evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.match(await page.locator("[data-history-category=other]").innerText(), /<0,1%/);
    await page.locator("[data-history-category=remainder]").click();
    assert.equal(await page.locator("[data-history-category=subscriptions]").isVisible(), true);
    await page.locator("#historyTopExpenses [data-edit-expense='1']").click();
    await page.locator("#closeEditModalButton").click();
    await page.locator("[data-history-category=food_cafe]").click();
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().innerText(), /Lunch/);
    assert.equal(queries.length, 1);
    await page.locator("[data-history-period=previous_month]").click();
    await page.waitForFunction(() => document.querySelector("#historyTab").dataset.historyLoadState === "loaded");
    assert.equal(queries.at(-1).get("period"), "previous_month");
    assert.equal(queries.at(-1).has("fromDate"), false);
  }
});

test("Inbox category edits retain the pending currency choice, and Confirm opens its editor", async t => {
  const inboxDraft = { ...draft, created_at: spentAt };
  const page = await openApp(t, { api: async (path, route) => {
    if (path !== "/api/drafts/recovery-preview") return false;
    await route.fulfill({ json: { drafts: [inboxDraft], reviewDraftIds: [draft.id], reviewCount: 1, totalUnresolved: 1 } });
    return true;
  } });
  const row = page.locator("#dashboardInboxDrafts [data-draft-row]");
  await page.locator("#dashboardInboxBlock summary").click();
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

test("daily UX repeating an expense opens an editable draft without changing the original", async t => {
  const writes = [];
  const page = await openApp(t, { query: "view=history", api: async (path, route) => {
    if (path !== "/api/quick-entry") return false;
    writes.push(route.request().postDataJSON());
    await route.fulfill({ json: { draft: { id: 8, status: "inbox", version: 1, items: [{
      amount: 200, currency: "USD", description: "Monitor", category_slug: "electronics",
      budget_impact: "large_oneoff", spent_at: "2026-11-01T03:30:00Z", tags: []
    }] } } });
    return true;
  } });
  await page.locator("#historyList [data-edit-expense]").click();
  await page.locator("#repeatExpense").click();
  assert.equal(await page.locator("[name=draft-0-description]").inputValue(), "Monitor");
  assert.match(await page.locator("[name=draft-0-spent_at]").inputValue(), /^2026-11-01/);
  assert.equal(String(writes[0].repeatExpenseId), "1");
  assert.equal(writes.length, 1);
  await page.locator("#closeDraftButton").click();
  assert.ok(await page.locator("#historyTab").isVisible());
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

test("daily UX presents the next unpaid date first and folds a long paid list", async t => {
  const page = await openApp(t, { query: "view=plan", api: async (path, route) => {
    if (path !== "/api/dashboard") return false;
    const plannedExpenses = [21, 3, 2, 4, 5].map(day => ({
      id: day, amount: 200, currency: "THB", recurrence: "monthly", due_day: day,
      description: "Payment " + day, category_slug: "home",
      paid_occurrence_dates: day >= 3 && day <= 5 ? ["2026-11-0" + day] : []
    }));
    await route.fulfill({ json: { plannedExpenses, user: { base_currency: "THB", interface_language: "ru" },
      snapshot: { display: {} } } });
    return true;
  } });
  await page.locator('[data-tab="plan"]').click();
  assert.match(await page.locator("#plannedExpenses .planned-expense-card").first().innerText(), /Payment 2\b[\s\S]*завтра/i);
  assert.equal(await page.locator("#plannedExpenses [data-edit-planned='3']").isVisible(), false);
  await page.locator("#plannedExpenses .paid-plans > summary").click();
  assert.equal(await page.locator("#plannedExpenses [data-edit-planned='3']").isVisible(), true);
  await page.locator("#togglePlannedForm").click();
  assert.equal(await page.locator("[name=planned-category_slug]").inputValue(), "");
});

test("daily UX saves the local reminder hour and opt-in for the preceding day", async t => {
  const patches = [];
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path !== "/api/settings") return false;
    const settings = route.request().postDataJSON().settings;
    patches.push(settings);
    await route.fulfill({ json: { user: { base_currency: "USD", display_currency: "USD",
      daily_reminder_hour: settings.dailyReminderHour, planned_reminder_ahead: settings.plannedReminderAhead } } });
    return true;
  } });
  assert.equal(await page.locator("#dailyReminderHour").inputValue(), "22");
  assert.equal(await page.locator("#plannedReminderAhead").isChecked(), false);
  await page.locator("#dailyReminderInput").uncheck();
  assert.ok(await page.locator("#dailyReminderHour").isDisabled());
  await page.locator("#dailyReminderInput").check();
  await page.locator("#dailyReminderHour").selectOption("19");
  const saved = page.waitForRequest(r => r.url().endsWith("/api/settings") && r.postDataJSON().settings.plannedReminderAhead);
  await page.locator("#plannedReminderAhead").check();
  await saved;
  assert.equal(patches.at(-1).dailyReminderHour, 19);
});

test("daily UX keeps a purchase preview local and exposes forecast reserve risk", async t => {
  const mutations = [];
  const page = await openApp(t, { api: async (path, route) => {
    if (path === "/api/dashboard") {
      await route.fulfill({ json: {
        user: { base_currency: "THB", interface_language: "ru", timezone: "Asia/Bangkok" },
        snapshot: { baseCurrency: "THB", daysLeftInMonth: 17, freeRemaining: 16200, monthlyBudget: 42000,
          forecastMonthTotal: 41680, dayRemaining: 624, display: { currency: "THB", dayRemaining: 624 },
          reserve: { amount: 3000, forecast: { savedAmount: 320, eatenAmount: 2680 } } }
      } });
      return true;
    }
    if (route.request().method() !== "GET" && path !== "/api/startup-timing") mutations.push(path);
    return false;
  } });
  assert.equal(await page.locator("#safeToSpendDisplay").textContent(), "");
  assert.match(await page.locator("#forecastSummaryStatus").innerText(), /320.*3\s000/);
  assert.equal(await page.locator("#monthlyForecast").getAttribute("data-state"), "warn");
  await page.locator("#previewPurchase").click();
  await page.locator("#purchasePrice").fill("16500");
  assert.match(await page.locator("#purchaseResult").innerText(), /300 THB/);
  await page.locator("#purchasePrice").fill("3000");
  assert.match(await page.locator("#purchaseResult").innerText(), /825 THB/);
  assert.match(await page.locator("#purchaseResult").innerText(), /16\s200 THB/);
  await page.locator("#closeEditModalButton").click();
  assert.deepEqual(mutations, []);
  await page.locator("#togglePrivacy").click();
  assert.equal(await page.locator("#safeToSpend").evaluate(el => getComputedStyle(el).visibility), "hidden");
  await page.locator("#togglePrivacy").click();
  assert.equal(await page.locator("#safeToSpend").isVisible(), true);
});

test("budget currency has its own preview, explicit amount, persisted schedule and cancellation", async t => {
  const user = { base_currency: "THB", display_currency: "EUR", display_currency_follows_base: true,
    monthly_budget_amount: 45000, travel_currency: "INR", timezone: "Asia/Bangkok", interface_language: "ru" };
  const preview = { id: "abc", from: "THB", to: "USD", month: "2027-01", timezone: user.timezone,
    currentBudget: 45500, regularBudget: 45000, plannedTotal: 100, rate: 1 / 35, suggestedBudget: 1285.71, weeklyBudget: 200 };
  const actions = [];
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path === "/api/dashboard") {
      await route.fulfill({ json: { user, snapshot: { baseCurrency: "THB", monthlyBudget: 45500, display: {} } } });
      return true;
    }
    if (!path.startsWith("/api/settings")) return false;
    const body = route.request().postDataJSON();
    actions.push(path.split("/").at(-1));
    if (path.endsWith("/preview")) {
      assert.equal(body.currency, "USD");
      await route.fulfill({ json: preview });
    } else if (path.endsWith("/confirm")) {
      assert.equal(body.id, preview.id);
      assert.equal(body.amount, 1300.25);
      user.pending_currency_change = { ...preview, amount: body.amount };
      await route.fulfill({ json: user.pending_currency_change });
    } else if (path.endsWith("/cancel")) {
      assert.equal(body.id, preview.id);
      user.pending_currency_change = null;
      await route.fulfill({ json: { cancelled: true } });
    } else {
      assert.equal(body.settings.baseCurrency, "THB");
      await route.fulfill({ json: { user } });
    }
    return true;
  } });
  const pick = async () => {
    await page.locator("#baseCurrencyPicker summary").click();
    await page.locator("#baseCurrencyInput").selectOption("USD");
    await page.locator("#currencyChangePreview").waitFor();
  };
  await pick();
  assert.match(await page.locator("#currencyChangePreview").innerText(), /с 1-го по 3-е/);
  assert.equal(await page.locator("#baseCurrencyInput").inputValue(), "THB");
  assert.equal(await page.locator("#newCurrencyBudget").inputValue(), "1285.71");
  assert.match(await page.locator("#currencyChangePreview").innerText(), /1 января 2027.*Asia\/Bangkok/);
  await page.locator("#dismissCurrencyChange").click();
  assert.deepEqual(actions, ["preview"]);
  await pick();
  await page.locator("#newCurrencyBudget").fill("1300.25");
  await page.locator("#confirmCurrencyChange").click();
  await page.locator("#pendingCurrencyChange").waitFor();
  await page.reload();
  await page.locator("#pendingCurrencyChange").waitFor();
  assert.match(await page.locator("#pendingCurrencyChange").innerText(), /300,25 USD/);
  assert.match(await page.locator("#pendingCurrencyChange").innerText(), /с 1-го по 3-е/);
  await page.locator("#cancelCurrencyChange").click();
  await page.locator("#pendingCurrencyChange").waitFor({ state: "hidden" });
  assert.deepEqual(actions, ["preview", "preview", "confirm", "cancel"]);
  assert.equal(await page.locator("#budgetCurrency").innerText(), "THB");
  assert.equal(await page.locator("#travelCurrencySummary").innerText(), "INR");
});

test("budget currency can move a scheduled switch into this month without losing it on dismiss", async t => {
  const user = { base_currency: "THB", display_currency_follows_base: true, monthly_budget_amount: 45000,
    travel_currency: "INR", timezone: "Asia/Bangkok", interface_language: "ru", can_switch_currency_now: true,
    pending_currency_change: { id: "feb", to: "USD", amount: 1300, month: "2027-02" } };
  const preview = { id: "jan", from: "THB", to: "USD", month: "2027-01", timezone: user.timezone,
    currentBudget: 45500, regularBudget: 45000, rate: 1 / 35, suggestedBudget: 1285.71, weeklyBudget: 200,
    immediate: true, replacesId: "feb", currentTopups: 14.29, currentSpent: 35 };
  const actions = [];
  let historyReads = 0;
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path === "/api/dashboard") {
      await route.fulfill({ json: { user, snapshot: { baseCurrency: user.base_currency,
        monthlyBudget: user.monthly_budget_amount, display: {} } } });
      return true;
    }
    if (path === "/api/expenses") historyReads++;
    if (!path.startsWith("/api/settings/")) return false;
    const body = route.request().postDataJSON();
    actions.push(body);
    if (path.endsWith("/preview")) {
      await route.fulfill({ json: preview });
    } else {
      Object.assign(user, { pending_currency_change: null, base_currency: "USD",
        monthly_budget_amount: body.amount, can_switch_currency_now: false });
      await route.fulfill({ json: { ...preview, amount: body.amount } });
    }
    return true;
  } });
  await page.clock.setFixedTime(new Date("2026-12-31T19:00:00Z"));
  await Promise.all([page.waitForResponse(r => r.url().includes("/api/expenses")), page.locator('[data-tab="history"]').click()]);
  await page.locator('[data-tab="settings"]').click();
  await page.locator("#moveCurrencyChange").click();
  await page.locator("#currencyChangePreview").waitFor();
  assert.match(await page.locator("#currencyChangePreview").innerText(), /1 января 2027.*Asia\/Bangkok/);
  assert.match(await page.locator("#currencyChangePreview").innerText(), /1 февраля 2027/);
  assert.match(await page.locator("#currencyChangePreview").innerText(), /35,00 USD.*14,29 USD/);
  assert.equal(await page.locator("#newCurrencyBudget").inputValue(), "1300");
  await page.locator("#dismissCurrencyChange").click();
  assert.match(await page.locator("#pendingCurrencyChange").innerText(), /1 февраля 2027/);
  assert.equal(actions.length, 1);
  await page.locator("#moveCurrencyChange").click();
  await page.locator("#currencyChangePreview").waitFor();
  await page.locator("#newCurrencyBudget").fill("1350");
  await page.locator("#confirmCurrencyChange").click();
  await page.locator("#budgetCurrency").getByText("USD").waitFor();
  await page.waitForFunction(() => !document.querySelector("#baseCurrencyInput").disabled);
  assert.equal(await page.locator("#pendingCurrencyChange").isVisible(), false);
  assert.equal(await page.locator("#travelCurrencySummary").innerText(), "INR");
  assert.equal(historyReads, 2);
  const move = { telegramUserId: "1", currency: "USD", immediate: true, pendingId: "feb" };
  assert.deepEqual(actions, [move, move, { telegramUserId: "1", id: "jan", amount: 1350 }]);
});

test("budget currency defaults to this month and allows scheduling next month", async t => {
  const actions = [];
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path === "/api/dashboard") {
      const user = { base_currency: "USD", timezone: "Asia/Bangkok", interface_language: "en", can_switch_currency_now: true };
      await route.fulfill({ json: { user, snapshot: { monthlyBudget: 1000, display: {} } } });
      return true;
    }
    if (!path.endsWith("/currency-change/preview")) return false;
    const body = route.request().postDataJSON();
    actions.push(body);
    await route.fulfill({ json: { id: "quote", from: "USD", to: "THB", timezone: "Asia/Bangkok",
      month: body.immediate ? "2026-11" : "2026-12", immediate: Boolean(body.immediate),
      currentBudget: 1000, regularBudget: 1000, rate: 35, suggestedBudget: 35000, currentSpent: 0, currentTopups: 0 } });
    return true;
  } });
  await page.locator("#baseCurrencyPicker summary").click();
  await page.locator("#baseCurrencyInput").selectOption("THB");
  await page.locator("#currencyChangePreview").waitFor();
  assert.match(await page.locator("#currencyChangeDate").innerText(), /November 1/);
  assert.doesNotMatch(await page.locator("#currencyChangePreview").innerText(), /top-ups/);
  await page.locator("#newCurrencyBudget").fill("36000");
  await page.locator("#toggleCurrencyMonth").click();
  await page.locator("#currencyChangeDate").getByText(/December 1/).waitFor();
  assert.equal(await page.locator("#newCurrencyBudget").inputValue(), "36000");
  assert.deepEqual(actions, [{ telegramUserId: "1", currency: "THB", immediate: true },
    { telegramUserId: "1", currency: "THB" }]);
});

test("budget currency offers next month when current amounts cannot be converted and refreshes a stale preview", async t => {
  const user = { base_currency: "USD", timezone: "Asia/Bangkok", interface_language: "en", can_switch_currency_now: true };
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path === "/api/dashboard") {
      await route.fulfill({ json: { user, snapshot: { monthlyBudget: 1000, display: {} } } });
      return true;
    }
    if (!path.endsWith("/currency-change/preview")) return false;
    if (!route.request().postDataJSON().immediate) {
      await route.fulfill({ json: { id: "quote", from: "USD", to: "THB", timezone: "Asia/Bangkok",
        month: "2026-12", currentBudget: 1000, regularBudget: 1000, rate: 35, suggestedBudget: 35000 } });
    } else if (!user.currency_history) {
      user.currency_history = [];
      await route.fulfill({ status: 409, json: { error: "currency_conversion_unavailable" } });
    } else {
      user.can_switch_currency_now = false;
      user.currency_history.push({ month: "2026-11" });
      await route.fulfill({ status: 409, json: { error: "currency_preview_stale" } });
    }
    return true;
  } });
  const selectCurrency = async () => {
    await page.locator("#baseCurrencyPicker summary").click();
    await page.locator("#baseCurrencyInput").selectOption("THB");
  };
  await selectCurrency();
  await page.locator("#currencyChangePreview").waitFor();
  assert.match(await page.locator("#currencyChangePreview").innerText(), /December 1.*too small or too large/s);
  await page.locator("#dismissCurrencyChange").click();
  await Promise.all([page.waitForResponse(r => r.url().includes("/api/dashboard")), selectCurrency()]);
  await page.waitForFunction(() => !document.querySelector("#baseCurrencyInput").disabled);
  await selectCurrency();
  await page.locator("#currencyChangePreview").waitFor();
  assert.match(await page.locator("#currencyChangePreview").innerText(), /already switched/);
});

test("a missing currency quote leaves a later settings autosave in the current currency", async t => {
  const patches = [];
  const page = await openApp(t, { query: "view=settings", api: async (path, route) => {
    if (path.endsWith("/currency-change/preview")) {
      await route.fulfill({ status: 409, json: { error: "exchange_rate_unavailable" } });
      return true;
    }
    if (path !== "/api/settings") return false;
    patches.push(route.request().postDataJSON().settings);
    await route.fulfill({ json: { user: { base_currency: "USD" } } });
    return true;
  } });
  await page.locator("#baseCurrencyPicker summary").click();
  await page.locator("#baseCurrencyInput").selectOption("THB");
  await page.locator("#toast").waitFor();
  assert.match(await page.locator("#toast").innerText(), /exchange rate/i);
  assert.equal(await page.locator("#baseCurrencyInput").inputValue(), "USD");
  await Promise.all([
    page.waitForResponse(res => res.url().endsWith("/api/settings")),
    page.locator("#dailyReminderInput").click()
  ]);
  assert.deepEqual(patches.map(p => p.baseCurrency), ["USD"]);
});

test("daily UX keeps long quick reviews inside the safe area and lets users close entry", async t => {
  const page = await openApp(t, { api: async (path, route) => {
    if (path !== "/api/quick-entry") return false;
    await route.fulfill({ json: { draft: { ...draft, items: Array(3).fill(draft.items[0]) } } });
    return true;
  } });
  await useTelegramInsets(page);
  await page.setViewportSize({ width: 375, height: 667 });
  await page.locator("#openQuickEntryButton").click();
  await page.locator("#closeQuickEntry").click();
  assert.equal(await page.locator("#quickEntrySheet").isVisible(), false);
  await page.locator("#openQuickEntryButton").click();
  await page.locator("#quickEntryText").fill("coffee 100 pesos, tea 100 pesos, bus 100 pesos");
  await page.locator("#quickEntrySubmit").click();
  await page.locator("#quickCaptureReviewSubmit").waitFor();
  const sheet = page.locator("#quickEntrySheet");
  assert.ok((await sheet.boundingBox()).y >= 99);
  assert.ok(await sheet.evaluate(el => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === "auto"));
  await page.locator("#quickCaptureReviewSubmit").scrollIntoViewIfNeeded();
  const submit = await page.locator("#quickCaptureReviewSubmit").boundingBox();
  assert.ok(submit.y + submit.height <= 667 - 34);
});

test("daily UX distinguishes a saved payment from a failed follow-up read", async t => {
  let paid = 0;
  const page = await openApp(t, { api: async (path, route) => {
    if (path === "/api/dashboard") {
      await route.fulfill(paid ? { status: 500, json: { error: "internal_error" } } : { json: {
        user: { base_currency: "USD", timezone: "Asia/Bangkok", interface_language: "en" },
        snapshot: { month: 0, display: {} }, plannedExpenses: [{ id: 9, amount: 20, currency: "USD",
          description: "Rent", recurrence: "one_off", due_date: "2026-11-01", category_slug: "home" }]
      } });
    } else if (path.endsWith("/9/pay")) {
      paid++;
      await route.fulfill({ status: 201, json: { ok: true } });
    } else return false;
    return true;
  } });
  const pay = page.locator("#plannedNotice [data-pay-planned='9']");
  await pay.click();
  await page.locator("#toast").waitFor();
  assert.match(await page.locator("#toast").innerText(), /payment recorded.*refresh/i);
  assert.equal(await pay.isDisabled(), true);
  assert.equal(paid, 1);
  await page.locator('[data-tab="plan"]').click();
  assert.equal(await page.locator("#plannedExpenses [data-pay-planned='9']").isDisabled(), true);
  await page.locator("#togglePlannedForm").click();
  assert.equal(await page.locator("[name=planned-category_slug]").inputValue(), "");
});
