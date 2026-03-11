// =============================================================================
// content-transformer/block-visitor.ts
// Recursive Lark block tree → Markdown string converter.
//
// Entry point: visitBlock(block, blockMap, ctx)
// Starting from the root Page block (block_type = 1), this visitor walks
// the tree depth-first and produces a Markdown string for each block.
//
// List indentation:
//   Lark nests list items via the `children` array — a bullet item's children
//   are its sub-items. We carry a `listDepth` counter through the context and
//   indent each level by two spaces.
//
// Image placeholders:
//   Images cannot be resolved during transformation (they require an
//   authenticated download + re-upload). We emit:
//     ![altText](lark-token://<token>)
//   and collect the token into `ctx.imageRefs` for Phase 4 to resolve.
//
// Block type coverage:
//   ✓ page (1)           — recurse into children, no output
//   ✓ text (2)           — paragraph
//   ✓ heading1–9 (3–11)  — # through #########
//   ✓ bullet (12)        — - item (nested with 2-space indent)
//   ✓ ordered (13)       — 1. item (nested with 3-space indent)
//   ✓ code (14)          — fenced ``` block with language tag
//   ✓ quote (15)         — > blockquote (recursive)
//   ✓ divider (17)       — ---
//   ✓ image (18)         — ![alt](lark-token://<token>)
//   ✓ table (19)         — GFM pipe table (via table-formatter)
//   ✓ todo (27)          — - [x] / - [ ] item
//   ✓ callout (22)       — > 📌 callout text (blockquote style)
//   ✓ grid/column (24/25)— recurse into children, no wrapper
//   ✓ file (31)          — video file → lark-video://, other file → plain link
//   ✓ container (33)     — recurse into children (ISV embed when view field present)
//   ✓ container (34)     — recurse into children (mindnote / other embed container)
//   ~ table_cell (20)    — handled internally by table-formatter
//   ~ unknown w/ children— recurse into children (safe default for undocumented wrappers)
//   ~ unknown leaf       — warn to stderr, emit nothing
// =============================================================================

import type { LarkBlock, LarkTextBlock, ImageRef, VideoRef } from '../types.js';
import { formatInline, extractPlainText } from './inline-formatter.js';
import { formatTable } from './table-formatter.js';

// ---------------------------------------------------------------------------
// Language map: Lark language enum → fenced code block label
// ---------------------------------------------------------------------------
// Language enum values confirmed from live Lark Docs 2.0 API responses.
// The values below are keyed by the integer stored in `code.style.language`.
//
// Confirmed mappings (from real API + user observation):
//   1  → plaintext (no label)
//   7  → bash
//   14 → javascript
//   30 → typescript
//   67 → yaml
//
// The remaining entries are best-effort mappings; they follow the ordering
// visible in the Lark editor language picker and may be revised as more
// live values are observed.
const LARK_LANG_MAP: Record<number, string> = {
  1:  '',            // PlainText — no language label on the fence
  2:  'abap',
  3:  'ada',
  4:  'apache',
  5:  'apex',
  6:  'apl',
  7:  'bash',
  8:  'c',
  9:  'clojure',
  10: 'coffeescript',
  11: 'cpp',
  12: 'csharp',
  13: 'css',
  14: 'javascript',
  15: 'd',
  16: 'dart',
  17: 'delphi',
  18: 'dockerfile',
  19: 'elixir',
  20: 'elm',
  21: 'erlang',
  22: 'fortran',
  23: 'fsharp',
  24: 'gherkin',
  25: 'go',
  26: 'groovy',
  27: 'haskell',
  28: 'html',
  29: 'java',
  30: 'typescript',
  31: 'json',
  32: 'julia',
  33: 'kotlin',
  34: 'latex',
  35: 'lisp',
  36: 'lua',
  37: 'makefile',
  38: 'markdown',
  39: 'matlab',
  40: 'mermaid',
  41: 'nginx',
  42: 'objc',
  43: 'ocaml',
  44: 'perl',
  45: 'php',
  46: 'powershell',
  47: 'protobuf',
  48: 'python',
  49: 'r',
  50: 'ruby',
  51: 'rust',
  52: 'scala',
  53: 'shell',
  54: 'sql',
  55: 'swift',
  56: 'vb',
  57: 'verilog',
  58: 'xml',
  59: 'cython',
  60: 'c',           // C (alternate slot)
  61: 'cpp',         // C++ (alternate slot)
  62: 'go',          // Go (alternate slot)
  63: 'java',        // Java (alternate slot)
  64: 'kotlin',      // Kotlin (alternate slot)
  65: 'python',      // Python (alternate slot)
  66: 'swift',       // Swift (alternate slot)
  67: 'yaml',
  68: 'toml',
  69: 'graphql',
  70: 'solidity',
};

// ---------------------------------------------------------------------------
// Visitor context — passed through recursion to carry shared mutable state
// ---------------------------------------------------------------------------

