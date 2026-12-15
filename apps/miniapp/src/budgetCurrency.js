import { formatMoney, ZERO_DECIMAL_DISPLAY_CURRENCIES } from "./formatters.js";

export function createBudgetCurrencyPicker({ api, telegramUserId, currentUser, language, t, showToast, refresh }) {
  const picker = document.querySelector("#baseCurrencyPicker");
  const select = document.querySelector("#baseCurrencyInput");
  const preview = document.querySelector("#currencyChangePreview");
  const pending = document.querySelector("#pendingCurrencyChange");
  const input = document.querySelector("#newCurrencyBudget");
  const confirm = document.querySelector("#confirmCurrencyChange");
  const dismiss = document.querySelector("#dismissCurrencyChange");
  const cancel = document.querySelector("#cancelCurrencyChange");
  let quote = null;
  let busy = false;

  const money = (amount, currency) => formatMoney(amount, currency, { locale: language() });
  const date = change => new Intl.DateTimeFormat(language(), {
    year: "numeric", month: "long", day: "numeric", timeZone: "UTC"
  }).format(new Date(`${change.month}-01T00:00:00Z`));

  function amount() {
    const text = input.value.trim().replace(",", ".");
    if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
    const value = Number(text);
    if (ZERO_DECIMAL_DISPLAY_CURRENCIES.includes(quote.to) && !Number.isInteger(value)) return null;
    return value > 0 && value < 1e12 ? value : null;
  }

  function render() {
    const scheduled = currentUser()?.pending_currency_change;
    if (scheduled) quote = null;
    picker.classList.toggle("hidden", Boolean(scheduled));
    pending.classList.toggle("hidden", !scheduled);
    preview.classList.toggle("hidden", !quote);
    select.disabled = input.disabled = dismiss.disabled = cancel.disabled = busy;
    if (scheduled) {
      document.querySelector("#currencyChangeScheduled").textContent = t("change.scheduled", {
        date: date(scheduled), budget: money(scheduled.amount, scheduled.to)
      });
    }
    if (!quote) return;
    const { from, to, rate, suggestedBudget, weeklyBudget } = quote;
    document.querySelector("#currencyChangeDate").textContent = t("change.date", { date: date(quote), zone: quote.timezone });
    document.querySelector("#currencyChangeCurrent").textContent = t("change.current", { budget: money(quote.currentBudget, from) });
    document.querySelector("#newCurrencyLabel").textContent = t("change.new", { currency: to });
    const [left, right, factor] = rate < 1 ? [to, from, 1 / rate] : [from, to, rate];
    const unitRate = new Intl.NumberFormat(language(), { maximumSignificantDigits: 6 }).format(factor);
    document.querySelector("#currencyChangeRate").textContent = t("change.rate", {
      regular: money(quote.regularBudget, from), budget: money(suggestedBudget, to), rate: `1 ${left} = ${unitRate} ${right}`
    }) + (quote.source?.startsWith("manual") ? " " + t("change.manual") : "");
    document.querySelector("#currencyChangePlans").textContent = t("change.plans")
      + (quote.plannedTotal ? " " + t("change.planTotal", { total: money(quote.plannedTotal, to) }) : "");
    document.querySelector("#currencyChangeLimits").textContent = weeklyBudget == null
      ? t("change.auto") : t("change.week", { budget: money(weeklyBudget, to) });
    const value = amount();
    confirm.disabled = busy || !value;
    confirm.textContent = value ? t("change.confirm", { budget: money(value, to) }) : t("change.invalid");
  }

  async function request(action, data) {
    if (busy) return;
    busy = true;
    render();
    try {
      const result = await api(`/api/settings/currency-change/${action}`, {
        method: "POST", body: { telegramUserId, ...data }
      });
      if (action === "preview") {
        quote = result;
        input.value = ZERO_DECIMAL_DISPLAY_CURRENCIES.includes(quote.to)
          ? Math.round(quote.suggestedBudget) : quote.suggestedBudget;
      } else {
        quote = null;
        currentUser().pending_currency_change = action === "confirm" ? result : null;
        showToast(t("toast.settingsSaved"));
      }
    } catch (error) {
      const message = {
        reserve_blocks_base_currency_change: "change.blocked",
        currency_change_pending: "change.pending",
        currency_preview_stale: "change.stale",
        exchange_rate_unavailable: "change.noRate",
        invalid_currency_budget: "change.invalid"
      }[error.message];
      if (message && message !== "change.invalid") quote = null;
      showToast(t(message ?? "toast.settingsSaveFailed"));
      if (action !== "preview" || error.message === "currency_change_pending") await refresh().catch(() => {});
    } finally {
      busy = false;
      render();
      if (quote) preview.scrollIntoView({ block: "nearest" });
    }
  }

  select.addEventListener("change", () => {
    const currency = select.value;
    // The preview must never enter the settings autosave queue.
    select.value = currentUser().base_currency;
    picker.open = false;
    quote = null;
    if (currency !== select.value) request("preview", { currency });
    else render();
  });
  dismiss.addEventListener("click", () => { quote = null; render(); });
  input.addEventListener("input", render);
  confirm.addEventListener("click", () => request("confirm", { id: quote.id, amount: amount() }));
  cancel.addEventListener("click", () => request("cancel", { id: currentUser().pending_currency_change.id }));
  return { render };
}
