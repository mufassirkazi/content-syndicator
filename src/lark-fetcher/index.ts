// =============================================================================
// lark-fetcher/index.ts — Public API for the Lark document fetcher
// =============================================================================
// This module is the only import surface that the rest of the application
// uses. All internal modules (auth, blocks, meta, media) are encapsulated here.
//
// Public API:
//   fetchDocument(docId, config)   → FetchedDocument
//   downloadImage(token, config)   → DownloadedMedia
//   evictAuthCache(config)         → void  (for testing / forced refresh)
// =============================================================================

import type { LarkBlock, LarkConfig } from '../types.js';
import { getAccessToken, evictTokenCache } from './auth.js';
import { fetchDocumentMeta, type DocumentMeta } from './meta.js';
import { fetchAllBlocks, type FetchBlocksResult } from './blocks.js';
import { downloadMedia, type DownloadedMedia } from './media.js';
import { LarkApiError } from './errors.js';

// Re-export error types so callers can import from the module root
export { LarkApiError, LarkNetworkError } from './errors.js';
export type { DocumentMeta, FetchBlocksResult, DownloadedMedia };

// ---------------------------------------------------------------------------
// Core data type returned by fetchDocument()
// ---------------------------------------------------------------------------

export interface FetchedDocument {
  /** Document title from Lark metadata */
  title: string;
  /** Lark document ID */
  documentId: string;
  /** Revision number at time of fetch */
  revisionId: number;
  /** Flat ordered array of all document blocks */
  blocks: LarkBlock[];
  /** O(1) lookup map: block_id → LarkBlock */
  blockMap: Map<string, LarkBlock>;
  /** The root Page block (block_type = 1) */
  rootBlock: LarkBlock;
  /** ISO 8601 timestamp of when the document was fetched */
  fetchedAt: string;
}

// ---------------------------------------------------------------------------
// fetchDocument
// ---------------------------------------------------------------------------

/**
 * Authenticate with Lark and fetch the complete block tree for a document.
 *
 * Performs three sequential API calls:
 *   1. POST /auth/v3/tenant_access_token/internal  (or uses cached token)
 *   2. GET  /docx/v1/documents/{doc_id}             (metadata: title, revision)
 *   3. GET  /docx/v1/documents/{doc_id}/blocks      (all blocks, paginated)
 *
 * If the token is expired mid-flight (auth error on step 2 or 3), the cache
 * is evicted and the entire operation is retried once.
 *
 * @param docId  - Lark document token (e.g. "doxcnABCDEF1234567890")
 * @param config - Lark credentials and base URL from AppConfig
 * @returns Fully populated FetchedDocument
 * @throws {LarkApiError}     on API errors (invalid token, not found, etc.)
 * @throws {LarkNetworkError} on network failures
 */
export async function fetchDocument(
  docId: string,
  config: LarkConfig,
): Promise<FetchedDocument> {
  return fetchWithRetry(docId, config, false);
}

async function fetchWithRetry(
  docId: string,
  config: LarkConfig,
  isRetry: boolean,
): Promise<FetchedDocument> {
  const token = await getAccessToken(config.appId, config.appSecret, config.baseUrl);

  let meta: DocumentMeta;
  try {
    meta = await fetchDocumentMeta(docId, token, config.baseUrl);
  } catch (err) {
    if (err instanceof LarkApiError && err.isAuthError() && !isRetry) {
      evictTokenCache(config.appId, config.baseUrl);
      return fetchWithRetry(docId, config, true);
    }
    throw err;
  }

  let blockResult: FetchBlocksResult;
  try {
    blockResult = await fetchAllBlocks(docId, token, config.baseUrl);
  } catch (err) {
    if (err instanceof LarkApiError && err.isAuthError() && !isRetry) {
      evictTokenCache(config.appId, config.baseUrl);
      return fetchWithRetry(docId, config, true);
    }
    throw err;
  }

  const rootBlock = findRootBlock(blockResult.blocks, blockResult.blockMap);

  return {
    title: meta.title,
    documentId: meta.documentId,
    revisionId: meta.revisionId,
    blocks: blockResult.blocks,
    blockMap: blockResult.blockMap,
    rootBlock,
    fetchedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// downloadImage
// ---------------------------------------------------------------------------

/**
 * Download a single image/media file from Lark's CDN using an authenticated request.
 *
 * The token is obtained from the cache (or refreshed if expired).
 *
 * @param fileToken - Lark file token from a `LarkImageBlock`
 * @param config    - Lark credentials and base URL
 */
export async function downloadImage(
  fileToken: string,
  config: LarkConfig,
): Promise<DownloadedMedia> {
  const token = await getAccessToken(config.appId, config.appSecret, config.baseUrl);
  try {
    return await downloadMedia(fileToken, token, config.baseUrl);
  } catch (err) {
    if (err instanceof LarkApiError && err.isAuthError()) {
      evictTokenCache(config.appId, config.baseUrl);
      const freshToken = await getAccessToken(config.appId, config.appSecret, config.baseUrl);
      return downloadMedia(fileToken, freshToken, config.baseUrl);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// evictAuthCache — for tests and forced token refresh
// ---------------------------------------------------------------------------

export function evictAuthCache(config: LarkConfig): void {
  evictTokenCache(config.appId, config.baseUrl);
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Find the root Page block (block_type = 1) in a flat block list.
 * Falls back to the first block in the list if no Page block is found
 * (defensive — should never happen for valid documents).
 */
function findRootBlock(
  blocks: LarkBlock[],
  blockMap: Map<string, LarkBlock>,
): LarkBlock {
  // The page block's ID matches the document ID — it appears first in the list
  const pageBlock = blocks.find((b) => b.block_type === 1);
  if (pageBlock !== undefined) {
    return pageBlock;
  }

  // Fallback: find any block that is not referenced as a child of another block
  const childIds = new Set<string>();
  for (const block of blocks) {
    for (const childId of block.children ?? []) {
      childIds.add(childId);
    }
  }
  const root = blocks.find((b) => !childIds.has(b.block_id));
  if (root !== undefined) return root;

  // Last resort
  const first = blockMap.values().next().value;
  if (first !== undefined) return first;

  throw new Error('fetchDocument: document contains no blocks');
}
