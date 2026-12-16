// 401 handling for brands on expiring tokens. Shopify and the token service are faked.
import { test, describe, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import {
  setTestEnv,
  makeBrand,
  httpResp,
  shopifyqlResp,
  queueAxiosPost,
  fastTimers,
  silenceConsole,
  mockShopifyQL,
  sqlLog,
} from "./helpers.js";

setTestEnv({
  SHOPIFY_TOKEN_SERVICE_URL: "http://tokens:8002/",
  SHOPIFY_TOKEN_SERVICE_KEY: "test-key",
});
const p = await import("../pipeline.js");
const { ShopifyAuthError } = await import("../shopifyAuth.js");

const DAY = "2024-06-01";
let tokenCalls;

function tokenService(status, body) {
  tokenCalls = [];
  mock.method(globalThis, "fetch", async (url, options) => {
    tokenCalls.push({ url, options });
    return { status, json: async () => body };
  });
}

beforeEach(() => {
  silenceConsole();
  fastTimers();
  tokenService(200, { access_token: "tok2" });
});
afterEach(() => mock.restoreAll());

const tokensSent = (post) => post.mock.calls.map((c) => c.arguments[2].headers["X-Shopify-Access-Token"]);

describe("Shopify 401", () => {
  test("gets a new token, retries once and keeps it in memory", async () => {
    const post = queueAxiosPost(axios, [httpResp(401), shopifyqlResp([{ a: 1 }])]);
    const brand = makeBrand();
    assert.deepEqual(await p.fetchShopifyQLSessions(brand, DAY), [{ a: 1 }]);

    assert.deepEqual(tokensSent(post), ["tok", "tok2"]);
    assert.equal(brand.accessToken, "tok2");
    assert.equal(tokenCalls.length, 1);
    assert.equal(tokenCalls[0].url, "http://tokens:8002/internal/shopify/token");
    assert.equal(tokenCalls[0].options.headers["x-token-service-key"], "test-key");
    assert.deepEqual(JSON.parse(tokenCalls[0].options.body), { brand_id: 1, stale_token: "tok" });
  });

  test("a second 401 fails without looping", async () => {
    const post = queueAxiosPost(axios, [httpResp(401)]);
    await assert.rejects(p.fetchShopifyQLSessions(makeBrand(), DAY), ShopifyAuthError);
    assert.equal(post.mock.callCount(), 2);
    assert.equal(tokenCalls.length, 1);
  });

  test("a legacy brand (same token back) is not retried", async () => {
    tokenService(200, { access_token: "tok" });
    const post = queueAxiosPost(axios, [httpResp(401)]);
    await assert.rejects(p.fetchShopifyQLSessions(makeBrand(), DAY), ShopifyAuthError);
    assert.equal(post.mock.callCount(), 1);
  });

  test("a token service error fails the request", async () => {
    tokenService(409, {});
    queueAxiosPost(axios, [httpResp(401)]);
    await assert.rejects(p.fetchHourlyDimensionSessions(makeBrand(), DAY), /token service answered HTTP 409/);
  });

  test("product sync retries with the new token", async () => {
    const get = mock.method(axios, "get", async (url, options) =>
      options.headers["X-Shopify-Access-Token"] === "tok"
        ? httpResp(401)
        : httpResp(200, { products: [{ id: 1, handle: "a" }] }),
    );
    const brand = makeBrand();
    await p.syncProductsForBrand(brand);
    assert.equal(get.mock.callCount(), 2);
    assert.equal(brand.pool.calls.length, 1);
  });

  test("an unrecoverable 401 writes nothing and records no sync", async () => {
    tokenService(503, {});
    mock.method(axios, "get", async () => httpResp(401));
    mockShopifyQL(axios, { onPost: () => httpResp(401) });
    const brand = makeBrand();

    await p.processBrand(brand, DAY);

    const writes = sqlLog(brand.pool).filter((s) => /^(INSERT|DELETE|UPDATE|REPLACE|TRUNCATE)/i.test(s));
    assert.deepEqual(writes, []);
  });
});
