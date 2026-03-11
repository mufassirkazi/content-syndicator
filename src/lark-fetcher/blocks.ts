// =============================================================================
// lark-fetcher/blocks.ts — Paginated Lark document block fetcher
// =============================================================================
// Lark endpoint:
//   GET /docx/v1/documents/{document_id}/blocks
//   Query params: page_size (max 500), page_token (cursor for pagination)
//   Headers: Authorization: Bearer <tenant_access_token>
//
// The API returns blocks in a flat list. Each block carries a `block_id`
// and an optional `children` array of child block IDs. Blocks must be
// stitched together by the caller using those IDs.
//
// We fetch all pages and return the result as both a flat array (preserving
// the API's original order) and a Map keyed by block_id for O(1) lookup.
//
// Lark docs:
//   https://open.larksuite.com/document/server-docs/docs/docs/docx-v1/document-block/list
// =============================================================================

import type { LarkApiResponse, LarkBlock, LarkBlocksResponse } from '../types.js';
import { LarkApiError, LarkNetworkError } from './errors.js';

const PAGE_SIZE = 500; // Maximum allowed by the Lark API

export interface FetchBlocksResult {
  /** Flat ordered list of all blocks as returned by the API */
  blocks: LarkBlock[];
  /** Map from block_id → LarkBlock for O(1) child lookup */
  blockMap: Map<string, LarkBlock>;
}

/**
 * Fetch every block in a Lark document, transparently paginating through
 * all pages until `has_more` is false.
 *
 * @param docId   - Lark document token
 * @param token   - Valid tenant_access_token
 * @param baseUrl - Lark API base URL
 * @returns All blocks and a block map
 * @throws {LarkApiError}     on non-zero API response codes
 * @throws {LarkNetworkError} on network-level failures
 */
// Safety ceiling: 200 pages × 500 blocks/page = 100,000 blocks.
// No real Lark document will exceed this; it guards against an API bug where
// `has_more: true` is returned indefinitely with a non-advancing page cursor.
const MAX_PAGES = 200;

