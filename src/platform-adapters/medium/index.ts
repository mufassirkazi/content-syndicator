// =============================================================================
// platform-adapters/medium/index.ts — Medium REST adapter
// =============================================================================
// Medium API reference:
//   https://github.com/Medium/medium-api-docs
//
// Authentication:
//   Integration Token in the `Authorization: Bearer <token>` header.
//   Generate at: https://medium.com/me/settings → "Integration tokens"
//   ⚠️  Medium has frozen new token issuance for accounts created after ~2023.
//       If you cannot generate a token this adapter cannot be used.
//
// Two-step publish flow:
//   1. GET  https://api.medium.com/v1/me
//      Returns the authenticated user's `id` (authorId).
//      Result is cached in-memory per token to avoid repeated round-trips.
//
//   2. POST https://api.medium.com/v1/users/{authorId}/posts
//      Body: { title, contentFormat: "html", content, canonicalUrl?,
//              publishStatus, tags? }
//      Returns: { data: { id, url, publishedAt } }
//
// Content format:
//   We send HTML (converted from Markdown via `marked`) rather than Medium's
//   own Markdown dialect, which is undocumented and unreliable for GFM tables
//   and fenced code blocks.
//
// Draft support:
//   Medium supports `publishStatus: "draft"` natively — no workarounds needed.
//
// Rate limits: approximately 10 requests/minute per token.
//
// Known limitations (documented in README):
//   - Medium does not expose a cover-image field on the create-post API.
//     `coverImageUrl` from PostPayload is intentionally ignored.
//   - Tags must be plain strings; Medium silently truncates to 5 tags.
//   - Medium re-processes the uploaded HTML through its own editor pipeline,
//     which may alter complex elements (tables, iframes).
//   - The returned `url` is only available when `publishStatus` is "public".
//     For drafts the URL field is an empty string; we fall back to the post ID.
// =============================================================================

import { createHash } from 'node:crypto';
import type { PlatformAdapter, PostPayload, PublishResult } from '../../types.js';
import { markdownToHtml } from './html-converter.js';

const MEDIUM_API_BASE = 'https://api.medium.com/v1';

// Maximum tags allowed by Medium (excess tags are silently dropped)
const MAX_TAGS = 5;

// ---------------------------------------------------------------------------
// Response shapes
// ---------------------------------------------------------------------------

interface MediumUser {
  id: string;
  username: string;
  name: string;
  url: string;
  imageUrl: string;
}

interface MediumUserResponse {
  data: MediumUser;
}

interface MediumPost {
  id: string;
  title: string;
  authorId: string;
  url: string;
  canonicalUrl: string;
  publishStatus: string;
  publishedAt: number; // Unix milliseconds
  license: string;
  licenseUrl: string;
  tags: string[];
}

interface MediumPostResponse {
  data: MediumPost;
}

interface MediumErrorResponse {
  errors: Array<{ message: string; code: number }>;
}

// ---------------------------------------------------------------------------
// In-process cache: SHA-256(token) → authorId
// Using a hash as the key prevents the long-lived secret from appearing in
// heap dumps or serialised Map snapshots.
// ---------------------------------------------------------------------------

const authorIdCache = new Map<string, string>();

/** Return a stable, non-reversible cache key for a token. */
function tokenCacheKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class MediumAdapter implements PlatformAdapter {
  readonly platform = 'medium' as const;

  constructor(private readonly integrationToken: string) {}

  async publish(payload: PostPayload): Promise<PublishResult> {
    // ── Step 1: Resolve authorId (cached after first call) ─────────────────
    const authorId = await this.getAuthorId();

    // ── Step 2: Convert Markdown → HTML ────────────────────────────────────
    const html = markdownToHtml(payload.markdown);

    // ── Step 3: Build request body ──────────────────────────────────────────
    const publishStatus = payload.isPublished === false ? 'draft' : 'public';

    const requestBody: Record<string, unknown> = {
      title: payload.title,
      contentFormat: 'html',
      content: html,
      publishStatus,
    };

    if (payload.canonicalUrl !== undefined) {
      requestBody['canonicalUrl'] = payload.canonicalUrl;
    }

    if (payload.tags !== undefined && payload.tags.length > 0) {
      requestBody['tags'] = payload.tags.slice(0, MAX_TAGS);
    }

    // ── Step 4: POST to Medium API ──────────────────────────────────────────
    let response: Response;
    try {
      response = await fetch(`${MEDIUM_API_BASE}/users/${encodeURIComponent(authorId)}/posts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.integrationToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Accept-Charset': 'utf-8',
        },
        body: JSON.stringify(requestBody),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Medium publish failed (network error): ${message}`);
    }

    if (!response.ok) {
      let errorMessage = `HTTP ${response.status}`;
      try {
        const errorBody = (await response.json()) as MediumErrorResponse;
        if (errorBody.errors?.length > 0) {
          errorMessage = errorBody.errors.map((e) => e.message).join('; ');
        }
      } catch {
        // ignore parse error — use HTTP status only
      }
      throw new MediumPublishError(errorMessage, response.status);
    }

    const postResponse = (await response.json()) as MediumPostResponse;
    const post = postResponse.data;

    // Medium returns publishedAt as Unix milliseconds; convert to ISO 8601
    const publishedAt =
      post.publishedAt > 0
        ? new Date(post.publishedAt).toISOString()
        : new Date().toISOString();

    // For drafts, Medium returns an empty url string; fall back to a
    // constructed draft URL using the post ID so the metadata store
    // has something useful to display.
    const url =
      post.url !== ''
        ? post.url
        : `https://medium.com/p/${post.id}`;

    return {
      platform: 'medium',
      postId: post.id,
      url,
      publishedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Fetch the authenticated user's Medium author ID.
   * The result is cached in memory (per token) so subsequent publish calls
   * within the same process do not make a redundant API call.
   */
  private async getAuthorId(): Promise<string> {
    const cacheKey = tokenCacheKey(this.integrationToken);
    const cached = authorIdCache.get(cacheKey);
    if (cached !== undefined) return cached;

    let response: Response;
    try {
      response = await fetch(`${MEDIUM_API_BASE}/me`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.integrationToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Accept-Charset': 'utf-8',
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Medium authentication failed (network error): ${message}`);
    }

    if (!response.ok) {
      if (response.status === 401) {
        throw new MediumPublishError(
          `Invalid or expired integration token.\n` +
            `  Generate a new token at https://medium.com/me/settings under ` +
            `"Integration tokens".\n` +
            `  Note: Medium has frozen token issuance for accounts created after ~2023.`,
          401,
        );
      }
      throw new MediumPublishError(
        `Failed to fetch Medium user info (HTTP ${response.status})`,
        response.status,
      );
    }

    const userResponse = (await response.json()) as MediumUserResponse;
    const authorId = userResponse.data.id;

    authorIdCache.set(cacheKey, authorId);
    return authorId;
  }
}

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

export class MediumPublishError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(`Medium API error (HTTP ${status}): ${message}`);
    this.name = 'MediumPublishError';
    this.status = status;
  }
}
