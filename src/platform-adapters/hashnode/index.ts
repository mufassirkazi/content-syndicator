// =============================================================================
// platform-adapters/hashnode/index.ts — Hashnode GraphQL adapter
// =============================================================================
// Hashnode exposes a single GraphQL endpoint for all write operations:
//   https://gql.hashnode.com
//
// Authentication:
//   Every request must include the personal access token in the
//   `Authorization` header (no "Bearer" prefix — Hashnode's convention).
//   Generate at: https://hashnode.com/settings/developer
//
// Mutation used: `publishPost`
//   Input type: PublishPostInput
//   Required fields: title, contentMarkdown, publicationId
//   Optional fields: tags, originalArticleURL, coverImageOptions, publishedAt
//
// Draft posts:
//   Hashnode does not support saving as draft via the public API's
//   `publishPost` mutation. When `isPublished` is false we set `publishedAt`
//   to a far-future date (2099) to achieve a "scheduled" post, which is
//   functionally equivalent to a draft in Hashnode's editor.
//   (This is the recommended approach per Hashnode community discussions.)
//
// Tag handling:
//   Tags passed in as free-form strings are sent as `{ name, slug }` objects.
//   Hashnode will match them against known tags by slug; unrecognised tags
//   are created automatically as personal tags on the publication.
//   We do NOT attempt to look up tag IDs — that would require a separate
//   query and adds fragility without meaningful benefit for a CLI tool.
//
// Rate limits: ~500 requests/hour
//
// Hashnode GraphQL schema reference:
//   https://gql.hashnode.com  (introspectable with any GraphQL client)
// =============================================================================

import type { PlatformAdapter, PostPayload, PublishResult } from '../../types.js';

const HASHNODE_GQL_URL = 'https://gql.hashnode.com';

// ---------------------------------------------------------------------------
// GraphQL mutation
// ---------------------------------------------------------------------------

const PUBLISH_POST_MUTATION = `
  mutation PublishPost($input: PublishPostInput!) {
    publishPost(input: $input) {
      post {
        id
        url
        publishedAt
      }
    }
  }
`.trim();

// ---------------------------------------------------------------------------
// Response shapes
// ---------------------------------------------------------------------------

interface HashnodePost {
  id: string;
  url: string;
  publishedAt: string;
}

interface PublishPostResponse {
  data?: {
    publishPost?: {
      post: HashnodePost;
    };
  };
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}

// ---------------------------------------------------------------------------
// Input type mirrors the Hashnode GraphQL schema
// ---------------------------------------------------------------------------

