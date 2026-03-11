// =============================================================================
// content-transformer/index.ts — Public API
// =============================================================================
// This is the only import surface used by the rest of the application.
// Internal modules (inline-formatter, table-formatter, block-visitor) are
// encapsulated here.
//
// Public API:
//   transform(doc)                 → TransformedDocument
//   replaceImageUrls(md, urlMap)   → string
// =============================================================================

import type { LarkBlock, TransformedDocument, ImageUrlMap, VideoUrlMap } from '../types.js';
import type { FetchedDocument } from '../lark-fetcher/index.js';
import { visitDocument } from './block-visitor.js';
import { extractPlainText } from './inline-formatter.js';

// ---------------------------------------------------------------------------
// transform()
// ---------------------------------------------------------------------------

/**
 * Convert a fully-fetched Lark document into a `TransformedDocument`.
 *
 * Steps:
 *  1. Walk the block tree with `visitDocument()` → raw Markdown + imageRefs
 *  2. Normalise the Markdown (collapse excessive blank lines, trim)
 *  3. Derive the document title (from meta, with page-block fallback)
 *
 * Images are left as `lark-token://` placeholder URLs; call
 * `replaceImageUrls()` after Phase 4 resolves the real public URLs.
 *
 * @param doc - A FetchedDocument returned by `fetchDocument()`
 */
export function transform(doc: FetchedDocument): TransformedDocument {
  const { markdown: raw, imageRefs, videoRefs } = visitDocument(doc.rootBlock, doc.blockMap);

  // Derive title: prefer the API meta title; fall back to the plain text of
  // the first Heading1 child of the root block.
  const title = resolveTitle(doc.title, doc.rootBlock, doc.blockMap);

  const markdown = normaliseMarkdown(raw);

  return {
    title,
    markdown,
    imageRefs,
    videoRefs,
    rawBlocks: doc.blocks,
  };
}

// ---------------------------------------------------------------------------
// replaceImageUrls()
// ---------------------------------------------------------------------------

/**
 * Replace `lark-token://` placeholders in a Markdown string with
 * real public URLs from the provided map.
 *
 * Any token that does not appear in `urlMap` is left as a placeholder
 * (allows partial replacement without crashing).
 *
 * @param markdown - Markdown string from `transform()`
 * @param urlMap   - Map of token → public URL from the image handler
 */
export function replaceImageUrls(markdown: string, urlMap: ImageUrlMap): string {
  return markdown.replace(
    /!\[([^\]]*)\]\(lark-token:\/\/([^)]+)\)/g,
    (_match, alt: string, token: string) => {
      const url = urlMap[token];
      return url !== undefined ? `![${alt}](${url})` : `![${alt}](lark-token://${token})`;
    },
  );
}

/**
 * Replace `lark-video://` placeholders in a Markdown string with a plain
 * YouTube watch URL link.
 *
 * The `videoUrlMap` values are expected to be YouTube embed URLs of the form
 * `https://www.youtube.com/embed/{videoId}`.
 *
 * Replacement format:
 *   [▶ title](https://www.youtube.com/watch?v={id})
 *
 * This plain-link format is universally safe across all Markdown renderers
 * (Dev.to, Hashnode, Medium). Medium's html-converter separately detects
 * YouTube watch links and wraps them in `<figure><iframe>` embeds.
 *
 * Tokens without an entry in `videoUrlMap` are left as placeholders
 * (e.g. when YouTube is not configured or the upload failed).
 *
 * @param markdown    - Markdown string containing `lark-video://` placeholders
 * @param videoUrlMap - Map of token → YouTube embed URL from the video handler
 */
export function replaceVideoUrls(markdown: string, videoUrlMap: VideoUrlMap): string {
  return markdown.replace(
    /!\[([^\]]*)\]\(lark-video:\/\/([^)]+)\)/g,
    (_match, title: string, token: string) => {
      const embedUrl = videoUrlMap[token];
      if (embedUrl === undefined) {
        // Leave placeholder intact — video was skipped or upload failed
        return `![${title}](lark-video://${token})`;
      }
      // Extract the video ID from the embed URL and emit a plain watch link.
      // The ▶ prefix makes it visually distinct from regular links in plain
      // Markdown output while remaining click-friendly in all renderers.
      const videoId = embedUrl.replace('https://www.youtube.com/embed/', '');
      const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
      return `[▶ ${title}](${watchUrl})`;
    },
  );
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Resolve the document title, falling back through several strategies:
 *   1. The `title` field from the Lark document metadata API (usually reliable)
 *   2. The plain text of the first Heading1 block that is a direct child of the page
 *   3. "Untitled" as a last resort
 */
function resolveTitle(
  metaTitle: string,
  rootBlock: LarkBlock,
  blockMap: Map<string, LarkBlock>,
): string {
  if (metaTitle.trim()) return metaTitle.trim();

  // Search for the first heading1 child
  for (const childId of rootBlock.children ?? []) {
    const child = blockMap.get(childId);
    if (child === undefined) continue;
    if (child.block_type === 3 && child.heading1 !== undefined) {
      const text = extractPlainText(child.heading1.elements).trim();
      if (text) return text;
    }
  }

  return 'Untitled';
}

/**
 * Post-process the raw Markdown string produced by the block visitor:
 *
 *  1. Collapse runs of 3+ consecutive blank lines → 2 blank lines max.
 *     We intentionally do NOT try to track fenced-code-block state here:
 *     the block visitor never emits 3+ consecutive blank lines inside a code
 *     fence, so there is nothing to preserve.  A fence-state machine based
 *     on simple regex toggling is fragile — an unclosed fence (malformed
 *     Markdown from a buggy block) would cause all subsequent content to be
 *     treated as "inside" the fence and blank-line collapsing would be skipped
 *     for the rest of the document, which is a worse outcome than collapsing
 *     a blank line that shouldn't have been collapsed.
 *  2. Strip leading / trailing whitespace from the whole document.
 *  3. Ensure the document ends with exactly one newline.
 */
function normaliseMarkdown(raw: string): string {
  // Normalise Windows line endings, then collapse excess blank lines globally,
  // then trim surrounding whitespace.
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim() + '\n';
}

// Re-export types that callers may need
export type { VisitResult } from './block-visitor.js';
