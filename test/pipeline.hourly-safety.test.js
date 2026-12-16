// A failed hourly fetch must not delete or partially replace the day's rows.
import { test, describe, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import {
  setTestEnv,
  makeBrand,
  httpResp,
  shopifyqlResp,
  mockShopifyQL,
  fastTimers,
  silenceConsole,
  sqlLog,
} from "./helpers.js";

setTestEnv({
  SHOPIFYQL_FETCH_MAX_RETRIES: "2",
  SHOPIFYQL_HOURLY_DIM_MAX_RETRIES: "2",
  HOURLY_PRODUCT_SESSIONS_ENABLED: "true",
});
const p = await import("../pipeline.js");

const DAY = "2024-06-01";
const hourlyDimWrites = (brand) =>
  sqlLog(brand.pool).filter((s) =>
    /^(INSERT INTO|DELETE FROM|UPDATE) hourly_product_(sessions|performance_rollup)\b/.test(s),
  );
const sliceHour = (body) => body.query.match(/T(\d{2}):00:00 UNTIL/)?.[1];
const isAllHours = (body) => /GROUP BY\s+hour_of_day,/.test(body.query);

beforeEach(() => {
  silenceConsole();
  fastTimers();
  mock.method(axios, "get", async () => httpResp(200, { products: [] }));
});
afterEach(() => mock.restoreAll());

// The single all-hours query returns nothing, which forces the 24 hour slices.
const slices = (sliceResponse) =>
  mockShopifyQL(axios, {
    onPost: (_url, body) => {
      if (isAllHours(body)) return shopifyqlResp([]);
      const hour = sliceHour(body);
      return hour === undefined ? null : sliceResponse(Number(hour));
    },
  });

describe("hourly product sessions", () => {
  test("all hours succeed: the day is upserted and swept", async () => {
    slices(() => shopifyqlResp([{ landing_page_path: "/products/a", sessions: 1 }]));
    const brand = makeBrand();
    await p.processBrand(brand, DAY);
    const writes = hourlyDimWrites(brand);
    assert.ok(writes.some((s) => s.startsWith("INSERT INTO hourly_product_sessions")));
    assert.ok(writes.some((s) => s.startsWith("DELETE FROM hourly_product_sessions")));
  });

  test("one hour fails: nothing of that day is written or deleted", async () => {
    slices((hour) =>
      hour === 5 ? httpResp(503) : shopifyqlResp([{ landing_page_path: "/products/a", sessions: 1 }]),
    );
    const brand = makeBrand();
    await p.processBrand(brand, DAY);
    assert.deepEqual(hourlyDimWrites(brand), []);
  });

  test("successful but empty hours are not a failure and delete nothing", async () => {
    slices(() => shopifyqlResp([]));
    const brand = makeBrand();
    await p.processBrand(brand, DAY);
    assert.ok(!hourlyDimWrites(brand).some((s) => /(INSERT INTO|DELETE FROM) hourly_product_sessions\b/.test(s)));
    assert.ok(!console.error.mock.calls.some((c) => /Skipping hourly product sessions/.test(c.arguments[0])));
  });

  test("an auth failure part way through writes nothing for the day", async () => {
    slices((hour) => (hour >= 5 ? httpResp(401) : shopifyqlResp([{ landing_page_path: "/products/a" }])));
    const brand = makeBrand();
    await p.processBrand(brand, DAY);
    assert.deepEqual(hourlyDimWrites(brand), []);
  });
});