export interface VisitorContext {
  blockMap: Map<string, LarkBlock>;
  imageRefs: ImageRef[];
  /** All video tokens encountered during traversal (in document order) */
  videoRefs: VideoRef[];
  /** Current nesting depth for list items (0 = top-level) */
  listDepth: number;
  /**
   * Running ordered-list item counter per depth level.
   * Key: depth (0-based), Value: last-used counter at that depth.
   *
   * The counter at a given depth is reset to 0 whenever a non-ordered block
   * is rendered at that depth — detected in `visitChildren` by tracking the
   * block_id of the last ordered item rendered at each depth.
   */
  orderedCounters: Map<number, number>;
  /**
   * The block_id of the most-recently rendered ordered-list item at each depth.
   * Used to detect list breaks: when the previous sibling at `listDepth` was
   * not an ordered block, the counter for that depth is reset to 0.
   */
  lastOrderedBlockId: Map<number, string>;
}

function makeContext(blockMap: Map<string, LarkBlock>): VisitorContext {
  return {
    blockMap,
    imageRefs: [],
    videoRefs: [],
    listDepth: 0,
    orderedCounters: new Map(),
    lastOrderedBlockId: new Map(),
  };
}

// ---------------------------------------------------------------------------
// Main entry: visit a single block and return its Markdown string
// ---------------------------------------------------------------------------

/**
 * Convert a single Lark block (and its children) to Markdown.
 *
 * Video detection strategy:
 *   Lark does not publish a stable block_type integer for video across API
 *   versions. A video may arrive as:
 *     • A block whose `video` field is populated (any block_type)
 *     • block_type 31 (file) with a video/* mime_type
 *     • block_type 33 (ISV embed) with component_type_id = 1 or 2
 *   We check `block.video` FIRST, before dispatching on block_type, so that
 *   a video field on any block type (e.g. callout, grid column) is captured.
 *
 * @param block - The block to render
 * @param ctx   - Shared visitor context (mutated for imageRefs and counters)
 * @returns Markdown string (may be empty for container blocks)
 */
