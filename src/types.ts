// =============================================================================
// content-syndicator — Shared TypeScript Interfaces
// =============================================================================

// ── Lark API types ────────────────────────────────────────────────────────────

/**
 * A single block in a Lark Docs 2.0 document.
 * Lark uses a block-graph model: each document is a tree of typed blocks,
 * where each block carries its own typed content payload.
 *
 * Block type IDs (key values for `block_type`):
 *   1  = Page (root)
 *   2  = Text / Paragraph
 *   3  = Heading1, 4 = Heading2, … 11 = Heading9
 *   12 = Bullet list item
 *   13 = Ordered list item
 *   14 = Code block
 *   15 = Quote
 *   17 = Divider
 *   18 = Image
 *   19 = Table
 *   20 = Table cell
 *   22 = Callout
 *   24 = Grid (multi-column layout)
 *   25 = Grid column
 *   27 = Todo item (older API) / Image (newer API — detected by `image` field presence)
 *   33 = ISV embed (video recording, external video, rich card) OR transparent container
 */
export interface LarkBlock {
  block_id: string;
  block_type: number;
  /** Ordered list of child block IDs */
  children?: string[];
  /** Present when block_type = 2 (paragraph) */
  text?: LarkTextBlock;
  /** Present when block_type = 14 (code) */
  code?: LarkCodeBlock;
  /** Present when block_type = 18 (image) */
  image?: LarkImageBlock;
  /** Present when block_type = 19 (table) */
  table?: LarkTableBlock;
  /** Present when block_type = 3 (heading1) */
  heading1?: LarkTextBlock;
  /** Present when block_type = 4 (heading2) */
  heading2?: LarkTextBlock;
  /** Present when block_type = 5 (heading3) */
  heading3?: LarkTextBlock;
  /** Present when block_type = 6 (heading4) */
  heading4?: LarkTextBlock;
  /** Present when block_type = 7 (heading5) */
  heading5?: LarkTextBlock;
  /** Present when block_type = 8 (heading6) */
  heading6?: LarkTextBlock;
  /** Present when block_type = 9 (heading7) */
  heading7?: LarkTextBlock;
  /** Present when block_type = 10 (heading8) */
  heading8?: LarkTextBlock;
  /** Present when block_type = 11 (heading9) */
  heading9?: LarkTextBlock;
  /** Present when block_type = 12 (bullet list item) */
  bullet?: LarkTextBlock;
  /** Present when block_type = 13 (ordered list item) */
  ordered?: LarkTextBlock;
  /** Present when block_type = 15 (quote) */
  quote?: LarkTextBlock;
  /** Present when block_type = 27 (todo) */
  todo?: LarkTodoBlock;
  /** Present when block_type = 22 (callout) */
  callout?: LarkCalloutBlock;
  /**
   * Present on video/media blocks.
   * Lark does not publish a stable block_type integer for video, so this
   * field is the reliable way to detect a video block across API versions.
   */
  video?: LarkVideoBlock;
  /**
   * Present on file-attachment blocks (block_type = 31).
   * May also carry video content when no dedicated video block_type exists.
   */
  file?: LarkFileBlock;
  /**
   * Present on ISV embed blocks (block_type = 33).
   * Carries third-party embed metadata: videos, Figma frames, rich cards, etc.
   *
   * NOTE: The Lark API uses the field name `view` for this payload.
   * Confirmed from live API response (block keys: block_id, block_type,
   * children, parent_id, view).
   */
  view?: LarkViewBlock;
  /** Index signature for forward-compatibility with unknown block types */
  [key: string]: unknown;
}

export interface LarkTextBlock {
  elements: LarkTextElement[];
  style?: {
    /** 1=left, 2=center, 3=right */
    align?: number;
    folded?: boolean;
  };
}

export interface LarkTextElement {
  text_run?: {
    content: string;
    text_element_style?: LarkTextStyle;
  };
  mention_user?: { user_id: string };
  mention_doc?: { token: string; title: string };
  inline_block?: unknown;
}

export interface LarkTextStyle {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  inline_code?: boolean;
  link?: { url: string };
}

export interface LarkCodeBlock {
  /**
   * Legacy / alternate location for the language enum.
   * In older Lark API versions this field was populated directly on the
   * `code` object. Live Lark Docs 2.0 responses place the value inside
   * `style.language` instead. The parser reads `style.language` first
   * and falls back to this field for backwards compatibility.
   */
  language?: number;
  /**
   * In the current Lark Docs 2.0 API the language enum and wrap flag are
   * both nested under `style`.
   *
   * Confirmed language mappings (from live API):
   *   1  = PlainText (no label)   7  = Bash    14 = JavaScript
   *  30  = TypeScript             67 = YAML
   *
   * The code block content (lines of code) lives in child text blocks
   * (block_type = 2), not in this object.
   */
  style?: {
    /** Numeric language enum — the authoritative location in live responses */
    language?: number;
    /** Whether the code block should soft-wrap long lines */
    wrap?: boolean;
  };
  /** Inline text elements — present in some API responses alongside children */
  elements?: unknown[];
}

