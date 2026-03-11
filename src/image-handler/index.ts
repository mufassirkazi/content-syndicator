// =============================================================================
// image-handler/index.ts — Public API: processImages()
// =============================================================================
// Orchestrates the three-step image pipeline for every image token found in
// a transformed Lark document:
//
//   1. Download the image from Lark's CDN (authenticated, via lark-fetcher)
//   2. Detect the MIME type from magic bytes (cross-check with Content-Type)
//   3. Upload to a public host and return the URL
//
// Host selection priority:
//   1. GitHub Assets (GITHUB_TOKEN + GITHUB_REPO) → raw.githubusercontent.com
//      Permanent, CDN-delivered, no rate limits for reasonable usage.
//   2. Imgur (IMGUR_CLIENT_ID) → i.imgur.com
//      Anonymous fallback; 50 uploads/hour per IP.
//   3. Neither → throws NoImageHostConfiguredError
//
// Returns an ImageUrlMap (token → public URL) passed to `replaceImageUrls()`
// in the content-transformer to produce the final Markdown.
//
// Design notes:
//   • Images are processed sequentially to avoid rate-limit bursts.
//   • Each image result is recorded individually — a failure on one image
//     does not abort processing of the remaining images.  Failed tokens are
//     warned to stderr and left as `lark-token://` placeholders in the output.
//   • Duplicate tokens are deduplicated — the same image is uploaded once.
// =============================================================================

import type { ImageRef, ImageUrlMap, LarkConfig, GitHubAssetsConfig } from '../types.js';
import { downloadImage } from '../lark-fetcher/index.js';
import { detectMimeType } from '../lark-fetcher/media.js';
import { uploadToGitHub } from './github-uploader.js';
import { uploadToImgur } from './imgur-uploader.js';

// Re-export error types so callers can handle them specifically
export { GitHubUploaderError, GitHubNotConfiguredError } from './github-uploader.js';
export { ImgurUploadError, ImgurNotConfiguredError } from './imgur-uploader.js';

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export class NoImageHostConfiguredError extends Error {
  constructor() {
    super(
      'No image hosting is configured.\n' +
        '  Set GITHUB_TOKEN + GITHUB_REPO (recommended) or IMGUR_CLIENT_ID\n' +
        '  in your .env file to enable image re-hosting.\n' +
        '  Alternatively, run with --skip-images to leave image placeholders intact.',
    );
    this.name = 'NoImageHostConfiguredError';
  }
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export interface ProcessImagesResult {
  /** token → public URL for every successfully re-hosted image */
  urlMap: ImageUrlMap;
  /** Tokens that could not be processed (download or upload failed) */
  failures: Array<{ token: string; altText: string; error: string }>;
}

// ---------------------------------------------------------------------------
// processImages()
// ---------------------------------------------------------------------------

/**
 * Download all images referenced in a transformed document from Lark's CDN
 * and re-host them on a public image store, returning a map of token → public URL.
 *
 * Images that fail to download or upload are recorded in `failures` and
 * their placeholders are left intact in the Markdown.
 *
 * @param imageRefs    - The `imageRefs` array from a `TransformedDocument`
 * @param larkConfig   - Lark app credentials for authenticated downloads
 * @param githubConfig - Optional GitHub Assets config (takes priority over Imgur)
 * @param onProgress   - Optional callback called after each image is processed
 */
export async function processImages(
  imageRefs: ImageRef[],
  larkConfig: LarkConfig,
  githubConfig?: GitHubAssetsConfig,
  onProgress?: (done: number, total: number, token: string, ok: boolean) => void,
): Promise<ProcessImagesResult> {
  const urlMap: ImageUrlMap = {};
  const failures: ProcessImagesResult['failures'] = [];

  // Validate that at least one host is configured before touching any images
  const hasGitHub = githubConfig !== undefined;
  const hasImgur = Boolean(process.env['IMGUR_CLIENT_ID']);

  if (!hasGitHub && !hasImgur) {
    throw new NoImageHostConfiguredError();
  }

  // Deduplicate: only process each token once
  const seen = new Set<string>();
  const unique = imageRefs.filter((ref) => {
    if (seen.has(ref.token)) return false;
    seen.add(ref.token);
    return true;
  });

  const total = unique.length;

  for (let i = 0; i < unique.length; i++) {
    const ref = unique[i]!;

    try {
      // ── Step 1: Download from Lark ─────────────────────────────────────
      const media = await downloadImage(ref.token, larkConfig);

      // ── Step 2: Cross-check MIME type ──────────────────────────────────
      // Prefer magic-byte detection over the Content-Type header, which can
      // be unreliable for some Lark-hosted files.
      const mimeType = detectMimeType(media.buffer, media.mimeType);

      // ── Step 3: Upload to the configured host ──────────────────────────
      let publicUrl: string;
      if (hasGitHub) {
        publicUrl = await uploadToGitHub(media.buffer, mimeType, githubConfig!);
      } else {
        publicUrl = await uploadToImgur(media.buffer, mimeType);
      }

      urlMap[ref.token] = publicUrl;
      onProgress?.(i + 1, total, ref.token, true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push({ token: ref.token, altText: ref.altText, error: message });
      onProgress?.(i + 1, total, ref.token, false);
    }
  }

  return { urlMap, failures };
}