export function visitBlock(block: LarkBlock, ctx: VisitorContext): string {
  // ── Video field — checked first, before the block_type switch ─────────────
  // The `video` field can appear on any block_type. We prioritise it over the
  // block_type-based dispatch to ensure video content is never silently dropped
  // by an unrelated explicit case (e.g. callout or grid column).
  if (block.video !== undefined) {
    return visitVideo(block, ctx);
  }

  // ── Image field — checked before block_type dispatch ───────────────────────
  // Lark delivers image blocks as both block_type 18 and block_type 27
  // depending on the document version and API version. Rather than duplicating
  // the visitor in the switch, we detect the `image` field here so that an
  // image on any block_type (including 27, which the switch routes to visitTodo)
  // is always handled correctly.
  if (block.image !== undefined) {
    return visitImage(block, ctx);
  }

  switch (block.block_type) {
    // ── Page (root container) ──────────────────────────────────────────────
    case 1:
      return visitChildren(block, ctx);

    // ── Paragraph ─────────────────────────────────────────────────────────
    case 2:
      return visitParagraph(block.text, ctx);

    // ── Headings ──────────────────────────────────────────────────────────
    case 3:  return visitHeading(block.heading1, 1);
    case 4:  return visitHeading(block.heading2, 2);
    case 5:  return visitHeading(block.heading3, 3);
    case 6:  return visitHeading(block.heading4, 4);
    case 7:  return visitHeading(block.heading5, 5);
    case 8:  return visitHeading(block.heading6, 6);
    // Heading 7–9 → h6 (Markdown only supports 6 levels)
    case 9:  return visitHeading(block.heading7, 6);
    case 10: return visitHeading(block.heading8, 6);
    case 11: return visitHeading(block.heading9, 6);

    // ── Bullet list item ──────────────────────────────────────────────────
    case 12:
      return visitBullet(block, ctx);

    // ── Ordered list item ─────────────────────────────────────────────────
    case 13:
      return visitOrdered(block, ctx);

    // ── Code block ────────────────────────────────────────────────────────
    case 14:
      return visitCode(block, ctx);

    // ── Quote / blockquote ────────────────────────────────────────────────
    case 15:
      return visitQuote(block, ctx);

    // ── Divider ───────────────────────────────────────────────────────────
    case 17:
      return '---';

    // ── Image ─────────────────────────────────────────────────────────────
    case 18:
      return visitImage(block, ctx);

    // ── Table ─────────────────────────────────────────────────────────────
    case 19:
      return visitTable(block, ctx);

    // ── Table cell — handled by formatTable; skip if encountered directly ─
    case 20:
      return '';

    // ── Callout ───────────────────────────────────────────────────────────
    case 22:
      return visitCallout(block, ctx);

    // ── Grid layout / grid column — transparent containers ────────────────
    case 24:
    case 25:
      return visitChildren(block, ctx);

    // ── Todo item ─────────────────────────────────────────────────────────
    case 27:
      return visitTodo(block, ctx);

    // ── File attachment (block_type 31) ───────────────────────────────────
    // Route video files through the YouTube pipeline; ignore other file types.
    case 31:
      if (block.file !== undefined && isVideoMimeType(block.file.mime_type)) {
        return visitFileVideo(block, ctx);
      }
      // Non-video file attachment — emit a plain download link if we have a
      // name, otherwise silently skip (no useful Markdown representation).
      if (block.file?.name) {
        return `[📎 ${block.file.name}](lark-token://${block.file.token})`;
      }
      return '';

    // ── ISV embed / container block (block_type = 33) ──────────────────────
    // Lark uses block_type 33 for two distinct purposes:
    //
    //   1. Transparent container — wraps an uploaded video, image, or other
    //      content block in its `children` array. In this form `view` is
    //      either absent or an empty object `{}` with no useful fields.
    //      We must recurse into children to find the real content.
    //
    //   2. ISV embed — carries actual embed metadata in `view` (file_token
    //      for a Lark-native video, url for an external video / rich card,
    //      title, description, etc.).
    //
    // Strategy:
    //   • Only enter visitIsv() when `view` has at least one field we can
    //     act on (file_token, url, or title).  An empty `view: {}` is treated
    //     as "no ISV payload" → recurse into children.
    //   • visitIsv() itself also falls back to child-scanning when the view
    //     fields are present but yield no useful content (belt-and-suspenders).
    case 33:
      if (hasIsvPayload(block.view)) {
        return visitIsv(block, ctx);
      }
      return visitChildren(block, ctx);

    // ── Undocumented block_type 23 — treat as a video/file block ───────────
    // block_type 23 appears in live API responses as a child inside block_type
    // 33 containers when a user uploads a video directly into a Lark document.
    // The block carries the video token in one of three locations depending on
    // the API version:
    //   • block.video.token   (caught by the block.video check at the top)
    //   • block.file.token    (caught here via isVideoMimeType / visitFileVideo)
    //   • block.file_token    (a bare string field — handled in the default case)
    // The field-presence checks at the very top of visitBlock (block.video and
    // block.image) run before we reach this switch, so by the time we are here
    // neither field was populated.  Attempt file-video detection and then fall
    // back to child recursion if the block is itself a container.
    case 23:
      if (block.file !== undefined && isVideoMimeType(block.file.mime_type)) {
        return visitFileVideo(block, ctx);
      }
      if (block.file !== undefined && block.file.token) {
        // File block without an explicit video MIME — treat as video anyway
        // since we are inside a known video container path.
        return visitFileVideo(block, ctx);
      }
      // Some API shapes store the token as a bare `file_token` string on the
      // block object itself (not nested under `file`).
      if (typeof (block as Record<string, unknown>)['file_token'] === 'string') {
        return visitRawFileToken(block, ctx);
      }
      // Last resort: recurse into children if any exist
      if ((block.children ?? []).length > 0) {
        return visitChildren(block, ctx);
      }
      process.stderr.write(
        `[content-syndicator] block_type 23 with no recognised video payload id=${block.block_id}\n`,
      );
      return '';

    // ── Mindnote / other embed container (block_type = 34) ─────────────────
    // block_type 34 appears in the Lark Docs 2.0 API as a container wrapper
    // around embedded blocks (mindmaps, diagrams, and in some versions video
    // or code blocks). It carries no renderable content of its own — the
    // actual content lives in its children. Always recurse transparently.
    case 34:
      return visitChildren(block, ctx);

    // ── Unknown block types ────────────────────────────────────────────────
    // Also catches any block that has a `file` field with a video mime_type
    // but was delivered as an undocumented block_type integer.
    default:
      if (block.file !== undefined && isVideoMimeType(block.file.mime_type)) {
        return visitFileVideo(block, ctx);
      }
      // Bare file_token field (no nested `file` object) — seen on block_type 23
      // and potentially other undocumented video block shapes.
      if (typeof (block as Record<string, unknown>)['file_token'] === 'string') {
        return visitRawFileToken(block, ctx);
      }
      // If the unknown block has children, recurse into them rather than
      // silently dropping the entire subtree. This is the safe default for
      // any undocumented container block that Lark may introduce in future
      // API versions. Content-bearing leaf blocks that we don't recognise
      // (no children) are warned about and skipped.
      if ((block.children ?? []).length > 0) {
        process.stderr.write(
          `[content-syndicator] unknown container block type ${block.block_type} (id: ${block.block_id}) — recursing into children\n`,
        );
        return visitChildren(block, ctx);
      }
      // Warn to stderr so the operator can investigate without polluting output.
      process.stderr.write(
        `[content-syndicator] skipping unknown leaf block type ${block.block_type} (id: ${block.block_id})\n`,
      );
      return '';
  }
}

// ---------------------------------------------------------------------------
// Block-type renderers
// ---------------------------------------------------------------------------

function visitParagraph(textBlock: LarkTextBlock | undefined, _ctx: VisitorContext): string {
  if (textBlock === undefined) return '';
  const inline = formatInline(textBlock.elements);
  return inline; // empty paragraphs become empty lines at the assembler level
}

function visitHeading(textBlock: LarkTextBlock | undefined, level: number): string {
  if (textBlock === undefined) return '';
  const prefix = '#'.repeat(level);
  const inline = formatInline(textBlock.elements);
  if (!inline.trim()) return '';
  return `${prefix} ${inline}`;
}

function visitBullet(block: LarkBlock, ctx: VisitorContext): string {
  const textBlock = block.bullet;
  const indent = '  '.repeat(ctx.listDepth);
  const inline = textBlock !== undefined ? formatInline(textBlock.elements) : '';
  const self = `${indent}- ${inline}`;

  // Sub-items are children of this block
  const children = visitListChildren(block, ctx);
  return children ? `${self}\n${children}` : self;
}

