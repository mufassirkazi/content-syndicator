// =============================================================================
// platform-adapters/devto/index.ts — Dev.to (Forem) REST adapter
// =============================================================================
// Dev.to API reference: https://developers.forem.com/api/v1
//
// Authentication: API key in the `api-key` request header.
//   Generate at: https://dev.to/settings/extensions
//
// Create article endpoint:
//   POST https://dev.to/api/articles
//   Headers:
//     api-key: <DEVTO_API_KEY>
//     Content-Type: application/json
//
// Request body:
//   {
//     "article": {
//       "title": "...",
//       "body_markdown": "---\ntitle: ...\ntags: ...\n---\n\n# Content",
//       "published": true
//     }
//   }
//
// Dev.to embeds all article metadata (tags, canonical_url, cover_image,
// series) as YAML front matter inside the `body_markdown` field. This adapter
// prepends the front matter block before the document body.
//
// Rate limits: 30 requests/minute, 1000 requests/day
// =============================================================================

import type {
  PlatformAdapter,
  PostPayload,
  PublishResult,
} from '../../types.js';

const DEVTO_API_BASE = 'https://dev.to/api';

// Maximum tags allowed by Dev.to (excess tags are silently dropped)
const MAX_TAGS = 4;

// Valid tag format for Dev.to: lowercase alphanumeric + hyphens, max 30 chars
function sanitiseTag(tag: string): string {
  return tag
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 30);
}

interface DevtoArticleResponse {
  id: number;
  url: string;
  slug: string;
  title: string;
  published: boolean;
  published_at: string | null;
  created_at: string;
}

interface DevtoErrorResponse {
  error: string;
  status: number;
}

export class DevtoAdapter implements PlatformAdapter {
  readonly platform = 'devto' as const;

  constructor(private readonly apiKey: string) {}

  async publish(payload: PostPayload): Promise<PublishResult> {
    const bodyMarkdown = buildBodyMarkdown(payload);

    const requestBody = {
      article: {
        title: payload.title,
        body_markdown: bodyMarkdown,
        published: payload.isPublished !== false, // default true
      },
    };

    let response: Response;
    try {
      response = await fetch(`${DEVTO_API_BASE}/articles`, {
        method: 'POST',
        headers: {
          'api-key': this.apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/vnd.forem.api-v1+json',
        },
        body: JSON.stringify(requestBody),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Dev.to publish failed (network error): ${message}`);
    }

    if (!response.ok) {
      let errorMessage = `HTTP ${response.status}`;
      try {
        const errorBody = (await response.json()) as DevtoErrorResponse;
        errorMessage = errorBody.error ?? errorMessage;
      } catch {
        // ignore parse error
      }
      throw new DevtoPublishError(errorMessage, response.status);
    }

    const article = (await response.json()) as DevtoArticleResponse;

    return {
      platform: 'devto',
      postId: String(article.id),
      url: article.url,
      publishedAt: article.published_at ?? article.created_at,
    };
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Build the `body_markdown` field for the Dev.to API.
 *
 * Dev.to requires article metadata (tags, canonical_url, cover_image) to be
 * embedded as YAML front matter at the top of the `body_markdown` field.
 * The article title is sent separately in the request body (not in front matter)
 * but including it in front matter as well makes local .md files usable directly.
 *
 * Front matter format:
 * ```
 * ---
 * title: My Post Title
 * tags: typescript, nodejs
 * canonical_url: https://myblog.com/post
 * cover_image: https://example.com/cover.png
 * ---
 *
 * # Article body starts here
 * ```
 */
function buildBodyMarkdown(payload: PostPayload): string {
  const frontMatterLines: string[] = ['---'];

  // Title in front matter (some Dev.to readers use this)
  frontMatterLines.push(`title: ${yamlEscape(payload.title)}`);

  // Tags: comma-separated, max 4, sanitised
  if (payload.tags && payload.tags.length > 0) {
    const sanitised = payload.tags
      .map(sanitiseTag)
      .filter((t) => t.length > 0)
      .slice(0, MAX_TAGS)
      .join(', ');
    if (sanitised) {
      frontMatterLines.push(`tags: ${sanitised}`);
    }
  }

  // Canonical URL for cross-posting SEO
  if (payload.canonicalUrl) {
    frontMatterLines.push(`canonical_url: ${payload.canonicalUrl}`);
  }

  // Cover image
  if (payload.coverImageUrl) {
    frontMatterLines.push(`cover_image: ${payload.coverImageUrl}`);
  }

  frontMatterLines.push('---');

  // Join front matter with the document body, converting YouTube watch links
  // to Dev.to's native liquid embed tag so they render as actual video players.
  const body = convertYouTubeLinksForDevto(payload.markdown);
  return frontMatterLines.join('\n') + '\n\n' + body;
}

/**
 * Convert YouTube watch-URL links produced by `replaceVideoUrls()` into
 * Dev.to's native Liquid tag embed syntax.
 *
 * Input (from replaceVideoUrls):
 *   [▶ My Video Title](https://www.youtube.com/watch?v=VIDEO_ID)
 *
 * Output (Dev.to Liquid tag — renders as an embedded video player):
 *   {% youtube VIDEO_ID %}
 *
 * The ▶ prefix is the sentinel written exclusively by replaceVideoUrls(), so
 * this replacement is safe and won't accidentally transform regular prose links.
 *
 * Dev.to liquid tag docs:
 *   https://developers.forem.com/api/v1#tag/articles
 *   Embed syntax: {% youtube <videoId> %}
 */
function convertYouTubeLinksForDevto(markdown: string): string {
  // Match: [▶ Any Title](https://www.youtube.com/watch?v=VIDEO_ID)
  return markdown.replace(
    /\[▶[^\]]*\]\(https:\/\/www\.youtube\.com\/watch\?v=([\w-]+)\)/g,
    (_match, videoId: string) => `{% youtube ${videoId} %}`,
  );
}

/**
 * Escape a string for use as a YAML scalar value.
 * Wraps in double quotes and escapes internal double quotes if the value
 * contains special YAML characters.
 */
function yamlEscape(value: string): string {
  // A value needs quoting when it contains YAML special characters or
  // leading/trailing whitespace.  Newlines and carriage returns also require
  // quoting — an unquoted or unescaped newline breaks the YAML scalar.
  const needsQuoting =
    /[:#\[\]{},&*?|<>=!%@`'"\\]/.test(value) ||
    value.trim() !== value ||
    value.includes('\n') ||
    value.includes('\r');
  if (!needsQuoting) return value;
  // Inside a YAML double-quoted scalar: escape \, ", \n, and \r.
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')}"`;
}

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

export class DevtoPublishError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(`Dev.to API error (HTTP ${status}): ${message}`);
    this.name = 'DevtoPublishError';
    this.status = status;
  }
}
