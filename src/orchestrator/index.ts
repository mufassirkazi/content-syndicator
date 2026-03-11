// =============================================================================
// orchestrator/index.ts — End-to-end publish pipeline
// =============================================================================
// Wires all phases together into a single reusable function so both the
// `publish` and `publish-all` CLI commands can share the same logic.
//
// Pipeline:
//   1. fetchDocument()    — Lark API → block tree
//   2. transform()        — block tree → Markdown + imageRefs
//   3. processImages()    — download from Lark + upload to Imgur (optional)
//   4. replaceImageUrls() — substitute placeholders with public URLs
//   5. adapter.publish()  — send to platform API
//   6. store.save()       — persist result to metadata JSON
// =============================================================================

import type { AppConfig, Platform, PostPayload, PublishResult } from '../types.js';
import { fetchDocument, LarkApiError } from '../lark-fetcher/index.js';
import { transform, replaceImageUrls, replaceVideoUrls } from '../content-transformer/index.js';
import { processImages, NoImageHostConfiguredError } from '../image-handler/index.js';
import { processVideos, YouTubeNotConfiguredError } from '../video-handler/index.js';
import { getAdapter } from '../platform-adapters/index.js';
import { createMetadataStore } from '../metadata-store/index.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PublishOptions {
  docId: string;
  platform: Platform;
  tags?: string[];
  canonicalUrl?: string;
  coverImageUrl?: string;
  /** Publish as draft instead of live. Default: true */
  draft?: boolean;
  /** Re-publish even if a record already exists. Default: false */
  force?: boolean;
  /** Skip image re-hosting (leave lark-token:// placeholders). Default: false */
  skipImages?: boolean;
  /** Skip video upload to YouTube (leave lark-video:// placeholders). Default: false */
  skipVideos?: boolean;
}

export interface PublishPipelineResult {
  title: string;
  result: PublishResult;
  /** True if the publish was skipped because a record already existed */
  skipped: boolean;
  /** Existing record URL when skipped=true */
  existingUrl?: string;
}

/** Minimal progress reporter — called at each pipeline step */
export interface PipelineReporter {
  onStep(message: string): void;
  onImageProgress(done: number, total: number, ok: boolean): void;
  onVideoProgress(done: number, total: number, ok: boolean): void;
  onWarn(message: string): void;
}

// ---------------------------------------------------------------------------
// runPublishPipeline
// ---------------------------------------------------------------------------

/**
 * Execute the full fetch → transform → images → publish pipeline for a
 * single document + platform combination.
 *
 * @param config   - Application config (Lark + platform credentials)
 * @param options  - Publish options (doc ID, platform, tags, etc.)
 * @param reporter - Progress callbacks for the CLI to display output
 */
