// =============================================================================
// content-transformer/table-formatter.ts
// Renders a Lark table block as a GFM pipe table.
//
// Lark table model:
//   LarkTableBlock.cells        — ordered list of table_cell block IDs,
//                                  row-major order (left-to-right, top-to-bottom)
//   LarkTableBlock.property     — row_size, column_size, merge_info
//   merge_info[i]               — { row_span, col_span } for the i-th cell
//                                  (in the same row-major order as `cells`)
//
// GFM pipe table format:
//   | Col A | Col B | Col C |
//   |-------|-------|-------|   ← separator row (required after first row)
//   | val 1 | val 2 | val 3 |
//
// Merged cells are collapsed by repeating the content in the covered cells
// or using empty strings — most Markdown renderers don't support colspan/rowspan.
// We use the simpler approach: render the content once and leave spanned cells
// empty with a note in comments. This is documented as a known limitation.
// =============================================================================

import type { LarkBlock } from '../types.js';
import { formatInline } from './inline-formatter.js';

/**
 * Render a Lark table block as a GFM Markdown pipe table.
 *
 * @param tableBlock - The block with block_type = 19
 * @param blockMap   - Full document block map for resolving cell block IDs
 * @returns Multi-line Markdown string for the table, or an empty string if
 *          the table has no cells.
 */
export function formatTable(
  tableBlock: LarkBlock,
  blockMap: Map<string, LarkBlock>,
): string {
  const table = tableBlock.table;
  if (table === undefined) return '';

  const { row_size: rows, column_size: cols, merge_info } = table.property;
  const cellIds = table.cells;

  if (rows === 0 || cols === 0 || cellIds.length === 0) return '';

  // ── Build a 2-D matrix of cell text ─────────────────────────────────────
  // cell_index = row * cols + col  (row-major)
  const matrix: string[][] = Array.from({ length: rows }, () => Array(cols).fill(''));

  // Track which cells are "shadowed" (covered) by a merged cell spanning them.
  // We use a Set<`${row},${col}`> for O(1) lookup.
  const shadowed = new Set<string>();

  for (let i = 0; i < cellIds.length; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;

    if (shadowed.has(`${row},${col}`)) {
      // This position is covered by a preceding span — leave it empty.
      continue;
    }

    const cellId = cellIds[i];
    const cellBlock = cellId !== undefined ? blockMap.get(cellId) : undefined;
    const cellText = cellBlock !== undefined ? extractCellText(cellBlock, blockMap) : '';

    // Sanitize: pipe characters inside cells must be escaped
    const sanitized = cellText.replace(/\|/g, '\\|').replace(/\n+/g, ' ');
    matrix[row]![col] = sanitized;

    // Mark cells covered by this span as shadowed
    const mergeEntry = merge_info[i];
    if (mergeEntry !== undefined) {
      const { row_span: rs, col_span: cs } = mergeEntry;
      for (let dr = 0; dr < rs; dr++) {
        for (let dc = 0; dc < cs; dc++) {
          if (dr === 0 && dc === 0) continue; // the cell itself
          shadowed.add(`${row + dr},${col + dc}`);
        }
      }
    }
  }

  // ── Compute column widths for alignment padding ──────────────────────────
  const colWidths = Array<number>(cols).fill(3); // minimum width = 3 (---)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const len = (matrix[r]?.[c] ?? '').length;
      colWidths[c] = Math.max(colWidths[c]!, len);
    }
  }

  // ── Render rows ──────────────────────────────────────────────────────────
  const lines: string[] = [];

  for (let r = 0; r < rows; r++) {
    const cells = matrix[r]!;
    const row = cells.map((cell, c) => cell.padEnd(colWidths[c]!)).join(' | ');
    lines.push(`| ${row} |`);

    // After the first row (header), insert the separator
    if (r === 0) {
      const sep = colWidths.map((w) => '-'.repeat(w)).join(' | ');
      lines.push(`| ${sep} |`);
    }
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Extract text from a table_cell block (block_type = 20).
 *
 * A table cell is itself a container; its `children` are regular content
 * blocks (paragraphs, code, etc.). We render them as plain inline text,
 * separated by spaces, to keep the table single-line.
 */
function extractCellText(
  cellBlock: LarkBlock,
  blockMap: Map<string, LarkBlock>,
): string {
  const parts: string[] = [];

  for (const childId of cellBlock.children ?? []) {
    const child = blockMap.get(childId);
    if (child === undefined) continue;

    const textBlock = getTextBlockFromChild(child);
    if (textBlock !== undefined) {
      const inline = formatInline(textBlock.elements);
      if (inline.trim()) parts.push(inline.trim());
    }
  }

  return parts.join(' ');
}

/**
 * Extract a LarkTextBlock from a child block, handling all the common
 * block types that can appear inside a table cell.
 */
function getTextBlockFromChild(block: LarkBlock) {
  switch (block.block_type) {
    case 2:  return block.text;
    case 3:  return block.heading1;
    case 4:  return block.heading2;
    case 5:  return block.heading3;
    case 6:  return block.heading4;
    case 7:  return block.heading5;
    case 8:  return block.heading6;
    case 9:  return block.heading7;
    case 10: return block.heading8;
    case 11: return block.heading9;
    case 12: return block.bullet;
    case 13: return block.ordered;
    case 15: return block.quote;
    default: return undefined;
  }
}
