import test from "node:test";
import assert from "node:assert/strict";

import { isCurrencyAlias, parseExpenseText } from "../src/parser.js";
import { SYNTHETIC_EXPENSE_PARSER_CORPUS } from "../testFixtures/expense-parser-regression-corpus.js";

test("reviewed RU aliases preserve explicit expense fields", () => {
  for (const [description, category] of [
    ["дуриан", "groceries"], ["носки", "gear"],
    ["спортзал", "sport_activities"], ["товары для дома", "home"]
  ]) {
    const result = parseExpenseText(`${description} 17.25 GEL`, {
      now: new Date("2026-10-05T12:00:00Z"), timeZone: "Europe/Moscow"
    });
    assert.equal(result.expenses.length, 1, description);
    const item = result.expenses[0];
    assert.equal(item.category_slug, category, description);
    assert.equal(item.amount, 17.25, description);
    assert.equal(item.currency, "GEL", description);
    assert.equal(item.description, description, description);
    assert.equal(item.budget_impact, undefined, description);
    assert.equal(item.needs_review, false, description);
    assert.equal(Date.parse(item.spent_at), Date.parse("2026-10-05T12:00:00Z"), description);
  }
});

test("alphanumeric descriptions do not contribute embedded digits to an explicit expense amount", () => {
  for (const text of ["J3 30 лари", "j3 30 GEL"]) {
    const result = parseExpenseText(text);
    assert.equal(result.expenses.length, 1);
    assert.equal(result.expenses[0].amount, 30);
    assert.equal(result.expenses[0].currency, "GEL");
    assert.equal(result.expenses[0].description, "j3");
    assert.equal(result.expenses[0].needs_review, true);
  }
  for (const text of ["J3", "J3 30 40 GEL", "J3 30 GEL 40 GEL"]) {
    assert.equal(parseExpenseText(text).expenses.length, 0, text);
  }
});

test("currency alias predicate exposes parser vocabulary with exact-token matching", () => {
  for (const alias of ["бакс", "บาท", "бел.руб", "$"]) {
    assert.equal(isCurrencyAlias(alias), true, alias);
  }
  for (const ordinaryWord of ["баксоним", "quarterly", "scorecard"]) {
    assert.equal(isCurrencyAlias(ordinaryWord), false, ordinaryWord);
  }
});

test("synthetic RU/EN corpus exposes privacy-safe diagnostic reject reasons", () => {
  const rejected = SYNTHETIC_EXPENSE_PARSER_CORPUS.filter((fixture) => fixture.route === "local_rejected");

  for (const fixture of rejected) {
    const result = parseExpenseText(fixture.text, {
      defaultCurrency: fixture.defaultCurrency ?? "THB",
      now: new Date("2026-07-21T10:00:00+03:00")
    });

    assert.equal(result.expenses.length, 0, fixture.id);
    assert.equal(result.reject_reason, fixture.rejectReason, fixture.id);
  }
});

test("synthetic RU/EN corpus parses safe amount currency ASR and multi-expense forms", () => {
  const accepted = SYNTHETIC_EXPENSE_PARSER_CORPUS.filter((fixture) => fixture.route !== "local_rejected");

  for (const fixture of accepted) {
    const result = parseExpenseText(fixture.text, {
      defaultCurrency: fixture.defaultCurrency ?? "THB",
      now: new Date("2026-07-21T10:00:00+03:00")
    });

    assert.equal(result.expenses.length, fixture.count ?? 1, fixture.id);
    if (fixture.amount != null) assert.equal(result.expenses[0].amount, fixture.amount, fixture.id);
    if (fixture.currency != null) assert.equal(result.expenses[0].currency, fixture.currency, fixture.id);
    assert.equal(result.reject_reason, undefined, fixture.id);
  }
});