interface PublishPostInput {
  title: string;
  contentMarkdown: string;
  publicationId: string;
  tags?: Array<{ name: string; slug: string }>;
  originalArticleURL?: string;
  coverImageOptions?: { coverImageURL: string };
  /**
   * ISO 8601. If set to a future date Hashnode treats the post as scheduled.
   * We exploit this to implement "draft" behaviour.
   */
  publishedAt?: string;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class HashnodeAdapter implements PlatformAdapter {
  readonly platform = 'hashnode' as const;

  constructor(
    private readonly accessToken: string,
    private readonly publicationId: string,
  ) {}

  async publish(payload: PostPayload): Promise<PublishResult> {
    const input = buildPublishPostInput(payload, this.publicationId);

    let response: Response;
    try {
      response = await fetch(HASHNODE_GQL_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: this.accessToken,
        },
        body: JSON.stringify({
          query: PUBLISH_POST_MUTATION,
          variables: { input },
        }),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Hashnode publish failed (network error): ${message}`);
    }

    let body: PublishPostResponse;
    try {
      body = (await response.json()) as PublishPostResponse;
    } catch {
      throw new HashnodePublishError(
        `Hashnode returned an unparseable response (HTTP ${response.status})`,
        response.status,
      );
    }

    // GraphQL always returns 200 OK; errors come in the `errors` array
    if (body.errors !== undefined && body.errors.length > 0) {
      const messages = body.errors.map((e) => e.message).join('; ');
      throw new HashnodePublishError(messages, response.status);
    }

    const post = body.data?.publishPost?.post;
    if (post === undefined) {
      throw new HashnodePublishError(
        `Unexpected Hashnode response: publishPost.post is missing`,
        response.status,
      );
    }

    return {
      platform: 'hashnode',
      postId: post.id,
      url: post.url,
      publishedAt: post.publishedAt,
    };
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Convert YouTube watch-URL links produced by `replaceVideoUrls()` into
 * Hashnode's native embed syntax.
 *
 * Input (from replaceVideoUrls):
 *   [▶ My Video Title](https://www.youtube.com/watch?v=VIDEO_ID)
 *
 * Output (Hashnode embed syntax — renders as a full video player):
 *   %[https://www.youtube.com/watch?v=VIDEO_ID]
 *
 * Hashnode uses the `%[url]` syntax for embedded content in Markdown.
 * A bare URL on its own line only renders as a link-preview card (the
 * rounded box with a globe icon), NOT as a playable video embed.
 * The `%[url]` syntax is the correct way to embed YouTube, CodeSandbox,
 * GitHub Gists, and other supported providers in Hashnode posts.
 *
 * Hashnode embed docs:
 *   https://support.hashnode.com/en/articles/6420960-embeds-in-articles
 *
 * The ▶ sentinel ensures we only transform video links emitted by this tool,
 * not regular inline YouTube references in the author's prose.
 */
function convertYouTubeLinksForHashnode(markdown: string): string {
  return markdown.replace(
    /\[▶[^\]]*\]\((https:\/\/www\.youtube\.com\/watch\?v=[\w-]+)\)/g,
    (_match, watchUrl: string) => `%[${watchUrl}]`,
  );
}

/**
 * Build the `PublishPostInput` object from a normalised `PostPayload`.
 *
 * Tag slugification:
 *   Hashnode expects tags as `{ name, slug }`. We derive the slug by
 *   lowercasing the tag and replacing non-alphanumeric characters with
 *   hyphens — this matches Hashnode's own slug derivation for new tags.
 */
function buildPublishPostInput(payload: PostPayload, publicationId: string): PublishPostInput {
  const input: PublishPostInput = {
    title: payload.title,
    // Convert YouTube watch links to Hashnode's bare-URL embed format before
    // sending — Hashnode auto-embeds YouTube watch URLs when they appear as
    // a standalone paragraph (no surrounding text on the same line).
    contentMarkdown: convertYouTubeLinksForHashnode(payload.markdown),
    publicationId,
  };

  // Tags
  if (payload.tags !== undefined && payload.tags.length > 0) {
    input.tags = payload.tags.map((tag) => ({
      name: tag,
      slug: slugifyTag(tag),
    }));
  }

  // Canonical / original article URL
  if (payload.canonicalUrl !== undefined) {
    input.originalArticleURL = payload.canonicalUrl;
  }

  // Cover image
  if (payload.coverImageUrl !== undefined) {
    input.coverImageOptions = { coverImageURL: payload.coverImageUrl };
  }

  // Draft simulation: schedule the post far into the future.
  //
  // ⚠️  Limitation: the Hashnode `publishPost` mutation does not support true
  // drafts. Setting `publishedAt` to a far-future date creates a *scheduled*
  // post in the author's queue, which is the closest available equivalent.
  // The post will appear under "Scheduled" in the Hashnode dashboard and will
  // auto-publish on 2099-01-01 unless manually removed or rescheduled.
  //
  // If Hashnode adds a dedicated draft mutation, replace this workaround with
  // the appropriate mutation (e.g. `createDraft`).
  if (payload.isPublished === false) {
    process.stderr.write(
      `[content-syndicator] Hashnode draft notice: The Hashnode API does not support ` +
        `true drafts via publishPost. The post will be created as a scheduled post ` +
        `dated 2099-01-01 and will appear in your Hashnode "Scheduled" queue.\n` +
        `  To publish immediately, re-run without --draft.\n`,
    );
    input.publishedAt = '2099-01-01T00:00:00.000Z';
  }

  return input;
}

/**
 * Convert a free-form tag string to a Hashnode-compatible slug.
 * Rules: lowercase, alphanumeric + hyphens only, no leading/trailing hyphens.
 */
function slugifyTag(tag: string): string {
  return tag
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50); // Hashnode slug max length is ~50 chars
}

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

export class HashnodePublishError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(`Hashnode API error (HTTP ${status}): ${message}`);
    this.name = 'HashnodePublishError';
    this.status = status;
  }
}