export async function fetchAllBlocks(
  docId: string,
  token: string,
  baseUrl: string,
): Promise<FetchBlocksResult> {
  const allBlocks: LarkBlock[] = [];
  let pageToken: string | undefined;
  let pageCount = 0;

  do {
    const url = buildBlocksUrl(baseUrl, docId, pageToken);

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
      });
    } catch (err) {
      throw new LarkNetworkError('fetchAllBlocks', err);
    }

    let body: LarkApiResponse<LarkBlocksResponse>;
    try {
      body = (await response.json()) as LarkApiResponse<LarkBlocksResponse>;
    } catch {
      throw new LarkApiError({
        code: -1,
        larkMessage: `Failed to parse blocks response (HTTP ${response.status})`,
        httpStatus: response.status,
        context: 'fetchAllBlocks',
      });
    }

    if (body.code !== 0) {
      throw new LarkApiError({
        code: body.code,
        larkMessage: body.msg,
        httpStatus: response.status,
        context: 'fetchAllBlocks',
      });
    }

    const page = body.data;
    allBlocks.push(...page.items);
    pageToken = page.has_more ? page.page_token : undefined;

    if (++pageCount >= MAX_PAGES) {
      throw new Error(
        `fetchAllBlocks: exceeded ${MAX_PAGES} pages (${allBlocks.length} blocks fetched). ` +
          `This likely indicates an API bug — the Lark API returned has_more: true ` +
          `without advancing the page cursor. Document ID: ${docId}`,
      );
    }
  } while (pageToken !== undefined);

  // Build the lookup map
  const blockMap = new Map<string, LarkBlock>();
  for (const block of allBlocks) {
    blockMap.set(block.block_id, block);
  }

  return { blocks: allBlocks, blockMap };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function buildBlocksUrl(
  baseUrl: string,
  docId: string,
  pageToken: string | undefined,
): string {
  const params = new URLSearchParams({
    page_size: String(PAGE_SIZE),
    document_revision_id: '-1', // -1 = latest revision
  });
  if (pageToken !== undefined) {
    params.set('page_token', pageToken);
  }
  return `${baseUrl}/docx/v1/documents/${encodeURIComponent(docId)}/blocks?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// Block type analysis utilities (used by the CLI summary printer)
// ---------------------------------------------------------------------------

/** Human-readable names for the block_type integer values */
const BLOCK_TYPE_NAMES: Record<number, string> = {
  1: 'page',
  2: 'text',
  3: 'heading1',
  4: 'heading2',
  5: 'heading3',
  6: 'heading4',
  7: 'heading5',
  8: 'heading6',
  9: 'heading7',
  10: 'heading8',
  11: 'heading9',
  12: 'bullet',
  13: 'ordered',
  14: 'code',
  15: 'quote',
  16: 'todo',
  17: 'divider',
  18: 'image',
  19: 'table',
  20: 'table_cell',
  21: 'view',
  22: 'callout',
  23: 'undefined',
  24: 'grid',
  25: 'grid_column',
  26: 'iframe',
  27: 'todo',
  28: 'bitable',
  29: 'gallery',
  30: 'diagram',
  31: 'file',
  33: 'isv_embed',
  34: 'mindnote',
  35: 'sheet',
  36: 'table_of_content',
  37: 'undefined',
  40: 'chat_card',
  999: 'undefined',
};

/**
 * Given a flat array of blocks, count occurrences of each block type.
 * Returns a sorted array of [typeName, count] pairs, most common first.
 */
export function summarizeBlockTypes(blocks: LarkBlock[]): Array<[string, number]> {
  const counts = new Map<string, number>();

  for (const block of blocks) {
    const name = BLOCK_TYPE_NAMES[block.block_type] ?? `unknown(${block.block_type})`;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

/**
 * Count how many image blocks exist in the flat block list.
 */
export function countImageBlocks(blocks: LarkBlock[]): number {
  return blocks.filter((b) => b.block_type === 18).length;
}

/**
 * Count video blocks in the flat block list.
 *
 * Counts all of:
 *   • Blocks with a populated `video` field (any block_type)
 *   • block_type 31 (file) with a video/* mime_type
 *   • block_type 33 (ISV embed) with component_type_id = 1 (Lark-native video)
 *
 * This mirrors the detection logic in block-visitor.ts so the CLI summary
 * line matches the number of entries added to videoRefs.
 */
export function countVideoBlocks(blocks: LarkBlock[]): number {
  let count = 0;
  for (const b of blocks) {
    if (b.video !== undefined) {
      count++;
    } else if (b.block_type === 31 && isVideoMimeType((b.file as { mime_type?: string } | undefined)?.mime_type)) {
      count++;
    } else if (b.block_type === 33) {
      // The Lark API delivers embed data under `view` (LarkViewBlock).
      const view = b.view;
      if (view === undefined) continue;

      // Extract URL and file_token — Shape A (direct) then Shape B (extra JSON)
      let url: string | undefined = view.url;
      let fileToken: string | undefined = view.file_token;

      if (url === undefined && fileToken === undefined && view.extra !== undefined) {
        try {
          const parsed = JSON.parse(view.extra) as Record<string, unknown>;
          if (typeof parsed['url'] === 'string') url = parsed['url'];
          if (typeof parsed['file_token'] === 'string') fileToken = parsed['file_token'];
        } catch { /* ignore */ }
      }

      if (fileToken) {
        count++; // Lark-native video with downloadable file_token
      } else if (url) {
        const typeId = view.component_type_id ?? view.view_type ?? 0;
        const isKnownVideo =
          typeId === 1 || typeId === 2 ||
          /youtube\.com|youtu\.be|vimeo\.com/.test(url);
        if (isKnownVideo) count++;
      }
    }
  }
  return count;
}

function isVideoMimeType(mime: string | undefined): boolean {
  return mime !== undefined && mime.startsWith('video/');
}