test("parses a simple Russian text expense into a draft item", () => {
  const result = parseExpenseText("кофе 70 бат", {
    now: new Date("2026-06-01T10:00:00+07:00")
  });

  assert.equal(result.expenses.length, 1);
  assert.deepEqual(result.expenses[0], {
    amount: 70,
    currency: "THB",
    description: "кофе",
    category_slug: "food_cafe",
    category_source: "parser",
    tags: [],
    spent_at: "2026-06-01T10:00:00.000+07:00",
    confidence: 0.86,
    needs_review: false
  });
  assert.deepEqual(result.notes, []);
});

test("parses kefir as groceries in Russian and English instead of the prior needs_review path", () => {
  for (const text of ["Кефир 11 рублей", "Kefir 11 rubles"]) {
    const result = parseExpenseText(text, {
      defaultCurrency: "RUB",
      now: new Date("2026-08-22T09:00:00.000Z"),
      timeZone: "Europe/Moscow"
    });

    assert.equal(result.expenses.length, 1, text);
    assert.equal(result.expenses[0].category_slug, "groceries", text);
    assert.equal(result.expenses[0].needs_review, false, text);
  }
});

test("uses THB when currency is omitted", () => {
  const result = parseExpenseText("обед 180", {
    now: new Date("2026-06-01T12:30:00+07:00")
  });

  assert.equal(result.expenses[0].currency, "THB");
  assert.equal(result.expenses[0].amount, 180);
});

test("uses provided default currency when currency is omitted", () => {
  const result = parseExpenseText("coffee 14000", {
    defaultCurrency: "IDR",
    now: new Date("2026-06-01T12:30:00+07:00")
  });

  assert.equal(result.expenses[0].currency, "IDR");
  assert.equal(result.expenses[0].amount, 14000);
});

test("recognizes exact international currency names, ISO codes and symbols", () => {
  const cases = [
    ["кофе 10 лари", "GEL"],
    ["такси 120 эмиратских дирхамов", "AED"],
    ["еда 500 индийских рупий", "INR"],
    ["еда 200000 индонезийских рупий", "IDR"],
    ["поезд 2500 японских иен", "JPY"],
    ["coffee 12 SGD", "SGD"],
    ["coffee $10", "USD"],
    ["coffee 10 Australian dollars", "AUD"],
    ["coffee 1000 rupiah", "IDR"]
  ];

  for (const [text, currency] of cases) {
    const parsed = parseExpenseText(text, { defaultCurrency: "THB" });
    assert.equal(parsed.expenses[0]?.currency, currency, text);
  }
});

test("qualified rupees keep the country, even in dictated or compact amounts", () => {
  for (const [text, amount, code] of [
    ["отель 12450 индийских рупии", 12450, "INR"],
    ["отель 102 индийские рупии", 102, "INR"],
    ["2 индийские рупии отель", 2, "INR"],
    ["отель 31 индийская рупия", 31, "INR"],
    ["отель триста индийских рупий", 300, "INR"],
    ["отель, триста индийских рупии", 300, "INR"],
    ["отель 350, индийских рупий", 350, "INR"],
    ["отель 350 индийских  рупий", 350, "INR"],
    ["отель 350 в индийских рупиях", 350, "INR"],
    ["отель 350 индийскими рупиями", 350, "INR"],
    ["отель 35000 в индонезийских рупиях", 35000, "IDR"],
    ["отель 35000 индонезийскими рупиями", 35000, "IDR"],
    ["отель 12500 индонезийских рупии", 12500, "IDR"],
    ["отель две тысячи индонезийских рупий", 2000, "IDR"],
    ["отель 502 индонезийские рупии", 502, "IDR"],
    ["отель ₹350", 350, "INR"],
    ["отель 350₹", 350, "INR"],
    ["отель 350INR", 350, "INR"],
    ["отель 35000idr", 35000, "IDR"]
  ]) {
    const [item] = parseExpenseText(text, { defaultCurrency: "THB" }).expenses;
    assert.deepEqual([item?.amount, item?.currency, item?.description, item?.needs_review],
      [amount, code, "отель", false], text);
  }
  assert.equal(parseExpenseText("индийский чай 350", { defaultCurrency: "USD" }).expenses[0].currency, "USD");
  assert.equal(parseExpenseText("кофе ₹350 USD").expenses.length, 0);
});

