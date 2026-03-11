// =============================================================================
// lark-fetcher/meta.ts — Fetch document metadata (title, revision_id)
// =============================================================================
// Lark endpoint:
//   GET /docx/v1/documents/{document_id}
//   Headers: Authorization: Bearer <tenant_access_token>
//
// Response shape (simplified):
//   { code, msg, data: { document: { document_id, revision_id, title } } }
//
// Lark docs:
//   https://open.larksuite.com/document/server-docs/docs/docs/docx-v1/document/get
// =============================================================================

import type { LarkApiResponse, LarkDocumentMeta } from '../types.js';
import { LarkApiError, LarkNetworkError } from './errors.js';

export interface DocumentMeta {
  documentId: string;
  revisionId: number;
  title: string;
}

/**
 * Fetch high-level metadata for a Lark document.
 *
 * @param docId   - The document token (e.g. "doxcnABCDEF1234567890")
 * @param token   - A valid tenant_access_token
 * @param baseUrl - Lark API base URL
 */
export async function fetchDocumentMeta(
  docId: string,
  token: string,
  baseUrl: string,
): Promise<DocumentMeta> {
  const url = `${baseUrl}/docx/v1/documents/${encodeURIComponent(docId)}`;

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
    throw new LarkNetworkError('fetchDocumentMeta', err);
  }

  let body: LarkApiResponse<LarkDocumentMeta>;
  try {
    body = (await response.json()) as LarkApiResponse<LarkDocumentMeta>;
  } catch {
    throw new LarkApiError({
      code: -1,
      larkMessage: `Failed to parse document meta response (HTTP ${response.status})`,
      httpStatus: response.status,
      context: 'fetchDocumentMeta',
    });
  }

  if (body.code !== 0) {
    throw new LarkApiError({
      code: body.code,
      larkMessage: body.msg,
      httpStatus: response.status,
      context: 'fetchDocumentMeta',
    });
  }

  const doc = body.data.document;
  return {
    documentId: doc.document_id,
    revisionId: doc.revision_id,
    title: doc.title,
  };
}
