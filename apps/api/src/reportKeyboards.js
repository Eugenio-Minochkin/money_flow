import { webAppButton } from "./telegramWebAppButtons.js";
import { CATEGORIES, categoryLabel } from "../../../packages/shared/src/categories.js";

function growthRows(historyUrl, changes, language) {
  return changes.filter((change) => change.direction === "up" && CATEGORIES.some(({ slug }) => slug === change.slug))
    .slice(0, 3).map(({ slug }) => {
      const url = new URL(historyUrl);
      url.searchParams.set("category", slug);
      const label = categoryLabel(slug, language);
      return [webAppButton({ text: language === "en" ? `View · ${label}` : `Расходы · ${label}`, url: url.toString() })];
    });
}

export function weeklyReportKeyboard(miniAppUrl, telegramUserId, period, language = "ru", changes = []) {
  const text = language === "en"
    ? { open: "Open week" }
    : { open: "Открыть неделю" };
  const url = weeklyHistoryUrl(miniAppUrl, telegramUserId, period);
  return { inline_keyboard: [[webAppButton({ text: text.open, url })], ...growthRows(url, changes, language)] };
}

export function monthlyReportKeyboard(miniAppUrl, telegramUserId, period, language = "ru", changes = []) {
  const text = language === "en"
    ? { open: "Open month", budget: "New month budget" }
    : { open: "Открыть месяц", budget: "Бюджет на новый месяц" };
  const url = monthlyHistoryUrl(miniAppUrl, telegramUserId, period);
  return {
    inline_keyboard: [[
      webAppButton({ text: text.open, url }),
      webAppButton({ text: text.budget, url: `${miniAppUrl}?telegramUserId=${telegramUserId}&view=settings&focus=budget` })
    ], ...growthRows(url, changes, language)]
  };
}

function weeklyHistoryUrl(miniAppUrl, telegramUserId, period) {
  const url = new URL(miniAppUrl);
  url.searchParams.set("telegramUserId", String(telegramUserId));
  url.searchParams.set("view", "history");
  url.searchParams.set("period", "custom");
  url.searchParams.set("fromDate", period.localStartDate);
  url.searchParams.set("toDate", period.localEndDate);
  url.searchParams.set("launchSource", "report");
  url.searchParams.set("reportType", "weekly");
  url.searchParams.set("reportKey", period.periodKey);
  return url.toString();
}
function monthlyHistoryUrl(miniAppUrl, telegramUserId, period) {
  const url = new URL(miniAppUrl);
  url.searchParams.set("telegramUserId", String(telegramUserId));
  url.searchParams.set("view", "history");
  url.searchParams.set("period", "month");
  url.searchParams.set("monthKey", period.periodKey);
  url.searchParams.set("fromDate", period.localStartDate);
  url.searchParams.set("toDate", period.localEndDate);
  url.searchParams.set("launchSource", "report");
  url.searchParams.set("reportType", "monthly");
  url.searchParams.set("reportKey", period.periodKey);
  return url.toString();
}