export async function runPublishPipeline(
  config: AppConfig,
  options: PublishOptions,
  reporter: PipelineReporter,
): Promise<PublishPipelineResult> {
  const store = createMetadataStore(config.metadataFilePath);
  const adapter = getAdapter(config, options.platform);

  // ── Idempotency check ───────────────────────────────────────────────────
  if (!options.force) {
    const alreadyPublished = await store.exists(options.docId, options.platform);
    if (alreadyPublished) {
      const record = await store.get(options.docId);
      const existing = record?.platforms[options.platform];
      const base = {
        title: '',
        result: existing!,
        skipped: true as const,
      };
      return existing?.url !== undefined
        ? { ...base, existingUrl: existing.url }
        : base;
    }
  }

  // ── Step 1: Fetch document from Lark ────────────────────────────────────
  reporter.onStep('Fetching document from Lark…');
  let doc;
  try {
    doc = await fetchDocument(options.docId, config.lark);
  } catch (err) {
    if (err instanceof LarkApiError) {
      if (err.isAuthError()) {
        throw new Error(
          `Authentication failed (Lark error ${err.code}).\n` +
            `  Check LARK_APP_ID and LARK_APP_SECRET.`,
        );
      }
      if (err.isNotFoundOrForbidden()) {
        throw new Error(
          `Document "${options.docId}" was not found or is not accessible.\n` +
            `  Verify the document ID and app permissions.`,
        );
      }
    }
    throw err;
  }
  reporter.onStep('✓ Authenticated with Lark');
  reporter.onStep('✓ Document retrieved');

  // ── Step 2: Transform blocks → Markdown ─────────────────────────────────
  const transformed = transform(doc);
  reporter.onStep('✓ Content transformed');

  // ── Step 3: Re-host images ───────────────────────────────────────────────
  let finalMarkdown = transformed.markdown;

  if (transformed.imageRefs.length > 0 && !options.skipImages) {
    reporter.onStep(`\nProcessing ${transformed.imageRefs.length} image(s)…`);
    try {
      const { urlMap, failures } = await processImages(
        transformed.imageRefs,
        config.lark,
        config.githubAssets,
        (done, total, _token, ok) => reporter.onImageProgress(done, total, ok),
      );

      const uploadedCount = Object.keys(urlMap).length;
      if (uploadedCount > 0) {
        const host = config.githubAssets ? 'GitHub' : 'Imgur';
        reporter.onStep(
          `✓ ${uploadedCount}/${transformed.imageRefs.length} image(s) uploaded to ${host}`,
        );
      }

      for (const f of failures) {
        reporter.onWarn(`Image "${f.altText}" (${f.token}): ${f.error}`);
      }

      finalMarkdown = replaceImageUrls(finalMarkdown, urlMap);
    } catch (err) {
      if (err instanceof NoImageHostConfiguredError) {
        reporter.onWarn(`Skipping image re-hosting: ${err.message}`);
      } else {
        throw err;
      }
    }
  } else if (transformed.imageRefs.length > 0 && options.skipImages) {
    reporter.onStep('  ℹ️  Skipping image re-hosting (--skip-images)');
  }

  // ── Step 3b: Upload videos to YouTube ────────────────────────────────────
  if (transformed.videoRefs.length > 0 && !options.skipVideos) {
    reporter.onStep(`\nProcessing ${transformed.videoRefs.length} video(s)…`);
    try {
      const { urlMap: videoUrlMap, failures } = await processVideos(
        transformed.videoRefs,
        transformed.title,
        config.lark,
        config.youtube,
        (done, total, _token, ok) => reporter.onVideoProgress(done, total, ok),
      );

      const uploadedCount = Object.keys(videoUrlMap).length;
      if (uploadedCount > 0) {
        reporter.onStep(
          `✓ ${uploadedCount}/${transformed.videoRefs.length} video(s) uploaded to YouTube`,
        );
      }

      for (const f of failures) {
        reporter.onWarn(`Video "${f.title}" (${f.token}): ${f.error}`);
      }

      finalMarkdown = replaceVideoUrls(finalMarkdown, videoUrlMap);
    } catch (err) {
      if (err instanceof YouTubeNotConfiguredError) {
        reporter.onWarn(`Skipping video upload: ${err.message}`);
      } else {
        throw err;
      }
    }
  } else if (transformed.videoRefs.length > 0 && options.skipVideos) {
    reporter.onStep('  ℹ️  Skipping video upload (--skip-videos)');
  }

  // ── Step 4: Build the publish payload ────────────────────────────────────
  const payload: PostPayload = {
    title: transformed.title,
    markdown: finalMarkdown,
    ...(options.tags !== undefined && options.tags.length > 0 ? { tags: options.tags } : {}),
    ...(options.canonicalUrl !== undefined ? { canonicalUrl: options.canonicalUrl } : {}),
    ...(options.coverImageUrl !== undefined ? { coverImageUrl: options.coverImageUrl } : {}),
    isPublished: options.draft !== true,
  };

  // ── Step 5: Publish to platform ──────────────────────────────────────────
  reporter.onStep(`\nPublishing to ${options.platform}…`);
  const publishResult = await adapter.publish(payload);

  // ── Step 6: Persist metadata ─────────────────────────────────────────────
  await store.save(options.docId, publishResult);

  return {
    title: transformed.title,
    result: publishResult,
    skipped: false,
  };
}
