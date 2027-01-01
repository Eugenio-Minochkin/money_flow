import { formatMoney, ZERO_DECIMAL_DISPLAY_CURRENCIES } from "./formatters.js";
import { shiftCalendarMonth } from "./history.js";

export function createBudgetCurrencyPicker({ api, telegramUserId, currentUser, language, t, showToast, refresh }) {
  const picker = document.querySelector("#baseCurrencyPicker");
  const select = document.querySelector("#baseCurrencyInput");
  const preview = document.querySelector("#currencyChangePreview");
  const pending = document.querySelector("#pendingCurrencyChange");
  const input = document.querySelector("#newCurrencyBudget");
  const confirm = document.querySelector("#confirmCurrencyChange");
  const dismiss = document.querySelector("#dismissCurrencyChange");
  const cancel = document.querySelector("#cancelCurrencyChange");
  const move = document.querySelector("#moveCurrencyChange");
  const toggleMonth = document.querySelector("#toggleCurrencyMonth");
  const rule = document.querySelector("#currencyChangeRule");
  const replacement = document.querySelector("#currencyChangeReplacement");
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
    const user = currentUser();
    const scheduled = user?.pending_currency_change;
    const canMove = user?.can_switch_currency_now === true;
    if (quote && (quote.from !== user?.base_currency || quote.replacesId !== scheduled?.id)) quote = null;
    picker.classList.toggle("hidden", Boolean(scheduled));
    pending.classList.toggle("hidden", !scheduled || Boolean(quote));
    move.classList.toggle("hidden", !canMove);
    preview.classList.toggle("hidden", !quote);
    select.disabled = input.disabled = dismiss.disabled = cancel.disabled = move.disabled = toggleMonth.disabled = busy;
    if (!scheduled && !quote) return;
    const thisMonth = shiftCalendarMonth((scheduled ?? quote).month, -1);
    const alreadyChanged = user.currency_history?.some(change => change.month === thisMonth);
    const timingRule = t(alreadyChanged ? "change.used" : "change.rule");
    if (scheduled) {
      document.querySelector("#currencyChangeUntil").textContent = canMove ? t("change.until") : timingRule;
      document.querySelector("#currencyChangeScheduled").textContent = t("change.scheduled", {
        date: date(scheduled), budget: money(scheduled.amount, scheduled.to)
      });
    }
    if (!quote) return;
    const { from, to, rate, suggestedBudget, weeklyBudget, immediate } = quote;
    toggleMonth.classList.toggle("hidden", !canMove || Boolean(scheduled) || quote.conversionFailed);
    toggleMonth.textContent = t(immediate ? "change.next" : "change.move");
    rule.classList.toggle("hidden", canMove && !quote.conversionFailed);
    rule.textContent = quote.conversionFailed ? t("change.nextOnly") : timingRule;
    replacement.classList.toggle("hidden", !scheduled);
    if (scheduled) replacement.textContent = t("change.replace", { date: date(scheduled) });
    document.querySelector("#currencyChangeDate").textContent = t("change.date", { date: date(quote), zone: quote.timezone });
    let current = t("change.current", { budget: money(quote.currentBudget, from) });
    if (immediate) {
      current += " " + t("change.spent", { spent: money(quote.currentSpent, to) });
      if (quote.currentTopups) current += " " + t("change.topups", { topups: money(quote.currentTopups, to) });
    }
    document.querySelector("#currencyChangeCurrent").textContent = current;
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
    document.querySelector("#currencyChangeHistory").textContent = t(immediate ? "change.keep" : "change.history");
    document.querySelector("#currencyChangeReserve").classList.toggle("hidden", Boolean(immediate));
    dismiss.textContent = t(scheduled ? "change.keepSchedule" : "change.dismiss");
    const value = amount();
    confirm.disabled = busy || !value;
    confirm.textContent = value ? t(immediate ? "change.now" : "change.confirm", { budget: money(value, to) }) : t("change.invalid");
  }

  async function request(action, data) {
    if (busy) return;
    busy = true;
    render();
    try {
      const send = payload => api(`/api/settings/currency-change/${action}`, {
        method: "POST", body: { telegramUserId, ...payload }
      });
      const result = await send(data).catch(async error => {
        if (action !== "preview" || !data.immediate || data.pendingId || error.message !== "currency_conversion_unavailable") {
          throw error;
        }
        const next = await send({ currency: data.currency });
        return { ...next, conversionFailed: true };
      });
      if (action === "preview") {
        const edited = quote?.to === result.to && input.value !== input.defaultValue;
        quote = result;
        if (!edited) {
          const budget = quote.replacesId ? currentUser().pending_currency_change?.amount : quote.suggestedBudget;
          input.defaultValue = ZERO_DECIMAL_DISPLAY_CURRENCIES.includes(quote.to) ? Math.round(budget) : budget;
          input.value = input.defaultValue;
        }
      } else if (result.immediate) {
        quote = null;
        await refresh().then(() => showToast(t("toast.settingsSaved")), () => showToast(t("toast.settingsRefreshFailed")));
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
        currency_conversion_unavailable: "change.conversion",
        exchange_rate_unavailable: "change.noRate",
        invalid_currency_budget: "change.invalid"
      }[error.message];
      if (message && message !== "change.invalid") quote = null;
      showToast(t(message ?? "toast.settingsSaveFailed"));
      if (action !== "preview" || ["currency_change_pending", "currency_preview_stale"].includes(error.message)) {
        await refresh().catch(() => {});
      }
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
    if (currency !== select.value) request("preview", currentUser().can_switch_currency_now ? { currency, immediate: true } : { currency });
    else render();
  });
  move.addEventListener("click", () => {
    const scheduled = currentUser().pending_currency_change;
    request("preview", { currency: scheduled.to, immediate: true, pendingId: scheduled.id });
  });
  toggleMonth.addEventListener("click", () => {
    const currency = quote.to;
    request("preview", quote.immediate ? { currency } : { currency, immediate: true });
  });
  dismiss.addEventListener("click", () => { quote = null; render(); });
  input.addEventListener("input", render);
  confirm.addEventListener("click", () => request("confirm", { id: quote.id, amount: amount() }));
  cancel.addEventListener("click", () => request("cancel", { id: currentUser().pending_currency_change.id }));
  return { render };
}
