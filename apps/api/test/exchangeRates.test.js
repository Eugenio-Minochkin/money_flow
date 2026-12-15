import test from "node:test";
import assert from "node:assert/strict";

import { SUPPORTED_CURRENCIES } from "../../../packages/shared/src/currencies.js";
import { createExchangeRateProvider } from "../src/exchangeRates.js";

test("passes a finite deadline signal to exchange-rate provider fetches", async () => {
  const signals = [];
  const provider = createExchangeRateProvider({
    requestTimeoutMs: 25,
    async fetchImpl(_url, options) {
      signals.push(options?.signal);
      throw new Error("provider unavailable");
    }
  });

  await provider.ratesFor(new Date("2026-06-02T10:00:00+07:00"));

  assert.equal(signals.length, 2);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal));
});

test("queue cancellation aborts exchange-rate lookup without trying the fallback provider", async () => {
  const controller = new AbortController();
  let fetches = 0;
  const provider = createExchangeRateProvider({
    async fetchImpl(_url, options) {
      fetches += 1;
      controller.abort(new Error("queue deadline exceeded"));
      await new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        if (options.signal.aborted) reject(options.signal.reason);
      });
    }
  });

  await assert.rejects(
    () => provider.ratesFor(new Date("2026-06-03T10:00:00+07:00"), { signal: controller.signal }),
    /queue deadline exceeded/
  );
  assert.equal(fetches, 1);
});

test("uses RUB and THB rates from Open ER API when available", async () => {
  const urls = [];
  const provider = createExchangeRateProvider({
    async fetchImpl(url) {
      urls.push(url);
      return {
        ok: true,
        async json() {
          return {
            result: "success",
            time_last_update_utc: "Tue, 02 Jun 2026 00:02:32 +0000",
            rates: {
              BYN: 3.012345,
              EUR: 0.879,
              GEL: 2.7,
              IDR: 16200,
              RUB: 71.811965,
              THB: 32.602547
            }
          };
        }
      };
    }
  });

  const rates = await provider.ratesFor(new Date("2026-06-02T10:00:00+07:00"));

  assert.equal(rates.source, "open-er-api:2026-06-02");
  assert.equal(rates.USD.THB, 32.602547);
  assert.equal(Math.round(rates.EUR.THB * 10000) / 10000, 37.0905);
  assert.equal(Math.round(rates.IDR.THB * 1000000) / 1000000, 0.002013);
  assert.equal(Math.round(rates.RUB.THB * 10000) / 10000, 0.4540);
  assert.equal(urls[0], "https://open.er-api.com/v6/latest/USD");
});

test("falls back to Frankfurter when Open ER API is unavailable", async () => {
  const provider = createExchangeRateProvider({
    async fetchImpl(url) {
      if (url.includes("open.er-api.com")) {
        return { ok: false, async json() { return {}; } };
      }
      return {
        ok: true,
        async json() {
          return {
            date: "2026-06-01",
            rates: {
              EUR: 0.88,
              IDR: 16000,
              THB: 32.555
            }
          };
        }
      };
    }
  });

  const rates = await provider.ratesFor(new Date("2026-06-02T10:00:00+07:00"));

  assert.equal(rates.source, "frankfurter:2026-06-01");
  assert.equal(rates.USD.THB, 32.555);
  assert.equal(Math.round(rates.EUR.THB * 10000) / 10000, 36.9943);
  assert.equal(Math.round(rates.IDR.THB * 1000000) / 1000000, 0.002035);
});

test("rate provider failures notify admins while falling back to manual rates", async () => {
  const alerts = [];
  const provider = createExchangeRateProvider({
    async fetchImpl() {
      throw new Error("rates provider unavailable");
    },
    adminAlertService: {
      async notifyAdminError(error, context) {
        alerts.push({ error, context });
      }
    }
  });

  const rates = await provider.ratesFor(new Date("2026-06-02T10:00:00+07:00"));

  assert.match(rates.source, /^manual-fallback:/);
  assert.equal(alerts.length, 2);
  assert.equal(alerts[0].error.message, "rates provider unavailable");
  assert.deepEqual(alerts[0].context, {
    source: "rates",
    operation: "open-er-api"
  });
  assert.deepEqual(alerts[1].context, {
    source: "rates",
    operation: "frankfurter"
  });
});

