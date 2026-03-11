// =============================================================================
// platform-adapters/medium/html-converter.ts — Markdown → HTML for Medium
// =============================================================================
// Medium's create-post API accepts either "markdown" or "html" as the
// `contentFormat`. We use "html" because:
//   1. Medium's Markdown parser is undocumented and inconsistently handles
//      GFM extensions (tables, strikethrough, fenced code blocks).
//   2. "html" gives us precise control over the output structure.
//   3. `marked` v12 converts GFM Markdown to spec-compliant HTML reliably.
//
// We configure `marked` with GFM and line-break options to match the
// content expectations of the generated Markdown (tables, fenced code, etc.).
//
// Limitations / known Medium rendering quirks:
//   - Medium strips most CSS; inline styles in generated HTML are ignored.
//   - Medium re-renders uploaded HTML through its own Quill-based editor
//     pipeline, which can drop certain elements (e.g. <table>, <dl>).
//   - Images must already be publicly accessible URLs (no upload API on Medium).
//   - Code blocks inside <pre><code> are rendered with syntax highlighting
//     if Medium's parser recognises the language class, but this is not
//     guaranteed.
//
// None of these limitations require workarounds at the conversion level —
// they are downstream behaviour in Medium's renderer and are documented in
// README as expected limitations.
// =============================================================================

import { marked, Renderer } from 'marked';

/**
 * Convert a GFM Markdown string to the HTML expected by the Medium API.
 *
 * Uses `marked` v12 with:
 *   - `gfm: true`  — enables GitHub-Flavored Markdown (tables, strikethrough,
 *                     task lists, fenced code blocks)
 *   - `breaks: false` — hard line-breaks only on `\n\n` (paragraph), not `\n`
 *                        (matches how the block-visitor produces Markdown)
 *
 * The returned string is a fragment (no `<html>`, `<head>`, or `<body>` tags)
 * as required by the Medium API.
 *
 * @param markdown - GFM Markdown content (the `markdown` field of PostPayload)
 * @returns HTML string ready to pass as `content` with `contentFormat: "html"`
 */
export function markdownToHtml(markdown: string): string {
  const renderer = buildRenderer();

  // Use marked.parse with async: false to guarantee a synchronous string
  // return type at the TypeScript level.  The base marked() function returns
  // `string | Promise<string>`, which requires a runtime type-guard and breaks
  // silently if async extensions are added later.  marked.parse with
  // async: false is explicitly typed as returning `string`.
  // marked.parse with async:false is typed as returning string, not
  // string|Promise<string>, making the synchronous contract explicit.
  const html: string = marked.parse(markdown, {
    renderer,
    gfm: true,
    breaks: false,
    async: false,
  }) as string;

  // Post-process: replace YouTube thumbnail anchor+image patterns with iframes
  return convertYouTubeThumbnailsToIframes(html);
}

// ---------------------------------------------------------------------------
// YouTube watch link → iframe conversion
// ---------------------------------------------------------------------------

/**
 * After marked converts `[▶ title](https://www.youtube.com/watch?v=ID)` to HTML,
 * it produces:
 *   <a href="https://www.youtube.com/watch?v=ID">▶ title</a>
 *
 * Medium renders iframes natively, so we replace YouTube watch-URL anchors
 * that originate from the `replaceVideoUrls()` output with a proper YouTube
 * embed iframe wrapped in a <figure> element.
 *
 * The pattern is intentionally narrow: only anchors whose text content starts
 * with "▶ " are transformed, so regular inline YouTube links in prose are
 * left untouched.
 */
function convertYouTubeThumbnailsToIframes(html: string): string {
  // Match: <a href="https://www.youtube.com/watch?v=VIDEO_ID">▶ TITLE</a>
  // The ▶ prefix is the sentinel emitted exclusively by replaceVideoUrls().
  const youtubePattern =
    /<a href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]+)">\u25b6 ([^<]*)<\/a>/gi;

  return html.replace(youtubePattern, (_match, videoId: string, title: string) => {
    const embedUrl = `https://www.youtube.com/embed/${videoId}`;
    const escapedTitle = escapeAttr(title.trim());
    return (
      `<figure>` +
      `<iframe width="560" height="315" src="${embedUrl}" ` +
      `title="${escapedTitle}" frameborder="0" ` +
      `allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" ` +
      `allowfullscreen></iframe>` +
      (title.trim() ? `<figcaption>${escapeHtml(title.trim())}</figcaption>` : '') +
      `</figure>\n`
    );
  });
}

// ---------------------------------------------------------------------------
// Custom renderer tweaks
// ---------------------------------------------------------------------------

/**
 * Build a `marked` Renderer with Medium-specific adjustments:
 *
 * 1. Code blocks → `<pre><code class="language-{lang}">` so Medium's
 *    syntax highlighter can optionally pick up the language class.
 *
 * 2. Images → pass through as-is (Medium does not host images; the URL
 *    must already be a public https:// link after Imgur re-hosting).
 *    We strip any `lark-token://` placeholders that slipped through
 *    (shouldn't happen in normal flow but defensive).
 *
 * 3. Everything else uses marked's default renderer — no further overrides
 *    are needed since Medium handles standard HTML elements correctly.
 */
function buildRenderer(): Renderer {
  const renderer = new Renderer();

  // Code blocks: add language class for optional Medium highlighting
  // marked v12 positional signature: code(code: string, infostring: string|undefined, escaped: boolean)
  renderer.code = function (code: string, infostring: string | undefined, _escaped: boolean): string {
    const lang = (infostring ?? '').match(/^\S*/)?.[0] ?? '';
    const langAttr = lang ? ` class="language-${escapeAttr(lang)}"` : '';
    const escaped = escapeHtml(code.replace(/\n$/, ''));
    return `<pre><code${langAttr}>${escaped}\n</code></pre>\n`;
  };

  // Images: drop lark-token:// placeholders gracefully
  // marked v12 positional signature: image(href: string, title: string|null, text: string)
  renderer.image = function (href: string, title: string | null, text: string): string {
    if (href.startsWith('lark-token://')) {
      // Placeholder was not replaced — emit an HTML comment so the author
      // knows an image is missing (visible in the raw source, not on page)
      return `<!-- image placeholder: ${escapeHtml(text)} (token: ${escapeHtml(href)}) -->`;
    }
    const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
    return `<img src="${escapeAttr(href)}" alt="${escapeAttr(text)}"${titleAttr}>\n`;
  };

  return renderer;
}

// ---------------------------------------------------------------------------
// HTML escaping utilities
// ---------------------------------------------------------------------------

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(str: string): string {
  return str.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

function escapeAttr(str: string): string {
  return str.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}