function visitOrdered(block: LarkBlock, ctx: VisitorContext): string {
  const textBlock = block.ordered;
  const indent = '   '.repeat(ctx.listDepth); // 3 spaces per GFM ordered-list nesting

  // Detect a list break: if the previous rendered block at this depth was NOT
  // an ordered item (i.e. a non-list block appeared between two ordered lists),
  // the counter must restart at 1.  `lastOrderedBlockId` is updated by
  // `visitChildren` to track which block_id was last visited at each depth.
  const lastId = ctx.lastOrderedBlockId.get(ctx.listDepth);
  const prev = lastId !== undefined ? (ctx.orderedCounters.get(ctx.listDepth) ?? 0) : 0;
  const counter = prev + 1;
  ctx.orderedCounters.set(ctx.listDepth, counter);
  ctx.lastOrderedBlockId.set(ctx.listDepth, block.block_id);

  const inline = textBlock !== undefined ? formatInline(textBlock.elements) : '';
  const self = `${indent}${counter}. ${inline}`;

  // Sub-items
  const children = visitListChildren(block, ctx);
  return children ? `${self}\n${children}` : self;
}

/** Render children of a list item block with increased depth. */
function visitListChildren(block: LarkBlock, ctx: VisitorContext): string {
  if ((block.children ?? []).length === 0) return '';

  // Build a child context with increased list depth and a fresh ordered-list
  // counter scope.  imageRefs / videoRefs are intentionally the SAME array
  // references as the parent — any ref pushed inside a child block is already
  // visible in the parent without any explicit sync step.
  const childCtx: VisitorContext = {
    ...ctx,
    listDepth: ctx.listDepth + 1,
    // Copy the counter map so deeper counters don't pollute the parent scope,
    // then clear the counter at the new depth so the sub-list starts at 1.
    orderedCounters: new Map(ctx.orderedCounters),
    lastOrderedBlockId: new Map(ctx.lastOrderedBlockId),
  };
  childCtx.orderedCounters.delete(ctx.listDepth + 1);
  childCtx.lastOrderedBlockId.delete(ctx.listDepth + 1);

  const childLines: string[] = [];
  for (const childId of block.children ?? []) {
    const child = ctx.blockMap.get(childId);
    if (child === undefined) continue;
    const rendered = visitBlock(child, childCtx);
    if (rendered) childLines.push(rendered);
  }

  return childLines.join('\n');
}

function visitCode(block: LarkBlock, ctx: VisitorContext): string {
  const codeBlock = block.code;
  // Lark stores the language as a numeric enum inside `code.style.language`.
  // The top-level `code.language` field is absent in live API responses.
  const langId: number | undefined = codeBlock?.style?.language ?? codeBlock?.language;
  const lang = langId !== undefined ? (LARK_LANG_MAP[langId] ?? '') : '';

  // ── Source 1: inline elements on the code block itself ──────────────────
  // Some Lark API versions embed the code text directly in `code.elements`
  // (a LarkTextElement[] just like a paragraph).  When present, this is the
  // authoritative source and we skip the children walk entirely.
  const inlineElements = codeBlock?.elements as
    | Array<{ text_run?: { content: string } }>
    | undefined;
  if (inlineElements !== undefined && inlineElements.length > 0) {
    const body = inlineElements
      .map((el) => el.text_run?.content ?? '')
      .join('');
    const maxBacktickRun = longestBacktickRun(body);
    const fence = '`'.repeat(Math.max(3, maxBacktickRun + 1));
    return `${fence}${lang}\n${body}\n${fence}`;
  }

  // ── Source 2: child text blocks (one child = one line of code) ──────────
  // The canonical Lark Docs 2.0 layout: the code block has child blocks of
  // block_type 2 (text/paragraph), each representing one line of source code.
  //
  // In practice the API sometimes wraps those line blocks inside block_type 33
  // or 34 container blocks.  extractCodeLines() recurses through any such
  // containers to collect the actual text content.
  const lines: string[] = [];
  extractCodeLines(block, ctx.blockMap, lines);
  const body = lines.join('\n');

  const maxBacktickRun = longestBacktickRun(body);
  const fence = '`'.repeat(Math.max(3, maxBacktickRun + 1));
  return `${fence}${lang}\n${body}\n${fence}`;
}

/**
 * Recursively walk a code block's children to collect lines of source code.
 *
 * Expected tree shape:
 *   code block (14)
 *     └─ text block (2)   ← one line per child
 *         elements: [{ text_run: { content: "  return foo;" } }]
 *
 * But in practice children may be wrapped in container blocks (33, 34):
 *   code block (14)
 *     └─ container (33 or 34)
 *         └─ text block (2)
 *
 * We treat any non-text child as a transparent pass-through and recurse.
 * Text blocks (block_type 2) are turned into plain-text lines (inline styles
 * are stripped — bold/italic markers are meaningless inside a code fence).
 */
function extractCodeLines(
  block: LarkBlock,
  blockMap: Map<string, LarkBlock>,
  lines: string[],
): void {
  for (const childId of block.children ?? []) {
    const child = blockMap.get(childId);
    if (child === undefined) continue;

    if (child.block_type === 2 && child.text !== undefined) {
      // Direct line of code
      lines.push(extractPlainText(child.text.elements));
    } else if ((child.children ?? []).length > 0) {
      // Container (33, 34, or any other unknown wrapper) — recurse
      extractCodeLines(child, blockMap, lines);
    }
  }
}