test("same-currency pair returns one without DB or provider access", async () => {
  let queries = 0;
  let fetches = 0;
  const provider = createExchangeRateProvider({
    pool: { async query() { queries += 1; return { rows: [] }; } },
    async fetchImpl() { fetches += 1; throw new Error("should not fetch"); }
  });

  const rate = await provider.getExchangeRate({
    date: new Date("2026-06-02T10:00:00+07:00"),
    baseCurrency: "usd",
    quoteCurrency: "USD"
  });

  assert.equal(rate.rate, 1);
  assert.equal(rate.source, "same-currency");
  assert.equal(queries, 0);
  assert.equal(fetches, 0);
});

test("an outage cannot poison the INR rate snapshot for the rest of the date", async () => {
  for (const manualFallbackEnabled of [true, false]) {
    for (const signal of [null, new AbortController().signal]) {
      let calls = 0;
      const provider = createExchangeRateProvider({ manualFallbackEnabled, async fetchImpl() {
        if (++calls <= 2) return { ok: false };
        return { ok: true, json: async () => ({ rates: { THB: 40, INR: 80 } }) };
      } });
      const read = () => provider.ratesFor("2026-06-02", { signal });
      if (manualFallbackEnabled) assert.equal((await read()).INR, undefined);
      else await assert.rejects(read, { code: "exchange_rate_unavailable" });
      assert.equal((await read()).INR?.THB, 0.5);
      assert.equal((await read()).INR?.THB, 0.5);
      assert.equal(calls, 3);
    }
  }
});

test("exact DB pair-date cache hit does not call external provider", async () => {
  let fetches = 0;
  const store = createRateStore([
    { rate_date: "2026-06-02", base_currency: "USD", quote_currency: "THB", rate: "32.5", provider: "open-er-api:2026-06-02" }
  ]);
  const provider = createExchangeRateProvider({
    pool: store.pool,
    async fetchImpl() { fetches += 1; throw new Error("should not fetch"); }
  });

  const rate = await provider.getExchangeRate({
    date: "2026-06-02",
    baseCurrency: "usd",
    quoteCurrency: "thb"
  });

  assert.equal(rate.rate, 32.5);
  assert.equal(rate.source, "exchange-rate-cache:open-er-api:2026-06-02");
  assert.equal(fetches, 0);
});

test("provider success saves derived pair rates and next request uses DB cache", async () => {
  let fetches = 0;
  const store = createRateStore();
  const provider = createExchangeRateProvider({
    pool: store.pool,
    async fetchImpl(url) {
      fetches += 1;
      assert.match(String(url), /open\.er-api\.com/);
      return {
        ok: true,
        async json() {
          return {
            time_last_update_utc: "Tue, 02 Jun 2026 00:02:32 +0000",
            rates: {
              BYN: 3.25,
              EUR: 0.88,
              GEL: 2.7,
              IDR: 16200,
              RUB: 71.8,
              THB: 32.65
            }
          };
        }
      };
    }
  });

  const first = await provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "USD", quoteCurrency: "THB" });
  const second = await provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "USD", quoteCurrency: "THB" });

  assert.equal(first.rate, 32.65);
  assert.equal(second.rate, 32.65);
  assert.equal(fetches, 1);
  assert.equal(store.writeCalls.length, 1);
  assert.equal(store.rowsFor("2026-06-02", "USD", "THB").length, 1);
});

