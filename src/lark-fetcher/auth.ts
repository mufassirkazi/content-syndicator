// =============================================================================
// lark-fetcher/auth.ts — Lark tenant_access_token management
// =============================================================================
// Lark uses a server-side OAuth flow for internal apps:
//   POST /auth/v3/tenant_access_token/internal
//   Body: { app_id, app_secret }
//   Response: { code, msg, tenant_access_token, expire }
//
// Tokens are valid for 2 hours. We cache the token in memory and refresh it
// automatically when it is within TOKEN_REFRESH_THRESHOLD_MS of expiry.
//
// Lark docs:
//   https://open.larksuite.com/document/server-docs/authentication-management/access-token/tenant_access_token_internal
// =============================================================================

import { LarkApiError, LarkNetworkError } from './errors.js';

// Refresh token 5 minutes before it expires to avoid race conditions
const TOKEN_REFRESH_THRESHOLD_MS = 5 * 60 * 1000;

interface TokenCache {
  token: string;
  expiresAt: number; // Unix ms
}

// Module-level in-process cache — one entry per (appId, baseUrl) pair.
// Key: `${baseUrl}::${appId}`
const tokenCache = new Map<string, TokenCache>();

interface TenantTokenResponse {
  code: number;
  msg: string;
  tenant_access_token: string;
  /** Seconds until token expiry (typically 7200) */
  expire: number;
}

/**
 * Obtain a valid `tenant_access_token` for the given Lark app credentials.
 *
 * Tokens are cached in memory and automatically refreshed when they are within
 * 5 minutes of expiry. This function is safe to call on every API request.
 *
 * @param appId     - Lark App ID (e.g. "cli_xxxxxxxxxxxxxxxx")
 * @param appSecret - Lark App Secret
 * @param baseUrl   - API base URL (Lark global or Feishu China)
 * @returns A valid bearer token string
 * @throws {LarkApiError}     when the API returns a non-zero error code
 * @throws {LarkNetworkError} when the HTTP request fails entirely
 */
export async function getAccessToken(
  appId: string,
  appSecret: string,
  baseUrl: string,
): Promise<string> {
  const cacheKey = `${baseUrl}::${appId}`;
  const cached = tokenCache.get(cacheKey);

  if (cached !== undefined && Date.now() < cached.expiresAt - TOKEN_REFRESH_THRESHOLD_MS) {
    return cached.token;
  }

  // Refuse to send credentials over plain HTTP — a misconfigured LARK_BASE_URL
  // (e.g. "http://" instead of "https://") would leak app_secret in plaintext.
  if (!baseUrl.startsWith('https://')) {
    throw new LarkApiError({
      code: -1,
      larkMessage:
        `LARK_BASE_URL must use HTTPS to protect credentials, but got: "${baseUrl}". ` +
        `Use "https://open.larksuite.com/open-apis" (global) or ` +
        `"https://open.feishu.cn/open-apis" (China).`,
      httpStatus: 0,
      context: 'getAccessToken',
    });
  }

  const url = `${baseUrl}/auth/v3/tenant_access_token/internal`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      // NOTE: app_secret is required by the Lark auth API and must be in the
      // request body. It is never logged — error paths only surface app_id.
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
  } catch (err) {
    throw new LarkNetworkError('getAccessToken', err);
  }

  let body: TenantTokenResponse;
  try {
    body = (await response.json()) as TenantTokenResponse;
  } catch {
    throw new LarkApiError({
      code: -1,
      larkMessage: `Failed to parse auth response (HTTP ${response.status})`,
      httpStatus: response.status,
      context: 'getAccessToken',
    });
  }

  if (body.code !== 0) {
    throw new LarkApiError({
      code: body.code,
      larkMessage: body.msg,
      httpStatus: response.status,
      context: 'getAccessToken',
    });
  }

  const entry: TokenCache = {
    token: body.tenant_access_token,
    // `expire` is in seconds; convert to ms and record absolute timestamp
    expiresAt: Date.now() + body.expire * 1000,
  };
  tokenCache.set(cacheKey, entry);

  return entry.token;
}

/**
 * Evict the cached token for the given app, forcing a fresh fetch on the next call.
 * Useful in tests or after a 401 response.
 */
export function evictTokenCache(appId: string, baseUrl: string): void {
  tokenCache.delete(`${baseUrl}::${appId}`);
}