/**
 * Return the length of the longest consecutive run of backticks in `text`.
 * Used to choose a safe fenced-code-block delimiter.
 */
function longestBacktickRun(text: string): number {
  let max = 0;
  let current = 0;
  for (const ch of text) {
    if (ch === '`') {
      current++;
      if (current > max) max = current;
    } else {
      current = 0;
    }
  }
  return max;
}

function visitQuote(block: LarkBlock, ctx: VisitorContext): string {
  // Recurse into children; prefix every output line with "> "
  const inner = visitChildren(block, ctx);
  if (!inner.trim()) return '';
  return inner
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

function visitTodo(block: LarkBlock, ctx: VisitorContext): string {
  const todoBlock = block.todo;
  const done = todoBlock?.style?.done === true;
  const check = done ? '[x]' : '[ ]';
  const inline = todoBlock !== undefined ? formatInline(todoBlock.elements) : '';
  const indent = '  '.repeat(ctx.listDepth);
  return `${indent}- ${check} ${inline}`;
}

function visitImage(block: LarkBlock, ctx: VisitorContext): string {
  const img = block.image;
  if (img === undefined) return '';

  // Extract alt text from caption if present, else use a numbered fallback
  const altText =
    img.caption !== undefined && img.caption.elements.length > 0
      ? extractPlainText(img.caption.elements)
      : `image-${ctx.imageRefs.length + 1}`;

  // Record the token for Phase 4 (image re-hosting)
  ctx.imageRefs.push({ token: img.token, altText });

  // Emit a placeholder URL that will be replaced by replaceImageUrls()
  return `![${altText}](lark-token://${img.token})`;
}

function visitTable(block: LarkBlock, ctx: VisitorContext): string {
  return formatTable(block, ctx.blockMap);
}

function visitCallout(block: LarkBlock, ctx: VisitorContext): string {
  // Render callout as a blockquote, prefixed with the emoji if available
  const calloutMeta = block.callout;
  const emojiPrefix = calloutMeta?.emoji_id ? `${calloutMeta.emoji_id} ` : '';

  // Content lives in children
  const childLines: string[] = [];
  for (const childId of block.children ?? []) {
    const child = ctx.blockMap.get(childId);
    if (child === undefined) continue;
    const rendered = visitBlock(child, ctx);
    if (rendered.trim()) childLines.push(rendered);
  }

  if (childLines.length === 0) return '';

  const inner = (emojiPrefix + childLines.join('\n')).trimEnd();
  return inner
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/**
 * Handle a dedicated Lark video block (has a `video` field).
 * Emits a `lark-video://` placeholder that is replaced after YouTube upload.
 */
function visitVideo(block: LarkBlock, ctx: VisitorContext): string {
  const video = block.video!;

  const captionText =
    video.caption !== undefined && video.caption.elements.length > 0
      ? extractPlainText(video.caption.elements).trim()
      : '';

  const index = ctx.videoRefs.length + 1;
  const title = captionText || `Video ${index}`;

  process.stderr.write(
    `[content-syndicator] detected video block (type ${block.block_type}) ` +
    `token=${video.token} title="${title}" id=${block.block_id}\n`,
  );

  ctx.videoRefs.push({ token: video.token, title, index });
  return `![${title}](lark-video://${video.token})`;
}

/**
 * Handle a file block whose MIME type indicates it is a video.
 * Falls back to the file name (without extension) for the title.
 */
function visitFileVideo(block: LarkBlock, ctx: VisitorContext): string {
  const file = block.file!;

  const index = ctx.videoRefs.length + 1;
  // Derive a human-readable title from the file name, stripping the extension
  const nameWithoutExt = (file.name ?? '').replace(/\.[^.]+$/, '').trim();
  const title = nameWithoutExt || `Video ${index}`;

  process.stderr.write(
    `[content-syndicator] detected file-video block (type ${block.block_type}) ` +
    `token=${file.token} mime=${file.mime_type ?? 'unknown'} title="${title}" id=${block.block_id}\n`,
  );

  ctx.videoRefs.push({ token: file.token, title, index });
  return `![${title}](lark-video://${file.token})`;
}

/** Returns true for MIME types that represent video files. */
function isVideoMimeType(mimeType: string | undefined): boolean {
  if (mimeType === undefined) return false;
  return mimeType.startsWith('video/');
}

/**
 * Handle blocks that carry a video token as a bare top-level `file_token`
 * string field (rather than via `block.video.token` or `block.file.token`).
 *
 * This shape appears in some Lark API versions for block_type 23 children
 * of block_type 33 containers when a user uploads a video.
 *
 * Shape observed:
 *   { block_id: "...", block_type: 23, file_token: "Box...", ... }
 *
 * The MIME type is not available in this shape; we default to video/mp4 and
 * let the YouTube uploader's magic-byte detection handle it at upload time.
 */
function visitRawFileToken(block: LarkBlock, ctx: VisitorContext): string {
  const rawBlock = block as Record<string, unknown>;
  const token = rawBlock['file_token'] as string;
  const name = typeof rawBlock['name'] === 'string' ? rawBlock['name'] : '';

  const index = ctx.videoRefs.length + 1;
  const nameWithoutExt = name.replace(/\.[^.]+$/, '').trim();
  const title = nameWithoutExt || `Video ${index}`;

  process.stderr.write(
    `[content-syndicator] detected raw file_token video block (type ${block.block_type}) ` +
    `token=${token} title="${title}" id=${block.block_id}\n`,
  );

  // Synthesise a minimal LarkFileBlock so visitFileVideo can be reused,
  // but since the file field isn't set we push the ref directly.
  ctx.videoRefs.push({ token, title, index });
  return `![${title}](lark-video://${token})`;
}

// ---------------------------------------------------------------------------
// ISV embed block (block_type = 33)
// ---------------------------------------------------------------------------

/**
 * Parsed shape of the ISV `extra` JSON string.
 * All fields are optional — the shape varies by component type and Lark version.
 */
interface IsvExtra {
  url?: string;
  title?: string;
  description?: string;
  width?: number;
  height?: number;
  // Lark-native video recording fields
  file_token?: string;
  duration?: number;
}

/**
 * ISV component_type_id values observed in the Lark Docs 2.0 API.
 * These are not officially documented and may shift between API versions,
 * but are stable enough for practical use.
 */
const ISV_TYPE = {
  LARK_VIDEO: 1,    // Lark-native screen recording / video upload
  EXTERNAL_VIDEO: 2, // External video embed (YouTube, Vimeo, Bilibili, etc.)
  RICH_CARD: 3,     // Link preview / rich card (Figma, Miro, generic URL)
} as const;

/**
 * Return true when a `view` object carries at least one field that visitIsv()
 * can turn into output.
 *
 * An empty object `{}` (which Lark sometimes attaches to container blocks
 * that have no embed payload) must NOT trigger the ISV path — doing so would
 * cause visitIsv() to return '' while skipping the block's children entirely.
 */
function hasIsvPayload(view: Record<string, unknown> | undefined): boolean {
  if (view === undefined) return false;
  // At least one of these fields must be non-empty for the block to be a
  // real ISV embed rather than an empty-object placeholder.
  return (
    (typeof view['file_token'] === 'string' && view['file_token'].trim() !== '') ||
    (typeof view['url'] === 'string' && view['url'].trim() !== '') ||
    (typeof view['title'] === 'string' && view['title'].trim() !== '') ||
    (typeof view['extra'] === 'string' && view['extra'].trim() !== '') ||
    typeof view['component_type_id'] === 'number' ||
    typeof view['view_type'] === 'number'
  );
}

/**
 * Render an ISV embed block (block_type = 33) as Markdown.
 *
 * Dispatch table:
 *   component_type_id = 1 → Lark video recording
 *     extra.file_token present → emit lark-video:// placeholder (goes through YouTube upload)
 *     extra.url present        → emit video thumbnail link
 *   component_type_id = 2 → External video embed (YouTube, Vimeo, etc.)
 *     Detect platform from URL → emit appropriate Markdown embed
 *   component_type_id = 3 / others → Rich card / link preview
 *     Emit a Markdown link with title and optional description blockquote
 *   No isv field / no extra → emit nothing (silently skip)
 */
function visitIsv(block: LarkBlock, ctx: VisitorContext): string {
  // The Lark API delivers the embed payload under the `view` field.
  // Confirmed from live API response — block keys: block_id, block_type,
  // children, parent_id, view.
  const view = block.view;

  // Dump the raw value to stderr so the exact shape is always visible.
  process.stderr.write(
    `[content-syndicator] block_type 33 id=${block.block_id} ` +
    `view=${JSON.stringify(view)}\n`,
  );

  if (view === undefined) {
    return '';
  }

  // ── Normalise into IsvExtra ───────────────────────────────────────────────
  //
  // LarkViewBlock covers two shapes:
  //
  //  Shape A — flat fields (current Docs 2.0 API):
  //    { url: "https://...", title?: "...", view_type?: number }
  //    { file_token: "...", title?: "..." }
  //
  //  Shape B — nested `extra` JSON string (older / ISV convention):
  //    { component_type_id?: number, component_id?: string, extra: '{"url":"..."}' }
  //
  // Shape A fields take priority; Shape B fills in anything still missing.

  let extra: IsvExtra = {};

  // Shape A — direct fields
  if (view.url !== undefined)          extra.url          = view.url;
  if (view.title !== undefined)        extra.title        = view.title;
  if (view.description !== undefined)  extra.description  = view.description;
  if (view.file_token !== undefined)   extra.file_token   = view.file_token;
  if (view.duration !== undefined)     extra.duration     = view.duration;

  // Shape B — `extra` JSON string (fills missing fields only)
  if (extra.url === undefined && extra.file_token === undefined && view.extra !== undefined && view.extra.trim() !== '') {
    try {
      const firstPass = JSON.parse(view.extra);
      const parsed: IsvExtra =
        typeof firstPass === 'string'
          ? (JSON.parse(firstPass) as IsvExtra)  // double-encoded
          : (firstPass as IsvExtra);
      extra = { ...parsed, ...extra };            // Shape A wins over Shape B
    } catch {
      // Malformed JSON — ignore
    }
  }

  // Lark sometimes percent-encodes URLs
  if (extra.url) {
    try { extra.url = decodeURIComponent(extra.url); } catch { /* already decoded */ }
  }

  // ── Determine embed type ──────────────────────────────────────────────────
  const rawTypeId = view.component_type_id ?? view.view_type ?? 0;
  const componentId = view.component_id;

  process.stderr.write(
    `[content-syndicator] ISV parsed: type_id=${rawTypeId} ` +
    `url=${extra.url ?? 'none'} title=${extra.title ?? 'none'} ` +
    `file_token=${extra.file_token ?? 'none'}\n`,
  );

  // ── Belt-and-suspenders: fall back to children when view has no payload ──
  // Even though hasIsvPayload() guards the call site, visitIsv() may still
  // end up here when view fields are present but all resolve to empty strings
  // (e.g. `{ file_token: "" }`).  If there are children and nothing in extra
  // is actionable, scan children directly — they may contain the real video
  // or image block (Lark wraps uploaded videos as children of block_type 33).
  const hasActionablePayload =
    (extra.file_token !== undefined && extra.file_token.trim() !== '') ||
    (extra.url !== undefined && extra.url.trim() !== '');

  if (!hasActionablePayload) {
    if ((block.children ?? []).length > 0) {
      process.stderr.write(
        `[content-syndicator] block_type 33 id=${block.block_id} — view has no actionable payload, recursing into ${block.children!.length} children\n`,
      );
      return visitChildren(block, ctx);
    }
    return '';
  }

  // Fall back to URL-based inference when the discriminator is absent
  const effectiveTypeId = inferEmbedType(rawTypeId, extra);

  switch (effectiveTypeId) {
    case ISV_TYPE.LARK_VIDEO:
      return visitIsvLarkVideo(block, extra, ctx);

    case ISV_TYPE.EXTERNAL_VIDEO:
      return visitIsvExternalVideo(extra);

    default:
      return visitIsvRichCard(extra, componentId);
  }
}

/**
 * When component_type_id / view_type is 0 or absent, infer the embed type
 * from the URL and extra fields so we still produce useful output.
 */
function inferEmbedType(typeId: number, extra: IsvExtra): number {
  if (typeId !== 0) return typeId;

  // Has a file_token → Lark-native video to upload
  if (extra.file_token !== undefined && extra.file_token.trim() !== '') {
    return ISV_TYPE.LARK_VIDEO;
  }

  // URL matches a known external video platform
  if (extra.url !== undefined) {
    const url = extra.url.trim();
    if (extractYouTubeId(url) !== null) return ISV_TYPE.EXTERNAL_VIDEO;
    if (extractVimeoId(url) !== null) return ISV_TYPE.EXTERNAL_VIDEO;
  }

  return 0; // rich card / unknown
}

/**
 * Lark-native video recording (component_type_id = 1).
 *
 * If a `file_token` is present in `extra`, register it as a VideoRef so the
 * orchestrator downloads it from Lark and uploads it to YouTube. The resulting
 * `lark-video://` placeholder follows the same replacement path as dedicated
 * video blocks.
 *
 * If only a `url` is present (e.g. an already-public Lark recording link),
 * emit it as a clickable text link with the title.
 */
function visitIsvLarkVideo(block: LarkBlock, extra: IsvExtra, ctx: VisitorContext): string {
  // Prefer file_token → YouTube upload pipeline
  if (extra.file_token !== undefined && extra.file_token.trim() !== '') {
    const index = ctx.videoRefs.length + 1;
    const title = (extra.title ?? '').trim() || `Video ${index}`;
    process.stderr.write(
      `[content-syndicator] detected ISV lark-video block ` +
      `token=${extra.file_token} title="${title}" id=${block.block_id}\n`,
    );
    ctx.videoRefs.push({ token: extra.file_token, title, index });
    return `![${title}](lark-video://${extra.file_token})`;
  }

  // Fall back: if the ISV block itself has a `video` field, delegate
  if (block.video !== undefined) {
    return visitVideo(block, ctx);
  }

  // URL-only Lark recording — render as a plain link
  if (extra.url !== undefined && extra.url.trim() !== '') {
    const title = (extra.title ?? '').trim() || 'Video';
    return `[▶ ${title}](${extra.url})`;
  }

  return '';
}

/**
 * External video embed (component_type_id = 2).
 *
 * Recognises YouTube and Vimeo URLs and emits a platform-appropriate
 * Markdown embed:
 *   YouTube → clickable thumbnail (same format as replaceVideoUrls output)
 *   Vimeo   → clickable thumbnail using Vimeo's thumbnail CDN
 *   Other   → plain Markdown link
 */
function visitIsvExternalVideo(extra: IsvExtra): string {
  const url = extra.url?.trim() ?? '';
  if (url === '') return '';

  const title = (extra.title ?? '').trim() || 'Video';

  // ── YouTube ──────────────────────────────────────────────────────────────
  // Use a plain watch link with the ▶ prefix — matches the format emitted by
  // replaceVideoUrls() so Medium's html-converter can convert it to an iframe.
  const youtubeId = extractYouTubeId(url);
  if (youtubeId !== null) {
    const watchUrl = `https://www.youtube.com/watch?v=${youtubeId}`;
    return `[▶ ${title}](${watchUrl})`;
  }

  // ── Vimeo ─────────────────────────────────────────────────────────────────
  const vimeoId = extractVimeoId(url);
  if (vimeoId !== null) {
    // Vimeo doesn't have a stable public thumbnail URL without an API call,
    // so we use the embed URL as a linked text instead.
    return `[▶ ${title}](https://vimeo.com/${vimeoId})`;
  }

  // ── Generic video URL ─────────────────────────────────────────────────────
  return `[▶ ${title}](${url})`;
}

/**
 * Rich card / link preview / unrecognised ISV type.
 *
 * Emits a Markdown link. If a description is present it is appended as a
 * blockquote so the context is visible without disrupting the prose flow.
 */
function visitIsvRichCard(extra: IsvExtra, componentId: string | undefined): string {
  const url = extra.url?.trim() ?? '';
  const title = (extra.title ?? componentId ?? 'Embedded content').trim();
  const description = extra.description?.trim() ?? '';

  if (url === '') {
    // No URL to link to — emit just the title as plain text if there's one
    return title !== 'Embedded content' ? title : '';
  }

  const link = `[${title}](${url})`;
  if (description !== '') {
    // Blockquote the description beneath the link
    return `${link}\n\n> ${description}`;
  }
  return link;
}

// ---------------------------------------------------------------------------
// URL extraction helpers
// ---------------------------------------------------------------------------

/**
 * Extract a YouTube video ID from any of the common URL forms:
 *   https://www.youtube.com/watch?v=VIDEO_ID
 *   https://youtu.be/VIDEO_ID
 *   https://www.youtube.com/embed/VIDEO_ID
 *   https://youtube.com/shorts/VIDEO_ID
 * Returns null if the URL is not a recognised YouTube URL.
 */
function extractYouTubeId(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '');

    if (host === 'youtu.be') {
      // https://youtu.be/VIDEO_ID
      const id = parsed.pathname.slice(1).split('/')[0];
      return isYouTubeId(id) ? id ?? null : null;
    }

    if (host === 'youtube.com') {
      // /watch?v=VIDEO_ID
      const v = parsed.searchParams.get('v');
      if (v !== null && isYouTubeId(v)) return v;

      // /embed/VIDEO_ID or /shorts/VIDEO_ID
      const segments = parsed.pathname.split('/').filter(Boolean);
      const idx = segments.findIndex((s) => s === 'embed' || s === 'shorts');
      if (idx !== -1) {
        const id = segments[idx + 1];
        return id !== undefined && isYouTubeId(id) ? id : null;
      }
    }
  } catch {
    // Not a valid URL
  }
  return null;
}