test("provider rates persist every supported pair in one bulk write", async () => {
  const store = createRateStore();
  const usdRates = Object.fromEntries(SUPPORTED_CURRENCIES
    .filter(({ code }) => code !== "USD" && code !== "THB")
    .map(({ code }, index) => [code, index + 2]));
  usdRates.THB = 32.65;
  const provider = createExchangeRateProvider({
    pool: store.pool,
    async fetchImpl() {
      return { ok: true, async json() { return { time_last_update_utc: "2026-06-02", rates: usdRates }; } };
    }
  });

  await provider.ratesFor("2026-06-02");

  const expectedPairs = SUPPORTED_CURRENCIES.flatMap(({ code: baseCurrency }) => (
    SUPPORTED_CURRENCIES
      .filter(({ code: quoteCurrency }) => quoteCurrency !== baseCurrency)
      .map(({ code: quoteCurrency }) => [baseCurrency, quoteCurrency])
  ));
  assert.equal(store.writeCalls.length, 1);
  assert.equal(store.writeCalls[0].baseCurrencies.length, expectedPairs.length);
  const actualPairs = store.writeCalls[0].baseCurrencies.map((baseCurrency, index) => [baseCurrency, store.writeCalls[0].quoteCurrencies[index]]);
  const actualPairKeys = actualPairs.map(([base, quote]) => `${base}/${quote}`).sort();
  const expectedPairKeys = expectedPairs.map(([base, quote]) => `${base}/${quote}`).sort();
  assert.deepEqual(actualPairKeys, expectedPairKeys);
  assert.equal(store.rowsForDate("2026-06-02").length, expectedPairs.length);
  for (const row of store.rowsForDate("2026-06-02")) {
    const baseThb = row.base_currency === "THB" ? 1 : 32.65 / (row.base_currency === "USD" ? 1 : usdRates[row.base_currency]);
    const quoteThb = row.quote_currency === "THB" ? 1 : 32.65 / (row.quote_currency === "USD" ? 1 : usdRates[row.quote_currency]);
    assert.equal(Number(row.rate), baseThb / quoteThb);
  }
});

test("provider success returns provider rate when DB cache save fails", async () => {
  const logs = [];
  const provider = createExchangeRateProvider({
    pool: createRateStore([], { failWrites: true }).pool,
    logger: { warn: (...args) => logs.push(args) },
    async fetchImpl() {
      return {
        ok: true,
        async json() {
          return {
            time_last_update_utc: "Tue, 02 Jun 2026 00:02:32 +0000",
            rates: {
              BYN: 3.25,
              EUR: 0.88,
              GEL: 2.7,
              IDR: 16200,
              RUB: 71.8,
              THB: 32.65
            }
          };
        }
      };
    }
  });

  const rate = await provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "USD", quoteCurrency: "THB" });

  assert.equal(rate.rate, 32.65);
  assert.equal(rate.source, "open-er-api:2026-06-02");
  assert.ok(logs.some(([message, context]) => (
    message === "[rates] provider succeeded; cache persist failed"
      && context.baseCurrency === "USD"
      && context.quoteCurrency === "THB"
  )));
});

test("ratesFor returns live provider rates when bulk cache save fails", async () => {
  const logs = [];
  const provider = createExchangeRateProvider({
    pool: createRateStore([], { failWrites: true }).pool,
    logger: { warn: (...args) => logs.push(args) },
    async fetchImpl() {
      return {
        ok: true,
        async json() {
          return {
            time_last_update_utc: "Tue, 02 Jun 2026 00:02:32 +0000",
            rates: { EUR: 0.88, THB: 32.65 }
          };
        }
      };
    }
  });

  const rates = await provider.ratesFor("2026-06-02");

  assert.equal(rates.source, "open-er-api:2026-06-02");
  assert.equal(rates.EUR.THB, 32.65 / 0.88);
  assert.ok(logs.some(([message]) => message === "[rates] provider succeeded; cache persist failed"));
});

test("exact DB cache read failure logs and continues through provider", async () => {
  const logs = [];
  let fetches = 0;
  const provider = createExchangeRateProvider({
    pool: createRateStore([], { failExactReads: true }).pool,
    logger: { warn: (...args) => logs.push(args) },
    async fetchImpl() {
      fetches += 1;
      return {
        ok: true,
        async json() {
          return {
            time_last_update_utc: "Tue, 02 Jun 2026 00:02:32 +0000",
            rates: {
              BYN: 3.25,
              EUR: 0.88,
              GEL: 2.7,
              IDR: 16200,
              RUB: 71.8,
              THB: 32.65
            }
          };
        }
      };
    }
  });

  const rate = await provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "USD", quoteCurrency: "THB" });

  assert.equal(rate.rate, 32.65);
  assert.equal(fetches, 1);
  assert.ok(logs.some(([message, context]) => (
    message === "[rates] exact cache read failed"
      && context.requestedDate === "2026-06-02"
      && context.baseCurrency === "USD"
      && context.quoteCurrency === "THB"
  )));
});

