// Homepage CVR materialized view: query shape and failure isolation.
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

// Split the statement into its outer / sessions / orders parts for assertions.
function parts(sql) {
  const sessionsStart = sql.indexOf("FROM (");
  const ordersStart = sql.indexOf("LEFT JOIN (");
  return {
    outer: sql.slice(0, sessionsStart),
    sessions: sql.slice(sessionsStart, ordersStart),
    orders: sql.slice(ordersStart, sql.indexOf("ON DUPLICATE KEY UPDATE")),
  };
}

describe("HOMEPAGE_MV_UPSERT_SQL", () => {
  const sql = p.HOMEPAGE_MV_UPSERT_SQL;
  const { outer, sessions, orders } = parts(sql);

  test("upserts date + sessions + orders + cvr into the homepage MV", () => {
    assert.match(outer, /INSERT INTO mv_homepage_sessions_daily/);
    assert.match(outer, /\(date, sessions, orders, conversion_rate_pct\)/);
    assert.match(sql, /ON DUPLICATE KEY UPDATE/);
  });

  test("CVR is orders / sessions * 100 rounded to 4dp, 0 when there are no sessions", () => {
    assert.match(outer, /WHEN s\.sessions > 0/);
    assert.match(outer, /ROUND\(COALESCE\(o\.orders, 0\) \/ s\.sessions \* 100, 4\)/);
  });

  test("sessions: Homepage landing rows only, one total per day (not split by UTM / referrer)", () => {
    assert.match(sessions, /landing_page_type = 'Homepage'/);
    assert.match(sessions, /SUM\(sessions\) AS sessions/);
    const groupBy = sessions.slice(sessions.indexOf("GROUP BY"));
    assert.match(groupBy, /GROUP BY date\s/);
    for (const dim of ["utm_", "referrer", "landing_page_path"]) {
      assert.ok(!groupBy.includes(dim), `grouping must not include ${dim}`);
    }
  });

  test("orders: distinct orders that landed on '/' or a path Shopify typed as Homepage that day", () => {
    assert.match(orders, /COUNT\(DISTINCT order_id\) AS orders/);
    assert.ok(!/COUNT\(\*\)/.test(orders));
    assert.match(orders, /WHERE created_dt = \?/);
    assert.match(orders, /landing_page_path IN \(\s*SELECT '\/'/);
    assert.match(orders, /SELECT LOWER\(landing_page_path_norm\)\s+FROM product_sessions_snapshot/);
    assert.match(orders, /landing_page_type = 'Homepage'/);
  });

  test("takes three date params and has no product attribution", () => {
    assert.equal(sql.split("?").length - 1, 3);
    assert.ok(!/product_id/.test(sql));
    assert.ok(!/product_landing_mapping/.test(sql));
  });
});

describe("refreshMaterializedViews isolation (homepage)", () => {
  test("a homepage MV failure is warned about and does not fail the other views", async () => {
    const pool = makeFakePool((sql) => {
      if (/INSERT INTO mv_homepage_sessions_daily/.test(sql)) {
        throw new Error("Unknown column 'landing_page_path' in 'where clause'");
      }
      return defaultQueryHandler(sql);
    });
    const brand = makeBrand({ pool });

    await p.refreshMaterializedViews(brand, DAY); // must not throw

    assert.equal(pool.calls.length, 6);
    assert.equal(pool.released, 1);
    assert.ok(
      console.warn.mock.calls.some((c) => /Homepage MV refresh skipped/.test(c.arguments[0])),
    );
  });

  test("a collection MV failure does not stop the homepage MV", async () => {
    const pool = makeFakePool((sql) => {
      if (/INSERT INTO mv_collection_sessions_by_path_daily/.test(sql)) throw new Error("collection fail");
      return defaultQueryHandler(sql);
    });
    await p.refreshMaterializedViews(makeBrand({ pool }), DAY);
    assert.ok(pool.calls.some((c) => /INSERT INTO mv_homepage_sessions_daily/.test(c.sql)));
  });
});
