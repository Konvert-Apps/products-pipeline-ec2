// Shopify 401 handling for brands on expiring tokens: ask deployment-service for a
// valid token, keep it in memory and resend once. Refreshing happens only there.
import { ShopifyQLFetchError } from "./shopifyql_utils.js";

const TOKEN_REQUEST_TIMEOUT_MS = 120000;

// Extends ShopifyQLFetchError so existing "skip, keep the previous data" handlers apply.
export class ShopifyAuthError extends ShopifyQLFetchError {
  constructor(message) {
    super(message);
    this.name = "ShopifyAuthError";
  }
}

async function replaceToken(brand, rejected) {
  // Another request for this brand may already have stored the new token.
  if (brand.accessToken !== rejected) return;

  const baseUrl = (process.env.SHOPIFY_TOKEN_SERVICE_URL || "").replace(/\/+$/, "");
  const key = process.env.SHOPIFY_TOKEN_SERVICE_KEY || "";
  const fail = (why) => new ShopifyAuthError(`[${brand.tag}] Shopify returned HTTP 401 and ${why}.`);
  if (!baseUrl || !key) throw fail("the token service is not configured");
  if (!brand.id) throw fail("the brand id is unknown");

  let status;
  let token;
  try {
    const resp = await fetch(`${baseUrl}/internal/shopify/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-token-service-key": key },
      body: JSON.stringify({ brand_id: Number(brand.id), stale_token: rejected }),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
    status = resp.status;
    if (status === 200) token = (await resp.json()).access_token;
  } catch (err) {
    throw fail(`the token service request failed (${err.name})`);
  }
  if (status !== 200) throw fail(`the token service answered HTTP ${status}`);
  if (!token || token === rejected) throw fail("no newer token is available");
  brand.accessToken = token;
}

// `request(token)` must resolve with the response for any status (validateStatus: () => true).
export async function withShopifyAuth(brand, request) {
  const used = brand.accessToken;
  const resp = await request(used);
  if (resp?.status !== 401) return resp;

  await replaceToken(brand, used);
  const retried = await request(brand.accessToken);
  if (retried?.status === 401) {
    throw new ShopifyAuthError(`[${brand.tag}] Shopify rejected the refreshed token with HTTP 401.`);
  }
  return retried;
}
