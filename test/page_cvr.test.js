// Store-page (/pages/<handle>) CVR materialized view: query shape and failure isolation.
import { test, describe, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import {
  setTestEnv,
  makeBrand,
  makeFakePool,
  defaultQueryHandler,
  silenceConsole,
} from "./helpers.js";

setTestEnv();
const p = await import("../pipeline.js");

const DAY = "2024-06-01";

beforeEach(() => silenceConsole());
afterEach(() => mock.restoreAll());

function parts(sql) {
  const sessionsStart = sql.indexOf("FROM (");
  const ordersStart = sql.indexOf("LEFT JOIN (");
  return {
    outer: sql.slice(0, sessionsStart),
    sessions: sql.slice(sessionsStart, ordersStart),
    orders: sql.slice(ordersStart, sql.indexOf("ON DUPLICATE KEY UPDATE")),
  };
}

describe("PAGE_PATH_REGEX", () => {
  const re = new RegExp(p.PAGE_PATH_REGEX);

  test("matches exactly /pages/<handle>", () => {
    for (const path of ["/pages/about-us", "/pages/diwali-offer", "/pages/contact"]) {
      assert.ok(re.test(path), path);
    }
  });

  test("rejects everything that is not a store-page landing", () => {
    for (const path of [
      "/pages/",
      "/pages",
      "/pages/a/b",
      "/collections/shoes",
      "/products/nike-air",
      "/",
      "/en/pages/about-us", // locale prefix: same V1 limitation as collections
      "/blogs/news/pages",
    ]) {
      assert.ok(!re.test(path), path);
    }
  });
});

describe("PAGE_MV_UPSERT_SQL", () => {
  const sql = p.PAGE_MV_UPSERT_SQL;
  const { outer, sessions, orders } = parts(sql);

  test("upserts date + page_path + sessions + orders + cvr into the page MV", () => {
    assert.match(outer, /INSERT INTO mv_page_sessions_by_path_daily/);
    assert.match(outer, /\(date, page_path, sessions, orders, conversion_rate_pct\)/);
    assert.match(sql, /ON DUPLICATE KEY UPDATE/);
  });

  test("CVR is orders / sessions * 100 rounded to 4dp, 0 when there are no sessions", () => {
    assert.match(outer, /WHEN s\.sessions > 0/);
    assert.match(outer, /ROUND\(COALESCE\(o\.orders, 0\) \/ s\.sessions \* 100, 4\)/);
  });

  test("sessions: picked by exact /pages/<handle> path, one total per date+page", () => {
    assert.ok(sessions.includes(`LOWER(landing_page_path_norm) REGEXP '${p.PAGE_PATH_REGEX}'`));
    assert.ok(!/landing_page_type/.test(sessions), "must not depend on Shopify's page type name");
    assert.match(sessions, /SUM\(sessions\) AS sessions/);
    const groupBy = sessions.slice(sessions.indexOf("GROUP BY"));
    assert.match(groupBy, /GROUP BY date, LOWER\(landing_page_path_norm\)/);
    for (const dim of ["utm_", "referrer"]) {
      assert.ok(!groupBy.includes(dim), `grouping must not include ${dim}`);
    }
  });

  test("orders: COUNT(DISTINCT order_id) by the same exact page path", () => {
    assert.match(orders, /COUNT\(DISTINCT order_id\) AS orders/);
    assert.ok(!/COUNT\(\*\)/.test(orders));
    assert.match(orders, /WHERE created_dt = \?/);
    assert.ok(orders.includes(`landing_page_path REGEXP '${p.PAGE_PATH_REGEX}'`));
    assert.match(orders, /GROUP BY created_dt, landing_page_path/);
    assert.match(orders, /ON o\.page_path\s+= s\.page_path/);
  });

  test("takes two date params and has no product attribution", () => {
    assert.equal(sql.split("?").length - 1, 2);
    assert.ok(!/product_id/.test(sql));
  });
});

describe("refreshMaterializedViews isolation (pages)", () => {
  test("a page MV failure is warned about and does not fail the other views", async () => {
    const pool = makeFakePool((sql) => {
      if (/INSERT INTO mv_page_sessions_by_path_daily/.test(sql)) {
        throw new Error("Unknown column 'landing_page_path' in 'where clause'");
      }
      return defaultQueryHandler(sql);
    });
    await p.refreshMaterializedViews(makeBrand({ pool }), DAY); // must not throw
    assert.equal(pool.calls.length, 6);
    assert.equal(pool.released, 1);
    assert.ok(console.warn.mock.calls.some((c) => /Page MV refresh skipped/.test(c.arguments[0])));
  });
});
