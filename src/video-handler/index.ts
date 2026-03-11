// =============================================================================
// video-handler/index.ts — Public API: processVideos()
// =============================================================================
// Mirrors the image-handler pattern:
//   For each VideoRef in a transformed document:
//     1. Download the video binary from Lark's CDN (authenticated)
//     2. Upload to YouTube as a private video with a meaningful title
//     3. Return a VideoUrlMap (token → YouTube embed URL)
//
// The embed URLs are then passed to replaceVideoUrls() in the
// content-transformer to substitute the `lark-video://` placeholders.
//
// Title derivation (in priority order):
//   1. Caption text stored in VideoRef.title by the block visitor
//      (from the Lark video block's caption field)
//   2. "{documentTitle} — Video {n}" when the visitor only has "Video N"
//
// Design notes:
//   - Videos are processed sequentially (not in parallel) to avoid
//     YouTube API quota exhaustion.
//   - Each video result is recorded individually; a failure on one video
//     does not abort the rest.
//   - Duplicate tokens are deduplicated — the same video uploaded once.
//   - When YouTube is not configured, the function returns an empty urlMap
//     and records all refs as failures (non-fatal by default).
// =============================================================================

import type { VideoRef, VideoUrlMap, LarkConfig, YoutubeConfig } from '../types.js';
import { downloadImage } from '../lark-fetcher/index.js';
import { uploadToYouTube } from './youtube-uploader.js';

export { YouTubeNotConfiguredError, YouTubeUploadError } from './youtube-uploader.js';

export interface ProcessVideosResult {
  /** token → YouTube embed URL for every successfully uploaded video */
  urlMap: VideoUrlMap;
  /** Tokens that could not be processed (download or upload failed) */
  failures: Array<{ token: string; title: string; error: string }>;
}

/**
 * Download all videos referenced in a transformed document from Lark's CDN
 * and upload them to YouTube as private videos, returning a map of
 * token → YouTube embed URL.
 *
 * @param videoRefs      - The `videoRefs` array from a `TransformedDocument`
 * @param documentTitle  - Title of the Lark document (used in fallback video titles)
 * @param larkConfig     - Lark app credentials for authenticated downloads
 * @param youtubeConfig  - YouTube OAuth2 credentials; pass undefined to skip all videos
 * @param onProgress     - Optional callback called after each video is processed
 */
export async function processVideos(
  videoRefs: VideoRef[],
  documentTitle: string,
  larkConfig: LarkConfig,
  youtubeConfig: YoutubeConfig | undefined,
  onProgress?: (done: number, total: number, token: string, ok: boolean) => void,
): Promise<ProcessVideosResult> {
  const urlMap: VideoUrlMap = {};
  const failures: ProcessVideosResult['failures'] = [];

  if (videoRefs.length === 0) {
    return { urlMap, failures };
  }

  if (youtubeConfig === undefined) {
    // YouTube not configured — record all as failures and return early
    for (const ref of videoRefs) {
      failures.push({
        token: ref.token,
        title: ref.title,
        error:
          'YouTube is not configured. Set YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, and ' +
          'YOUTUBE_REFRESH_TOKEN in your .env file. Video will be left as a placeholder.',
      });
    }
    return { urlMap, failures };
  }

  // Deduplicate: only process each token once
  const seen = new Set<string>();
  const unique = videoRefs.filter((ref) => {
    if (seen.has(ref.token)) return false;
    seen.add(ref.token);
    return true;
  });

  const total = unique.length;

  for (let i = 0; i < unique.length; i++) {
    const ref = unique[i]!;

    // Build a meaningful YouTube title
    // If the block visitor could only produce "Video N", we prefix the doc title.
    const isGenericTitle = /^Video \d+$/i.test(ref.title.trim());
    const youtubeTitle = isGenericTitle
      ? `${documentTitle} — Video ${ref.index}`
      : ref.title;

    const youtubeDescription =
      `Uploaded from Lark document: "${documentTitle}".\n` +
      `This video is private and was uploaded automatically by content-syndicator.`;

    try {
      // ── Step 1: Download from Lark ─────────────────────────────────────
      const media = await downloadImage(ref.token, larkConfig);

      // ── Step 2: Detect MIME type ───────────────────────────────────────
      // Lark may return Content-Type as "application/octet-stream" for videos;
      // detect from magic bytes first, fall back to the header value.
      const mimeType = detectVideoMimeType(media.buffer, media.mimeType);

      // ── Step 3: Upload to YouTube ──────────────────────────────────────
      const embedUrl = await uploadToYouTube(
        media.buffer,
        mimeType,
        youtubeTitle,
        youtubeDescription,
        youtubeConfig,
      );

      urlMap[ref.token] = embedUrl;
      onProgress?.(i + 1, total, ref.token, true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push({ token: ref.token, title: youtubeTitle, error: message });
      onProgress?.(i + 1, total, ref.token, false);
    }
  }

  return { urlMap, failures };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Detect the MIME type of a video file from magic bytes.
 * Falls back to the Content-Type header hint if the magic bytes are not
 * recognised, and ultimately to "video/mp4" as a last resort.
 *
 * Supported detection:
 *   MP4 / MOV  — ftyp box at offset 4
 *   WebM       — EBML header 0x1A 0x45 0xDF 0xA3
 *   AVI        — RIFF....AVI  at offsets 0 and 8
 *   MKV        — same EBML header as WebM (returns video/x-matroska)
 */
function detectVideoMimeType(buffer: Buffer, hint: string): string {
  if (buffer.length >= 12) {
    // MP4 / QuickTime — "ftyp" box starts at byte 4
    if (
      buffer[4] === 0x66 &&
      buffer[5] === 0x74 &&
      buffer[6] === 0x79 &&
      buffer[7] === 0x70
    ) {
      // Distinguish MP4 from MOV by the brand in the ftyp box
      const brand = buffer.slice(8, 12).toString('ascii');
      return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
    }

    // WebM / MKV — EBML header
    if (
      buffer[0] === 0x1a &&
      buffer[1] === 0x45 &&
      buffer[2] === 0xdf &&
      buffer[3] === 0xa3
    ) {
      // WebM uses "webm" DocType; MKV uses "matroska".
      // Without parsing the full EBML header we default to webm.
      return 'video/webm';
    }

    // AVI — RIFF header + "AVI " identifier at offset 8
    if (
      buffer[0] === 0x52 && // R
      buffer[1] === 0x49 && // I
      buffer[2] === 0x46 && // F
      buffer[3] === 0x46 && // F
      buffer[8] === 0x41 && // A
      buffer[9] === 0x56 && // V
      buffer[10] === 0x49 && // I
      buffer[11] === 0x20   // (space)
    ) {
      return 'video/avi';
    }
  }

  // If the hint from Lark is a known video MIME type, trust it
  if (hint.startsWith('video/')) return hint;

  // Default: MP4 is by far the most common format for video uploads
  return 'video/mp4';
}