test("qualified rupees in a mixed message do not affect adjacent currencies", () => {
  const { expenses } = parseExpenseText("кофе 65 бат, йога 350 индийских рупии и такси 12 USD");
  assert.deepEqual(expenses.map(item => [item.amount, item.currency]), [[65, "THB"], [350, "INR"], [12, "USD"]]);
});

test("unqualified Russian rupees require a choice even for a rupee default", () => {
  for (const text of ["2 рупии кофе", "кофе 31 рупия", "кофе 32 рупии", "кофе 35 рупий", "кофе 32рупии", "кофе за 1 рупию"]) {
    const [item] = parseExpenseText(text, { defaultCurrency: "INR" }).expenses;
    assert.equal(item?.currency, null, text);
    assert.equal(item.review_reason, "currency_ambiguous", text);
    assert.equal(item.needs_review, true, text);
    assert.ok(item.currency_candidates.includes("INR") && item.currency_candidates.includes("IDR"), text);
    assert.ok(!item.currency_candidates.includes("BDT"), text);
    assert.equal(item.description, "кофе", text);
  }
});

test("preserves ambiguous explicit currency as a reviewable item", () => {
  for (const text of ["еда 1000 рупий", "food 1000 rupees", "такси 100 дирхам"]) {
    const parsed = parseExpenseText(text, { defaultCurrency: "USD" });
    assert.equal(parsed.expenses.length, 1, text);
    assert.equal(parsed.expenses[0]?.currency, null, text);
    assert.equal(parsed.expenses[0]?.needs_review, true, text);
    assert.equal(parsed.expenses[0]?.review_reason, "currency_ambiguous", text);
    assert.ok(parsed.expenses[0]?.currency_candidates.length > 1, text);
  }
});

test("formats parsed timestamps in the supplied timezone", () => {
  const result = parseExpenseText("coffee 70", {
    now: new Date("2026-06-01T03:30:00Z"),
    timeZone: "America/New_York"
  });

  assert.equal(result.expenses[0].spent_at, "2026-05-31T23:30:00.000-04:00");
});

test("parses compact thousands notation", () => {
  const compact = parseExpenseText("coffee 14k", { defaultCurrency: "IDR" });
  const compactCyrillic = parseExpenseText("coffee 14к", { defaultCurrency: "IDR" });
  const spaced = parseExpenseText("coffee 14 000", { defaultCurrency: "IDR" });

  assert.equal(compact.expenses[0].amount, 14000);
  assert.equal(compactCyrillic.expenses[0].amount, 14000);
  assert.equal(spaced.expenses[0].amount, 14000);
});

test("treats compact thousands suffixes as notation instead of a description initial", () => {
  const cases = [
    ["150 кофе", 150, "кофе"],
    ["400 кино", 400, "кино"],
    ["65 кофе", 65, "кофе"],
    ["150 kebab", 150, "kebab"],
    ["14к такси", 14000, "такси"],
    ["14k taxi", 14000, "taxi"]
  ];

  for (const [text, amount, description] of cases) {
    const result = parseExpenseText(text, { defaultCurrency: "THB" });
    assert.equal(result.expenses.length, 1, text);
    assert.equal(result.expenses[0].amount, amount, text);
    assert.equal(result.expenses[0].description, description, text);
  }
});

test("marks explicitly large one-off expenses as non-daily impact", () => {
  const result = parseExpenseText("крупная разовая покупка продукты 2000 бат", {
    now: new Date("2026-06-06T10:00:00+07:00")
  });

  assert.equal(result.expenses[0].amount, 2000);
  assert.equal(result.expenses[0].category_slug, "groceries");
  assert.equal(result.expenses[0].budget_impact, "large_oneoff");
});

test("parses added currency aliases and education category", () => {
  const result = parseExpenseText("English 1000 евро");

  assert.equal(result.expenses[0].currency, "EUR");
  assert.equal(result.expenses[0].category_slug, "education");
});