test("partial provider responses do not persist manual-derived pair rates", async () => {
  const logs = [];
  const store = createRateStore();
  const provider = createExchangeRateProvider({
    pool: store.pool,
    logger: { warn: (...args) => logs.push(args) },
    async fetchImpl() {
      return {
        ok: true,
        async json() {
          return {
            time_last_update_utc: "Tue, 02 Jun 2026 00:02:32 +0000",
            rates: {
              THB: 32.65
            }
          };
        }
      };
    }
  });

  const rate = await provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "RUB", quoteCurrency: "THB" });

  assert.match(rate.source, /^manual-fallback:/);
  assert.equal(store.rowsFor("2026-06-02", "USD", "THB").length, 1);
  assert.equal(store.rowsFor("2026-06-02", "RUB", "THB").length, 0);
  assert.ok(logs.some(([message, context]) => (
    message === "[rates] provider response missing requested pair; using manual fallback"
      && context.baseCurrency === "RUB"
      && context.quoteCurrency === "THB"
  )));
});

test("provider failure uses latest prior DB rate before manual fallback", async () => {
  const logs = [];
  const store = createRateStore([
    { rate_date: "2026-06-01", base_currency: "USD", quote_currency: "THB", rate: "32.4", provider: "open-er-api:2026-06-01" },
    { rate_date: "2026-06-05", base_currency: "USD", quote_currency: "THB", rate: "33.0", provider: "open-er-api:2026-06-05" }
  ]);
  const provider = createExchangeRateProvider({
    pool: store.pool,
    logger: { warn: (...args) => logs.push(args) },
    async fetchImpl() {
      throw new Error("rates provider unavailable");
    }
  });

  const rate = await provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "USD", quoteCurrency: "THB" });

  assert.equal(rate.rate, 32.4);
  assert.equal(rate.source, "exchange-rate-fallback:open-er-api:2026-06-01");
  assert.ok(logs.some(([message, context]) => message === "[rates] provider failed; using DB fallback" && context.fallbackUsed === true));
});

test("provider failure uses latest any-date DB rate when no prior rate exists", async () => {
  const store = createRateStore([
    { rate_date: "2026-06-05", base_currency: "USD", quote_currency: "THB", rate: "33.0", provider: "open-er-api:2026-06-05" }
  ]);
  const provider = createExchangeRateProvider({
    pool: store.pool,
    logger: { warn() {} },
    async fetchImpl() {
      throw new Error("rates provider unavailable");
    }
  });

  const rate = await provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "USD", quoteCurrency: "THB" });

  assert.equal(rate.rate, 33.0);
  assert.equal(rate.source, "exchange-rate-fallback:open-er-api:2026-06-05");
});

test("provider and DB fallback failure uses existing manual fallback as degraded mode", async () => {
  const logs = [];
  const provider = createExchangeRateProvider({
    pool: createRateStore().pool,
    logger: { warn: (...args) => logs.push(args) },
    async fetchImpl() {
      throw new Error("rates provider unavailable");
    }
  });

  const rate = await provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "USD", quoteCurrency: "THB" });

  assert.equal(rate.rate, 32.65);
  assert.match(rate.source, /^manual-fallback:/);
  assert.ok(logs.some(([message, context]) => message === "[rates] provider failed; using manual fallback" && context.fallbackUsed === "manual"));
});

test("provider failure falls through to manual fallback when fallback DB read fails", async () => {
  const logs = [];
  const provider = createExchangeRateProvider({
    pool: createRateStore([], { failFallbackReads: true }).pool,
    logger: { warn: (...args) => logs.push(args) },
    async fetchImpl() {
      throw new Error("rates provider unavailable");
    }
  });

  const rate = await provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "USD", quoteCurrency: "THB" });

  assert.equal(rate.rate, 32.65);
  assert.match(rate.source, /^manual-fallback:/);
  assert.ok(logs.some(([message, context]) => (
    message === "[rates] fallback cache read failed"
      && context.requestedDate === "2026-06-02"
      && context.baseCurrency === "USD"
      && context.quoteCurrency === "THB"
  )));
});

test("provider and fallback failure can return controlled exchange-rate error", async () => {
  const provider = createExchangeRateProvider({
    pool: createRateStore().pool,
    manualFallbackEnabled: false,
    logger: { warn() {} },
    async fetchImpl() {
      throw new Error("rates provider unavailable");
    }
  });

  await assert.rejects(
    () => provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "USD", quoteCurrency: "THB" }),
    (error) => error.name === "ExchangeRateUnavailableError" && error.code === "exchange_rate_unavailable"
  );
});