export interface LarkImageBlock {
  /** Internal Lark file token — must be downloaded with auth */
  token: string;
  width?: number;
  height?: number;
  caption?: LarkTextBlock;
}

export interface LarkTableBlock {
  /** Ordered list of table-cell block IDs, in row-major order */
  cells: string[];
  property: {
    row_size: number;
    column_size: number;
    column_width: number[];
    merge_info: Array<{
      row_span: number;
      col_span: number;
    }>;
  };
}

export interface LarkTodoBlock {
  elements: LarkTextElement[];
  style?: {
    done?: boolean;
    align?: number;
    folded?: boolean;
  };
}

export interface LarkCalloutBlock {
  /** Emoji icon for the callout box */
  emoji_id?: string;
  /** Background color key, e.g. "red", "blue", "yellow" */
  background_color?: number;
  /** Border color key */
  border_color?: number;
  /** Text color key */
  text_color?: number;
}

/**
 * Video/media block embedded in a Lark document.
 * The file is stored in Lark's CDN and must be downloaded with auth
 * (same /drive/v1/medias/{token}/download endpoint as images).
 *
 * Lark does not expose a stable block_type integer for video across all
 * API versions, so the visitor detects video blocks by field presence
 * (i.e. `block.video !== undefined`) rather than by block_type number.
 */
export interface LarkVideoBlock {
  /** Internal Lark file token — authenticated download required */
  token: string;
  /** Duration in milliseconds (optional, may be absent) */
  duration?: number;
  /** Optional caption supplied by the document author */
  caption?: LarkTextBlock;
}

/**
 * File block — used for generic file attachments and in some Lark API
 * versions for uploaded video/audio files when no dedicated video block
 * type is available.
 */
export interface LarkFileBlock {
  /** Internal Lark file token */
  token: string;
  /** Original filename (e.g. "demo.mp4") — useful for deriving a title */
  name?: string;
  /** MIME type string as reported by Lark (e.g. "video/mp4") */
  mime_type?: string;
  /** File size in bytes */
  file_size?: number;
}

/**
 * View block payload for ISV embed blocks (block_type = 33).
 *
 * The Lark API delivers this under the `view` key (confirmed from live API).
 * Block keys observed: block_id, block_type, children, parent_id, view.
 *
 * The shape of `view` varies by embed type:
 *
 *  External video (YouTube, Vimeo):
 *    { url: "https://...", title?: "..." }
 *    or { view_type: 2, url: "https://...", title?: "..." }
 *
 *  Lark-native video recording:
 *    { file_token: "...", title?: "..." }
 *    or { view_type: 1, file_token: "...", title?: "..." }
 *
 *  Rich card / link preview:
 *    { url: "https://...", title?: "...", description?: "..." }
 *
 *  Older API versions wrapped the payload in an `extra` JSON string:
 *    { component_type_id: number, component_id?: string, extra: '{"url":"..."}' }
 *
 * All fields are optional — we parse defensively and fall back to a plain
 * link when the shape is unrecognised.
 */
export interface LarkViewBlock {
  /** Numeric type discriminator (newer API). Same semantics as component_type_id. */
  view_type?: number;
  /** Numeric type discriminator (older/ISV API). */
  component_type_id?: number;
  /** Opaque component identifier (older/ISV API). */
  component_id?: string;
  /** Direct URL for external video embeds and rich cards. */
  url?: string;
  /** Display title. */
  title?: string;
  /** Optional description for rich cards. */
  description?: string;
  /** Lark file token for native video recordings — requires authenticated download. */
  file_token?: string;
  /** Duration in milliseconds (native video recordings). */
  duration?: number;
  /** Older API: JSON-encoded string with the embed payload. */
  extra?: string;
  /** Index signature for forward-compat with undocumented fields. */
  [key: string]: unknown;
}

/** @deprecated Use LarkViewBlock. Kept for reference only. */
export interface LarkIsvBlock {
  component_id?: string;
  component_type_id?: number;
  extra?: string;
}

// ── Lark API response wrappers ────────────────────────────────────────────────

export interface LarkApiResponse<T> {
  code: number;
  msg: string;
  data: T;
}

export interface LarkBlocksResponse {
  items: LarkBlock[];
  page_token?: string;
  has_more: boolean;
}

export interface LarkDocumentMeta {
  document: {
    document_id: string;
    revision_id: number;
    title: string;
  };
}

// ── Transformed content ───────────────────────────────────────────────────────

/**
 * The normalized intermediate representation produced by the content-transformer.
 * All image references are still Lark file tokens at this stage.
 */
export interface TransformedDocument {
  /** Title extracted from the Page block's first Heading1, or the document meta title */
  title: string;
  /** Full Markdown string with `![alt](lark-token://...)` placeholders for images
   *  and `![title](lark-video://...)` placeholders for videos */
  markdown: string;
  /** All image tokens referenced in the document */
  imageRefs: ImageRef[];
  /** All video tokens referenced in the document */
  videoRefs: VideoRef[];
  /** Raw flat array of all blocks fetched from Lark (for debugging) */
  rawBlocks: LarkBlock[];
}