test("parses exact router aliases into gear without broad inflection matching", () => {
  for (const [text, amount, currency] of [
    ["роутер 1594 рубля", 1594, "RUB"],
    ["router 1594 RUB", 1594, "RUB"]
  ]) {
    const result = parseExpenseText(text, { now: new Date("2026-06-01T10:00:00Z") });
    assert.equal(result.expenses.length, 1, text);
    assert.equal(result.expenses[0].description, text.startsWith("роутер") ? "роутер" : "router", text);
    assert.equal(result.expenses[0].amount, amount, text);
    assert.equal(result.expenses[0].currency, currency, text);
    assert.equal(result.expenses[0].category_slug, "gear", text);
    assert.equal(result.expenses[0].needs_review, false, text);
  }

  for (const text of ["роутерный 1594 рубля", "роутера 1594 рубля", "routering 1594 RUB"]) {
    const result = parseExpenseText(text, { now: new Date("2026-06-01T10:00:00Z") });
    assert.equal(result.expenses[0].category_slug, "other", text);
    assert.equal(result.expenses[0].needs_review, true, text);
  }

  const conflicting = parseExpenseText("router кофе 1594 RUB", { now: new Date("2026-06-01T10:00:00Z") });
  assert.equal(conflicting.expenses[0].category_slug, "food_cafe");
});

test("parses unambiguous public transport terms without matching electricity", () => {
  for (const text of [
    "электричка 61 руб",
    "электропоезд 61 руб",
    "автобус 73 руб",
    "метро 100 руб",
    "маршрутка 73 руб",
    "трамвай 73 руб",
    "троллейбус 73 руб",
    "общественный транспорт 73 руб",
    "заправка байка 73 руб",
    "сервис байка 73 руб",
    "ремонт велосипеда 73 руб"
  ]) {
    const result = parseExpenseText(text);
    assert.equal(result.expenses[0].category_slug, "transport", text);
  }

  assert.equal(parseExpenseText("электричество 1000 руб").expenses[0].category_slug, "home");
});

test("parses amount before English description", () => {
  const result = parseExpenseText("120 grab", {
    now: new Date("2026-06-01T12:30:00+07:00")
  });

  assert.equal(result.expenses.length, 1);
  assert.equal(result.expenses[0].amount, 120);
  assert.equal(result.expenses[0].description, "grab");
  assert.equal(result.expenses[0].category_slug, "transport");
});

test("preserves dot and comma decimal separators for GEL amounts", () => {
  for (const input of ["мороженое 6.55 лари", "мороженое 6,55 лари"]) {
    const result = parseExpenseText(input, { defaultCurrency: "THB", timeZone: "Asia/Tbilisi" });
    assert.equal(result.expenses[0].amount, 6.55, input);
    assert.equal(result.expenses[0].currency, "GEL", input);
  }
});

test("parses English relative dates and category keywords", () => {
  const result = parseExpenseText("yesterday groceries 900", {
    now: new Date("2026-06-03T12:00:00+07:00")
  });

  assert.equal(result.expenses.length, 1);
  assert.equal(result.expenses[0].spent_at.slice(0, 10), "2026-06-02");
  assert.equal(result.expenses[0].category_slug, "groceries");
});

test("parses attached currency symbols deterministically", () => {
  const examples = [
    ["coffee $50", 50, "USD"],
    ["coffee 50฿", 50, "THB"],
    ["coffee 120₽", 120, "RUB"],
    ["coffee 20€", 20, "EUR"],
    ["coffee 30₾", 30, "GEL"]
  ];

  for (const [text, amount, currency] of examples) {
    const result = parseExpenseText(text);
    assert.equal(result.expenses[0].amount, amount, text);
    assert.equal(result.expenses[0].currency, currency, text);
  }
});

test("rejects ambiguous amount formats locally", () => {
  const result = parseExpenseText("coffee 1,200");

  assert.equal(result.expenses.length, 0);
});

