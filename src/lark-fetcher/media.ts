// =============================================================================
// lark-fetcher/media.ts — Authenticated media/image downloader
// =============================================================================
// Lark stores embedded document images behind an authenticated endpoint.
// Image tokens (from LarkImageBlock.token) are internal references — they
// are NOT publicly accessible URLs.
//
// Download endpoint:
//   GET /drive/v1/medias/{file_token}/download
//   Headers: Authorization: Bearer <tenant_access_token>
//
// The response body is the raw binary content of the file. The Content-Type
// header tells us the MIME type (image/png, image/jpeg, etc.).
//
// Lark docs:
//   https://open.larksuite.com/document/server-docs/docs/drive-v1/media/download
// =============================================================================

import { LarkApiError, LarkNetworkError } from './errors.js';

export interface DownloadedMedia {
  /** Raw binary content of the image */
  buffer: Buffer;
  /** MIME type from the Content-Type response header, e.g. "image/png" */
  mimeType: string;
  /** Original Lark file token */
  token: string;
}

/**
 * Download a media file from Lark's internal CDN using an authenticated request.
 *
 * The Lark Docs API embeds images and videos as file tokens that must be
 * downloaded via the Drive media endpoint. Two `extra` values are tried:
 *   1. `{"drive_type":"docx"}` — correct value for doc-embedded media
 *   2. No extra param           — fallback for older API versions
 *
 * @param fileToken - The Lark file token (from `LarkImageBlock.token`)
 * @param token     - A valid tenant_access_token
 * @param baseUrl   - Lark API base URL
 * @returns The raw binary buffer and detected MIME type
 * @throws {LarkApiError}     when the API returns a non-2xx status
 * @throws {LarkNetworkError} when the HTTP request fails
 */
// Maximum number of download attempts per file token.
// The Lark CDN occasionally drops connections mid-transfer ("terminated" /
// ECONNRESET errors). Retrying with a short delay resolves these transiently.
const DOWNLOAD_MAX_ATTEMPTS = 3;
const DOWNLOAD_RETRY_BASE_MS = 800; // 800 ms, 1600 ms

/** Returns true for errors that are worth retrying (transient network issues). */
function isRetryableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  // "terminated", "econnreset", "socket hang up", "network error", "fetch failed"
  return (
    msg.includes('terminated') ||
    msg.includes('econnreset') ||
    msg.includes('socket hang up') ||
    msg.includes('network error') ||
    msg.includes('fetch failed') ||
    msg.includes('epipe')
  );
}

export async function downloadMedia(
  fileToken: string,
  token: string,
  baseUrl: string,
): Promise<DownloadedMedia> {
  // `extra={"drive_type":"docx"}` is required for images/videos embedded in
  // Lark Docs 2.0 documents. Without it, the API returns 403 or an empty body.
  const params = new URLSearchParams({
    extra: JSON.stringify({ drive_type: 'docx' }),
  });
  const url = `${baseUrl}/drive/v1/medias/${encodeURIComponent(fileToken)}/download?${params.toString()}`;

  let lastErr: unknown;

  for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          // Some Lark CDN endpoints require a User-Agent to honour the redirect
          'User-Agent': 'content-syndicator/1.0',
        },
        // Node 18+ fetch follows redirects by default, but be explicit
        redirect: 'follow',
      });
    } catch (err) {
      lastErr = err;
      if (attempt < DOWNLOAD_MAX_ATTEMPTS && isRetryableError(err)) {
        const delay = DOWNLOAD_RETRY_BASE_MS * attempt;
        process.stderr.write(
          `[content-syndicator] downloadMedia(${fileToken}) attempt ${attempt} failed ` +
            `(${err instanceof Error ? err.message : String(err)}) — retrying in ${delay}ms\n`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      throw new LarkNetworkError('downloadMedia', err);
    }

    // ── Response received — validate and parse ──────────────────────────

    if (!response.ok) {
      // For binary endpoints, Lark returns a JSON error body on failure
      let errorBody: { code?: number; msg?: string } = {};
      try {
        errorBody = (await response.json()) as { code?: number; msg?: string };
      } catch {
        // ignore parse failure — use HTTP status only
      }
      throw new LarkApiError({
        code: errorBody.code ?? response.status,
        larkMessage: errorBody.msg ?? response.statusText,
        httpStatus: response.status,
        context: `downloadMedia(${fileToken})`,
      });
    }

    // Detect whether Lark returned a JSON error body instead of binary content.
    // This can happen when the extra param is wrong — the API returns 200 OK but
    // with a JSON body like {"code":1,"msg":"..."} instead of image bytes.
    const contentType = response.headers.get('Content-Type') ?? 'application/octet-stream';
    const isJsonResponse = contentType.includes('application/json');

    if (isJsonResponse) {
      let errorBody: { code?: number; msg?: string } = {};
      try {
        errorBody = (await response.json()) as { code?: number; msg?: string };
      } catch {
        // fall through
      }
      throw new LarkApiError({
        code: errorBody.code ?? -1,
        larkMessage:
          errorBody.msg ??
          'Media endpoint returned JSON instead of binary — check file token and permissions',
        httpStatus: response.status,
        context: `downloadMedia(${fileToken})`,
      });
    }

    // Strip parameters like "; charset=utf-8"
    const mimeType = contentType.split(';')[0]?.trim() ?? 'application/octet-stream';

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    return { buffer, mimeType, token: fileToken };
  }

  // All attempts exhausted
  throw new LarkNetworkError('downloadMedia', lastErr);
}

/**
 * Detect the MIME type of an image from its magic bytes (file signature).
 * Falls back to the provided `hint` if the bytes don't match a known signature.
 *
 * Supported formats: JPEG, PNG, GIF, WebP, AVIF, SVG
 */
export function detectMimeType(buffer: Buffer, hint = 'image/jpeg'): string {
  if (buffer.length < 4) return hint;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png';
  }
  // GIF: 47 49 46 38
  if (
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38
  ) {
    return 'image/gif';
  }
  // WebP: 52 49 46 46 ?? ?? ?? ?? 57 45 42 50
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }
  // SVG: starts with "<svg" or "<?xml"
  const prefix = buffer.slice(0, 32).toString('utf-8').trimStart();
  if (prefix.startsWith('<svg') || prefix.startsWith('<?xml')) {
    return 'image/svg+xml';
  }

  return hint;
}