/** YouTube video IDs are 11 characters: alphanumeric, underscores, hyphens. */
function isYouTubeId(id: string | undefined): id is string {
  return id !== undefined && /^[\w-]{11}$/.test(id);
}

/**
 * Extract a Vimeo video ID from:
 *   https://vimeo.com/VIDEO_ID
 *   https://player.vimeo.com/video/VIDEO_ID
 * Returns null if not a recognised Vimeo URL.
 */
function extractVimeoId(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '');

    if (host === 'vimeo.com') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      return id !== undefined && /^\d+$/.test(id) ? id : null;
    }
    if (host === 'player.vimeo.com') {
      const segments = parsed.pathname.split('/').filter(Boolean);
      const idx = segments.indexOf('video');
      const id = idx !== -1 ? segments[idx + 1] : undefined;
      return id !== undefined && /^\d+$/.test(id) ? id : null;
    }
  } catch {
    // Not a valid URL
  }
  return null;
}

/**
 * Render all direct children of a block, separated by blank lines.
 * Used for container blocks (page, grid, quote, callout).
 */
function visitChildren(block: LarkBlock, ctx: VisitorContext): string {
  const parts: string[] = [];
  for (const childId of block.children ?? []) {
    const child = ctx.blockMap.get(childId);
    if (child === undefined) continue;

    // Ordered-list counter reset: if this child is NOT an ordered-list item,
    // clear the "last ordered block" tracker at the current depth so the next
    // ordered item we encounter starts a fresh list from 1.
    if (child.block_type !== 13) {
      ctx.lastOrderedBlockId.delete(ctx.listDepth);
    }

    const rendered = visitBlock(child, ctx);
    if (rendered !== '') parts.push(rendered);
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// Public entry: walk the entire document tree
// ---------------------------------------------------------------------------

export interface VisitResult {
  /** The assembled Markdown string */
  markdown: string;
  /** All image tokens encountered during traversal */
  imageRefs: ImageRef[];
  /** All video tokens encountered during traversal */
  videoRefs: VideoRef[];
}

/**
 * Walk the Lark document block tree starting from the root Page block and
 * produce a complete Markdown document.
 *
 * @param rootBlock - The Page block (block_type = 1)
 * @param blockMap  - Full flat block map for child resolution
 */
export function visitDocument(
  rootBlock: LarkBlock,
  blockMap: Map<string, LarkBlock>,
): VisitResult {
  const ctx = makeContext(blockMap);
  const markdown = visitChildren(rootBlock, ctx);
  return { markdown, imageRefs: ctx.imageRefs, videoRefs: ctx.videoRefs };
}