test("rejects small leading bare integer that could be quantity", () => {
  const result = parseExpenseText("2 coffee");
  const russian = parseExpenseText("2 кофе");

  assert.equal(result.expenses.length, 0);
  assert.equal(russian.expenses.length, 0);
});

test("parses small trailing bare integer as amount after description", () => {
  const english = parseExpenseText("coffee 8");
  const russian = parseExpenseText("чай 8");

  assert.equal(english.expenses.length, 1);
  assert.equal(english.expenses[0].amount, 8);
  assert.equal(russian.expenses.length, 1);
  assert.equal(russian.expenses[0].amount, 8);
  assert.equal(russian.expenses[0].category_slug, "other");
});

test("parses clean English multi-expense split", () => {
  const result = parseExpenseText("taxi 120, coffee 80");

  assert.equal(result.expenses.length, 2);
  assert.deepEqual(result.expenses.map((expense) => expense.amount), [120, 80]);
  assert.deepEqual(result.expenses.map((expense) => expense.category_slug), ["transport", "food_cafe"]);
});

test("applies relative dates per expense segment", () => {
  const result = parseExpenseText("вчера кофе 200 бат, сегодня шоколадка 100 бат", {
    now: new Date("2026-06-03T12:00:00+07:00")
  });

  assert.equal(result.expenses.length, 2);
  assert.equal(result.expenses[0].spent_at.slice(0, 10), "2026-06-02");
  assert.equal(result.expenses[1].spent_at.slice(0, 10), "2026-06-03");
});

test("marks the category as parser-provided", () => {
  const result = parseExpenseText("coffee 80", {
    now: new Date("2026-06-01T10:00:00+07:00")
  });

  assert.equal(result.expenses[0].category_source, "parser");
});

test("uses one million as the default maximum local amount", () => {
  const atLimit = parseExpenseText("laptop 1000000");
  const aboveLimit = parseExpenseText("laptop 1000001");

  assert.equal(atLimit.expenses.length, 1);
  assert.equal(atLimit.expenses[0].amount, 1_000_000);
  assert.equal(aboveLimit.expenses.length, 0);
});

test("allows caller to override the maximum local amount", () => {
  const result = parseExpenseText("laptop 1000001", { maxLocalAmount: 2_000_000 });

  assert.equal(result.expenses.length, 1);
  assert.equal(result.expenses[0].amount, 1_000_001);
});

test("preserves accepted Russian parser regressions", () => {
  const examples = [
    ["купил кофе за 80 бат", [80]],
    ["потратил на кофе 80", [80]],
    ["кофе на 80 бат", [80]],
    ["запиши кофе 80", [80]],
    ["купил два кофе за 80", [80]],
    ["два кофе 160", [160]],
    ["кофе 80 и молоко 100", [80, 100]]
  ];

  for (const [text, amounts] of examples) {
    const result = parseExpenseText(text);
    assert.deepEqual(result.expenses.map((expense) => expense.amount), amounts, text);
    assert.deepEqual(result.notes, [], text);
  }
});

test("merges ASR punctuation when the next part starts with an amount", () => {
  const digit = parseExpenseText("кофе, 80 бат");
  const command = parseExpenseText("Запиши кофе, 80 бат.");
  const multi = parseExpenseText("кофе 80, молоко 100");

  assert.equal(digit.expenses.length, 1);
  assert.equal(digit.expenses[0].amount, 80);
  assert.equal(digit.expenses[0].currency, "THB");
  assert.equal(command.expenses.length, 1);
  assert.equal(command.expenses[0].amount, 80);
  assert.deepEqual(multi.expenses.map((expense) => expense.amount), [80, 100]);
});

