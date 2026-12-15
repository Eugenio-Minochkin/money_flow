import { previewPurchase } from "../../../packages/shared/src/budget.js";
import { recognizeCurrencyText } from "../../../packages/shared/src/currencies.js";
import { formatMoney } from "./telegramFormat.js";

// Identify intent independently of whether the amount can be understood.
// A malformed question must never fall through to expense capture.
export function isPurchaseQuestion(text) {
  const input = String(text).trim().replace(/\s+/gu, " ");
  return /^(?:\/whatif(?:@\w+)?\b|прикин(?:уть|ь) покупку|(?:а )?что(?: будет)?[, ]+если)/iu.test(input)
    || /^(?:а )?если (?:я )?(?:сейчас )?(?:куплю|потрачу|возьму)/iu.test(input)
    || /^(?:(?:можно ли|могу (?:ли я|я)) (?:купить|потратить|позволить)|хватит ли (?:мне )?(?:денег|на))/iu.test(input)
    || /^(?:what if|can i (?:afford|buy|spend)|if i (?:buy|spend))\b/iu.test(input);
}

export function purchaseAnswer(text, snapshot, language) {
  const ru = language === "ru";
  const code = snapshot.baseCurrency;
  const money = value => formatMoney(value, code, language);
  const input = text.replace(/^\/whatif(?:@\w+)?/i, "").replace(/\s+/gu, " ").trim();
  const amounts = input.match(/\d+(?: \d{3})*(?:[.,]\d+)?/gu) ?? [];
  const currency = recognizeCurrencyText(input.replace(/\d+/gu, " ").replace(/[.,?!]/gu, " ")
    .replaceAll("$", " USD ").replaceAll("₽", " RUB ").replaceAll("€", " EUR ").replaceAll("฿", " THB "));
  const price = amounts.length === 1 && !/[.,]\d{3}/u.test(input) ? Number(amounts[0].replaceAll(" ", "").replace(",", ".")) : NaN;
  const result = previewPurchase(snapshot, price);
  const unknownCurrency = /\p{Sc}/u.test(input.replace(/[$₽€฿₹]/gu, "")) || (/\b[A-Z]{3}\b/u.test(input) && currency.kind === "none");
  if (!result || unknownCurrency || /[-−+%]|\d\s*[кk](?!\p{L})|тыс|млн|million|thousand/iu.test(input)
    || (currency.kind !== "none" && currency.code !== code)) {
    return ru ? `Ничего не записал. Укажи одну сумму в валюте бюджета, например /whatif 500 ${code}.`
      : `Nothing recorded. Enter one amount in your budget currency, e.g. /whatif 500 ${code}.`;
  }
  return [
    ru ? `Если потратить ${money(price)}` : `If you spend ${money(price)}`,
    ru ? `Свободно после покупки: ${money(result.free)}` : `Free after purchase: ${money(result.free)}`,
    result.reserveUsed > 0 && (ru ? `Из резерва понадобится ${money(result.reserveUsed)}` : `Reserve needed: ${money(result.reserveUsed)}`),
    result.shortfall > 0 && (ru ? `Не хватит ${money(result.shortfall)}` : `Shortfall: ${money(result.shortfall)}`),
    result.perDay != null && (ru ? `С завтрашнего дня: ${money(result.perDay)} в день` : `From tomorrow: ${money(result.perDay)} per day`),
    ru ? "Платежи учтены. Расчёт предполагает, что сегодня других трат не будет. Расход не записан." : "Assumes no more spending today. Bills included. Nothing recorded."
  ].filter(Boolean).join("\n");
}
