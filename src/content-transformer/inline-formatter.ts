// =============================================================================
// content-transformer/inline-formatter.ts
// Converts a Lark `LarkTextElement[]` array into a Markdown inline string.
//
// Lark's inline model:
//   Each element is one of:
//     text_run    — a run of styled text (bold, italic, code, links, etc.)
//     mention_user — @user mention  → rendered as plain text fallback
//     mention_doc  — linked doc     → rendered as a Markdown link
//     inline_block — embedded block → skipped (not representable inline)
//
// Style application order matters for valid Markdown:
//   link wraps everything → [**bold _italic_**](url)
//   inline_code takes priority over bold/italic (mixed styling inside `` is ignored)
// =============================================================================

import type { LarkTextElement, LarkTextStyle } from '../types.js';

// Characters that need escaping when they appear as literal characters in
// Markdown (outside of code spans). We only escape when NOT inside a code
// context to avoid double-escaping.
//
// We deliberately do NOT escape `.` (period) because:
//   - Periods only need escaping at the start of a line after a number
//     (ordered list ambiguity), which is handled by the block visitor.
//   - Escaping every period produces noisy output (e.g. "end of sentence\.")
//   - Same rationale for `-` which is handled at the block level.
const MD_ESCAPE_RE = /([\\`*_{}[\]()#+!|])/g;

/**
 * Return the length of the longest consecutive run of backtick characters
 * in `text`.  Used to choose a safe code-span delimiter (CommonMark §6.1).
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

/**
 * Escape characters that have special meaning in Markdown body text.
 * Does NOT escape inside code spans — callers must handle that separately.
 */
function escapeMd(text: string): string {
  return text.replace(MD_ESCAPE_RE, '\\$1');
}

/**
 * URL-decode a Lark link URL.
 *
 * Lark percent-encodes link URLs in the API response (e.g. %3A for :).
 * We decode once so the Markdown output contains readable URLs.
 */
function decodeLarkUrl(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw; // malformed URL — return as-is
  }
}

/**
 * Apply Markdown inline style markers around `inner` based on the given
 * LarkTextStyle flags.
 *
 * Nesting order (innermost → outermost):
 *   inline_code > strikethrough > italic > bold > link
 *
 * This order ensures:
 *   - Code content is never altered by outer markers.
 *   - Bold+italic renders as `***text***`.
 *   - Links wrap the fully-styled text: `[**text**](url)`.
 */
function applyStyle(inner: string, style: LarkTextStyle | undefined): string {
  if (!style || inner === '') return inner;

  let result = inner;

  if (style.inline_code) {
    // Choose a backtick fence one longer than the longest consecutive backtick
    // run inside the content — this is the CommonMark rule for code spans and
    // prevents any backtick sequence in the content from accidentally closing
    // the span.  Single backtick is the common case; longer fences are only
    // used when the content itself contains backtick runs.
    const longestRun = longestBacktickRun(result);
    const fence = '`'.repeat(longestRun + 1);
    // When the content starts or ends with a backtick a single space must be
    // added on each side so the delimiter and content are distinguishable.
    const needsPad = result.startsWith('`') || result.endsWith('`');
    result = needsPad ? `${fence} ${result} ${fence}` : `${fence}${result}${fence}`;
    // No further style markers inside a code span
    return result;
  }

  if (style.strikethrough) {
    result = `~~${result}~~`;
  }

  if (style.italic && style.bold) {
    result = `***${result}***`;
  } else if (style.italic) {
    result = `_${result}_`;
  } else if (style.bold) {
    result = `**${result}**`;
  }

  if (style.link?.url) {
    const url = decodeLarkUrl(style.link.url);
    result = `[${result}](${url})`;
  }

  return result;
}

/**
 * Convert a Lark `LarkTextElement[]` array into a single Markdown inline string.
 *
 * @param elements - The elements array from a LarkTextBlock
 * @returns Markdown string (may be empty for blocks with no text runs)
 */
export function formatInline(elements: LarkTextElement[]): string {
  const parts: string[] = [];

  for (const el of elements) {
    if (el.text_run !== undefined) {
      const { content, text_element_style: style } = el.text_run;
      if (content === '') continue;

      // Only escape if we're not producing a code span — code spans preserve
      // their content verbatim.
      const isCode = style?.inline_code === true;
      const escaped = isCode ? content : escapeMd(content);
      parts.push(applyStyle(escaped, style));
      continue;
    }

    if (el.mention_doc !== undefined) {
      // Render as a Markdown link using the doc title and token as a
      // placeholder href (real URL not available from the block API).
      const { token, title } = el.mention_doc;
      parts.push(`[${escapeMd(title)}](lark-doc://${token})`);
      continue;
    }

    if (el.mention_user !== undefined) {
      // @user mentions — no URL available, render as plain text
      parts.push(`@${el.mention_user.user_id}`);
      continue;
    }

    // inline_block and anything else: skip silently
  }

  return parts.join('');
}

/**
 * Extract the raw plain-text content from a `LarkTextElement[]`, stripping
 * all style markers. Useful for extracting document titles.
 */
export function extractPlainText(elements: LarkTextElement[]): string {
  return elements
    .map((el) => el.text_run?.content ?? el.mention_doc?.title ?? '')
    .join('');
}