test("parses Russian amount words only when they look like an amount", () => {
  const examples = [
    ["молоко сто бат", 100, "THB"],
    ["кофе восемьдесят бат", 80, "THB"],
    ["обед двести пятьдесят бат", 250, "THB"],
    ["такси триста бат", 300, "THB"],
    ["продукты одна тысяча двести бат", 1200, "THB"],
    ["еда две тысячи триста пятьдесят бат", 2350, "THB"],
    ["купил кофе за восемьдесят бат", 80, "THB"],
    ["Молоко, сто бат", 100, "THB"]
  ];

  for (const [text, amount, currency] of examples) {
    const result = parseExpenseText(text);
    assert.equal(result.expenses.length, 1, text);
    assert.equal(result.expenses[0].amount, amount, text);
    assert.equal(result.expenses[0].currency, currency, text);
  }
});

test("does not turn Russian quantity words or invalid number grammar into amounts", () => {
  const quantity = parseExpenseText("два кофе");
  const invalidRepeated = parseExpenseText("сто сто бат");
  const supportedThousands = parseExpenseText("десять тысяч бат");
  const embeddedWord = parseExpenseText("стоянка 200");

  assert.equal(quantity.expenses.length, 0);
  assert.equal(invalidRepeated.expenses.length, 0);
  assert.equal(supportedThousands.expenses[0].amount, 10_000);
  assert.equal(embeddedWord.expenses.length, 1);
  assert.equal(embeddedWord.expenses[0].amount, 200);
  assert.equal(embeddedWord.expenses[0].description, "стоянка");
});

test("cleans Russian filler words dangling prepositions and added currency aliases", () => {
  const coffee = parseExpenseText("купил кофе за 80 бат");
  const spentCoffee = parseExpenseText("потратил на кофе 80");
  const ticket = parseExpenseText("билет на самолет 3000");
  const bahtTypo = parseExpenseText("кофе 80 бахт");
  const rub = parseExpenseText("такси 200 рубля");
  const usd = parseExpenseText("обед 10 доллара");

  assert.equal(coffee.expenses[0].description, "кофе");
  assert.equal(spentCoffee.expenses[0].description, "кофе");
  assert.equal(ticket.expenses[0].description, "билет на самолет");
  assert.equal(bahtTypo.expenses[0].currency, "THB");
  assert.equal(bahtTypo.expenses[0].description, "кофе");
  assert.equal(rub.expenses[0].currency, "RUB");
  assert.equal(usd.expenses[0].currency, "USD");
});

test("does not add a Cyrillic category bypass outside the category model", () => {
  const phone = parseExpenseText("купил телефон 10000");
  const movieTicket = parseExpenseText("билет в кино 300");

  assert.notEqual(phone.expenses[0].category_slug, "subscriptions");
  assert.equal(movieTicket.expenses[0].category_slug, "entertainment");
});

test("preserves English parser regressions and ASR punctuation", () => {
  const examples = [
    ["coffee 80", 80, "coffee"],
    ["coffee 80 baht", 80, "coffee"],
    ["coffee for 80 baht", 80, "coffee"],
    ["spent 80 baht on coffee", 80, "coffee"],
    ["add coffee 80", 80, "coffee"],
    ["milk 120 baht", 120, "milk"],
    ["lunch 250 baht", 250, "lunch"],
    ["taxi 300 baht", 300, "taxi"],
    ["coffee, 80 baht", 80, "coffee"],
    ["Add coffee, 80 baht.", 80, "coffee"],
    ["milk, 120 baht", 120, "milk"],
    ["bought coffee for 80 baht", 80, "coffee"],
    ["paid for internet 600", 600, "internet"]
  ];

  for (const [text, amount, description] of examples) {
    const result = parseExpenseText(text);
    assert.equal(result.expenses.length, 1, text);
    assert.equal(result.expenses[0].amount, amount, text);
    assert.equal(result.expenses[0].description, description, text);
  }

  const multi = parseExpenseText("coffee 80, milk 100");
  assert.deepEqual(multi.expenses.map((expense) => expense.amount), [80, 100]);
});

test("English description cleanup keeps meaningful internal prepositions", () => {
  const result = parseExpenseText("ticket to Bangkok 500");

  assert.equal(result.expenses[0].description, "ticket to bangkok");
});