export interface ImageRef {
  /** Lark internal file token */
  token: string;
  /** Alt text from the image caption, or a generated fallback */
  altText: string;
}

/** Maps a Lark file token to a publicly accessible URL after re-hosting */
export interface ImageUrlMap {
  [token: string]: string;
}

export interface VideoRef {
  /** Lark internal file token for the video file */
  token: string;
  /**
   * Proposed YouTube video title.
   * Derived from the Lark caption if available; falls back to
   * "Video {index}" for the block visitor, then the orchestrator
   * prefixes it with the document title.
   */
  title: string;
  /** 1-based sequence number within the document (for fallback titling) */
  index: number;
}

/**
 * Maps a Lark video file token to a YouTube embed URL
 * (https://www.youtube.com/embed/{videoId}) after upload.
 */
export interface VideoUrlMap {
  [token: string]: string;
}

// ── Platform adapter types ────────────────────────────────────────────────────

/**
 * The normalized payload passed to every platform adapter.
 * Adapters are responsible for transforming this into their platform-specific format.
 */
export interface PostPayload {
  title: string;
  /** Final Markdown content with all image placeholders resolved to public URLs */
  markdown: string;
  tags?: string[];
  /** Canonical URL — important for SEO when cross-posting */
  canonicalUrl?: string;
  coverImageUrl?: string;
  /** If false, publish as a draft. Defaults to true. */
  isPublished?: boolean;
}

export interface PublishResult {
  platform: Platform;
  postId: string;
  url: string;
  /** ISO 8601 timestamp */
  publishedAt: string;
}

export type Platform = 'devto' | 'hashnode' | 'medium';

export interface PlatformAdapter {
  readonly platform: Platform;
  publish(payload: PostPayload): Promise<PublishResult>;
}

// ── Metadata store ────────────────────────────────────────────────────────────

/** One record per Lark document, tracking all platforms it has been published to */
export interface SyndicationRecord {
  docId: string;
  /** ISO 8601 — when the document was last fetched from Lark */
  fetchedAt: string;
  platforms: {
    [P in Platform]?: PublishResult;
  };
}

export interface IMetadataStore {
  /** Upsert a publish result for the given platform */
  save(docId: string, result: PublishResult): Promise<void>;
  /** Retrieve the full record for a document, or null if not found */
  get(docId: string): Promise<SyndicationRecord | null>;
  /** Return all records in the store */
  list(): Promise<SyndicationRecord[]>;
  /** Check whether a document has already been published to a platform */
  exists(docId: string, platform: Platform): Promise<boolean>;
}

// ── Application config ────────────────────────────────────────────────────────

export interface LarkConfig {
  appId: string;
  appSecret: string;
  /** API base URL — differs between Lark (global) and Feishu (China) */
  baseUrl: string;
}

export interface MediumConfig {
  integrationToken: string;
  /** Lazily fetched from GET /v1/me on first publish */
  authorId?: string;
}

export interface HashnodeConfig {
  accessToken: string;
  publicationId: string;
}

export interface DevtoConfig {
  apiKey: string;
}

export interface YoutubeConfig {
  clientId: string;
  clientSecret: string;
  /** Long-lived refresh token obtained via one-time OAuth2 consent flow */
  refreshToken: string;
}

export interface GitHubAssetsConfig {
  /** GitHub PAT with `Contents: write` permission */
  token: string;
  /** "owner/repo" string, e.g. "acme/blog-assets" */
  repo: string;
  /** Branch to commit files to. Default: "main" */
  branch: string;
  /** Directory path inside the repo. Default: "assets/images" */
  assetsPath: string;
}

export interface AppConfig {
  lark: LarkConfig;
  medium?: MediumConfig;
  hashnode?: HashnodeConfig;
  devto?: DevtoConfig;
  /** When set, videos found in Lark documents are uploaded to YouTube as private */
  youtube?: YoutubeConfig;
  /**
   * When set, images are uploaded to this GitHub repository and served via
   * raw.githubusercontent.com.  Takes priority over Imgur when both are set.
   */
  githubAssets?: GitHubAssetsConfig;
  /** Absolute or CWD-relative path to the metadata JSON file */
  metadataFilePath: string;
}

// ── CLI option types ──────────────────────────────────────────────────────────

export interface FetchCommandOptions {
  docId: string;
  output: string;
}

export interface PublishCommandOptions {
  docId: string;
  platform: Platform;
  tags?: string;
  canonicalUrl?: string;
  coverImage?: string;
  draft: boolean;
  force: boolean;
}

export interface PublishAllCommandOptions {
  docId: string;
  tags?: string;
  canonicalUrl?: string;
  coverImage?: string;
  draft: boolean;
  force: boolean;
}

export interface StatusCommandOptions {
  docId: string;
}