test("unknown currency returns a controlled exchange-rate error", async () => {
  const provider = createExchangeRateProvider({
    pool: createRateStore().pool,
    async fetchImpl() {
      throw new Error("should not fetch");
    }
  });

  await assert.rejects(
    () => provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "DOGE", quoteCurrency: "THB" }),
    (error) => error.name === "ExchangeRateUnavailableError" && error.code === "exchange_rate_unavailable"
  );
});

test("a provider omission for an expanded currency never becomes a manual rate", async () => {
  const provider = createExchangeRateProvider({
    pool: createRateStore().pool,
    logger: { warn() {} },
    async fetchImpl() {
      return { ok: true, async json() { return { rates: { THB: 32.65 } }; } };
    }
  });

  await assert.rejects(
    () => provider.getExchangeRate({ date: "2026-06-02", baseCurrency: "INR", quoteCurrency: "THB" }),
    (error) => error.name === "ExchangeRateUnavailableError" && error.code === "exchange_rate_unavailable"
  );
});

function createRateStore(initialRows = [], options = {}) {
  const rows = initialRows.map(normalizeRow);
  const rowIndexes = new Map(rows.map((row, index) => [rateRowKey(row), index]));
  const writeCalls = [];
  return {
    writeCalls,
    pool: {
      async query(sql, params = []) {
        const query = String(sql);
        if (query.includes("FROM exchange_rates") && query.includes("rate_date = $1")) {
          if (options.failExactReads) throw new Error("cache read failed");
          return { rows: rows.filter((row) => row.rate_date === params[0] && row.base_currency === params[1] && row.quote_currency === params[2]) };
        }
        if (query.includes("FROM exchange_rates") && query.includes("rate_date <= $3")) {
          if (options.failFallbackReads) throw new Error("fallback cache read failed");
          const matches = rows
            .filter((row) => row.base_currency === params[0] && row.quote_currency === params[1] && row.rate_date <= params[2])
            .sort((left, right) => right.rate_date.localeCompare(left.rate_date));
          return { rows: matches.slice(0, 1) };
        }
        if (query.includes("FROM exchange_rates") && query.includes("ORDER BY rate_date DESC")) {
          const matches = rows
            .filter((row) => row.base_currency === params[0] && row.quote_currency === params[1])
            .sort((left, right) => right.rate_date.localeCompare(left.rate_date));
          return { rows: matches.slice(0, 1) };
        }
        if (query.includes("INSERT INTO exchange_rates")) {
          if (options.failWrites) throw new Error("cache write failed");
          assert.match(query, /UNNEST/);
          const batch = {
            rate_date: params[0],
            provider: params[1],
            baseCurrencies: params[2],
            quoteCurrencies: params[3],
            rates: params[4]
          };
          writeCalls.push(batch);
          for (let index = 0; index < batch.baseCurrencies.length; index += 1) {
            upsertRow(rows, rowIndexes, normalizeRow({
              rate_date: batch.rate_date,
              base_currency: batch.baseCurrencies[index],
              quote_currency: batch.quoteCurrencies[index],
              rate: batch.rates[index],
              provider: batch.provider
            }));
          }
          return { rows: [] };
        }
        throw new Error(`unexpected query: ${query}`);
      }
    },
    rowsFor(rateDate, baseCurrency, quoteCurrency) {
      return rows.filter((row) => row.rate_date === rateDate && row.base_currency === baseCurrency && row.quote_currency === quoteCurrency);
    },
    rowsForDate(rateDate) {
      return rows.filter((row) => row.rate_date === rateDate);
    }
  };
}

function upsertRow(rows, rowIndexes, row) {
  const key = rateRowKey(row);
  const existingIndex = rowIndexes.get(key);
  if (existingIndex >= 0) rows[existingIndex] = row;
  else {
    rowIndexes.set(key, rows.length);
    rows.push(row);
  }
}

function rateRowKey(row) {
  return `${row.rate_date}/${row.base_currency}/${row.quote_currency}`;
}

function normalizeRow(row) {
  return {
    rate_date: row.rate_date,
    base_currency: String(row.base_currency).toUpperCase(),
    quote_currency: String(row.quote_currency).toUpperCase(),
    rate: String(row.rate),
    provider: row.provider,
    created_at: row.created_at ?? new Date("2026-06-02T00:00:00Z"),
    updated_at: row.updated_at ?? new Date("2026-06-02T00:00:00Z")
  };
}
