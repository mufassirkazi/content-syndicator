// =============================================================================
// lark-fetcher/errors.ts — Structured error types for the Lark API client
// =============================================================================

/**
 * Thrown when the Lark API returns a non-zero `code` in its JSON response body,
 * or when the HTTP response status is outside the 2xx range.
 *
 * Lark error code reference:
 *   https://open.larksuite.com/document/server-docs/api-call-guide/server-error-codes
 *
 * Common codes:
 *   99991663 — app_access_token invalid or expired
 *   99991661 — tenant_access_token invalid or expired
 *   230013   — document not found
 *   230014   — insufficient document permissions
 */
export class LarkApiError extends Error {
  /** Lark API error code (from response body `code` field), or HTTP status */
  readonly code: number;
  /** Raw Lark API `msg` field */
  readonly larkMessage: string;
  /** HTTP status code of the response */
  readonly httpStatus: number;

  constructor(opts: {
    code: number;
    larkMessage: string;
    httpStatus: number;
    context?: string;
  }) {
    const contextPrefix = opts.context ? `[${opts.context}] ` : '';
    super(
      `${contextPrefix}Lark API error ${opts.code}: ${opts.larkMessage} (HTTP ${opts.httpStatus})`,
    );
    this.name = 'LarkApiError';
    this.code = opts.code;
    this.larkMessage = opts.larkMessage;
    this.httpStatus = opts.httpStatus;
  }

  /**
   * Returns true if this error indicates an authentication failure.
   * The caller should NOT retry on auth errors without refreshing the token.
   */
  isAuthError(): boolean {
    return (
      this.httpStatus === 401 ||
      // Lark-specific auth error codes
      this.code === 99991663 || // app_access_token invalid
      this.code === 99991661 || // tenant_access_token invalid
      this.code === 99991660 // token expired
    );
  }

  /**
   * Returns true if this error indicates the document was not found or the
   * calling app does not have permission to read it.
   */
  isNotFoundOrForbidden(): boolean {
    return (
      this.httpStatus === 403 ||
      this.httpStatus === 404 ||
      this.code === 230013 || // document not found
      this.code === 230014 // insufficient permissions
    );
  }
}

/**
 * Thrown when an HTTP request to the Lark API fails entirely (network error,
 * DNS failure, connection refused, etc.) rather than returning an error response.
 */
export class LarkNetworkError extends Error {
  override readonly cause: unknown;

  constructor(context: string, cause: unknown) {
    const causeMessage = cause instanceof Error ? cause.message : String(cause);
    super(`[${context}] Network error: ${causeMessage}`);
    this.name = 'LarkNetworkError';
    this.cause = cause;
  }
}
