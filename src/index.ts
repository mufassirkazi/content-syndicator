#!/usr/bin/env node
// =============================================================================
// content-syndicator — CLI Entry Point
// =============================================================================

import { writeFileSync } from 'node:fs';
import { Command, InvalidArgumentError } from 'commander';
import { ConfigError, loadConfig, getConfiguredPlatforms } from './config.js';
import { fetchDocument, LarkApiError, LarkNetworkError } from './lark-fetcher/index.js';
import { summarizeBlockTypes, countVideoBlocks } from './lark-fetcher/blocks.js';
import { transform, replaceImageUrls, replaceVideoUrls } from './content-transformer/index.js';
import { processImages, NoImageHostConfiguredError } from './image-handler/index.js';
import { processVideos } from './video-handler/index.js';
import { runPublishPipeline } from './orchestrator/index.js';
import { createMetadataStore } from './metadata-store/index.js';
import type { Platform } from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VALID_PLATFORMS: Platform[] = ['devto', 'hashnode', 'medium'];

function parsePlatform(value: string): Platform {
  if (!VALID_PLATFORMS.includes(value as Platform)) {
    throw new InvalidArgumentError(
      `"${value}" is not a supported platform.\nChoose one of: ${VALID_PLATFORMS.join(', ')}`,
    );
  }
  return value as Platform;
}

function handleFatalError(err: unknown): never {
  if (err instanceof ConfigError) {
    console.error(`\n⚠️  Configuration error:\n  ${err.message}\n`);
  } else if (err instanceof Error) {
    console.error(`\n❌  Error: ${err.message}\n`);
    if (process.env['DEBUG']) {
      console.error(err.stack);
    }
  } else {
    console.error('\n❌  An unexpected error occurred.\n', err);
  }
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Program definition
// ---------------------------------------------------------------------------

const program = new Command();

program
  .name('content-syndicator')
  .description(
    'Fetch documents from LarkSuite and syndicate them to developer blogging platforms\n' +
      '(Medium, Hashnode, Dev.to)',
  )
  .version('1.0.0', '-v, --version', 'Output the current version')
  .helpOption('-h, --help', 'Display help for a command')
  .addHelpText(
    'after',
    `
Examples:
  $ content-syndicator fetch --doc-id doxcnABCDEF1234567890
  $ content-syndicator publish --doc-id doxcnABCDEF1234567890 --platform devto --draft
  $ content-syndicator publish-all --doc-id doxcnABCDEF1234567890 --tags typescript,nodejs
  $ content-syndicator status --doc-id doxcnABCDEF1234567890
  $ content-syndicator list
`,
  );

// ---------------------------------------------------------------------------
// fetch command
// ---------------------------------------------------------------------------

program
  .command('fetch')
  .description('Fetch a Lark document and save it as a Markdown file')
  .requiredOption('--doc-id <id>', 'Lark document ID (e.g. doxcnABCDEF1234567890)')
  .option('--output <path>', 'Output file path for the Markdown file', './output.md')
  .option('--skip-images', 'Leave image placeholders in Markdown (skip image upload)', false)
  .option('--skip-videos', 'Leave video placeholders in Markdown (skip YouTube upload)', false)
  .action(async (opts: { docId: string; output: string; skipImages: boolean; skipVideos: boolean }) => {
    try {
      const config = loadConfig();

      console.log(`\nFetching document…`);

      // ── Step 1: Authenticate ────────────────────────────────────────────
      // getAccessToken is called internally by fetchDocument and caches the
      // token. We surface auth separately in the output for clarity.
      let doc;
      try {
        doc = await fetchDocument(opts.docId, config.lark);
      } catch (err) {
        if (err instanceof LarkApiError) {
          if (err.isAuthError()) {
            throw new Error(
              `Authentication failed (Lark error ${err.code}).\n` +
                `  Check that LARK_APP_ID and LARK_APP_SECRET are correct and that\n` +
                `  the app has the required permissions:\n` +
                `    • docx:document:readonly\n` +
                `    • drive:drive:readonly`,
            );
          }
          if (err.isNotFoundOrForbidden()) {
            throw new Error(
              `Document "${opts.docId}" was not found or is not accessible.\n` +
                `  Verify the document ID and that your Lark app has been\n` +
                `  granted access to this document.`,
            );
          }
        }
        throw err;
      }

      console.log(`✓ Authenticated with Lark`);
      console.log(`✓ Document retrieved`);

      // ── Step 2: Transform blocks → Markdown ─────────────────────────────
      const transformed = transform(doc);
      console.log(`✓ Content transformed`);

      // ── Step 3: Re-host images ───────────────────────────────────────────
      let finalMarkdown = transformed.markdown;
      // Use transformed.imageRefs.length rather than countImageBlocks() so the
      // summary matches what the block visitor actually detected (which catches
      // both block_type 18 and block_type 27 images via the image-field check).
      const imageCount = transformed.imageRefs.length;

      if (transformed.imageRefs.length > 0 && !opts.skipImages) {
        console.log(`\nProcessing ${transformed.imageRefs.length} image(s)…`);

        try {
          const { urlMap, failures } = await processImages(
            transformed.imageRefs,
            config.lark,
            config.githubAssets,
            (done, total, _token, ok) => {
              const status = ok ? '✓' : '✗';
              process.stdout.write(`  ${status} image ${done}/${total}\r`);
            },
          );

          // Clear the progress line
          process.stdout.write(' '.repeat(30) + '\r');

          const uploadedCount = Object.keys(urlMap).length;
          if (uploadedCount > 0) {
            const host = config.githubAssets ? 'GitHub' : 'Imgur';
            console.log(
              `✓ ${uploadedCount}/${transformed.imageRefs.length} image(s) uploaded to ${host}`,
            );
          }

          // Report any per-image failures — non-fatal, placeholders remain
          if (failures.length > 0) {
            console.error(`\n  ⚠️  ${failures.length} image(s) could not be processed:`);
            for (const f of failures) {
              console.error(`    • ${f.altText} (${f.token}): ${f.error}`);
            }
          }

          // Replace lark-token:// placeholders with real public URLs
          finalMarkdown = replaceImageUrls(finalMarkdown, urlMap);
        } catch (err) {
          if (err instanceof NoImageHostConfiguredError) {
            console.warn(`\n  ⚠️  Skipping image re-hosting: ${err.message}`);
            // Continue with placeholder URLs — document is still usable
          } else {
            throw err;
          }
        }
      } else if (transformed.imageRefs.length > 0 && opts.skipImages) {
        console.log(`  ℹ️  Skipping image re-hosting (--skip-images)`);
      }

      // ── Step 3b: Upload videos to YouTube ────────────────────────────────
      if (transformed.videoRefs.length > 0 && !opts.skipVideos) {
        console.log(`\nProcessing ${transformed.videoRefs.length} video(s)…`);

        const { urlMap: videoUrlMap, failures: videoFailures } = await processVideos(
          transformed.videoRefs,
          transformed.title,
          config.lark,
          config.youtube,
          (done, total, _token, ok) => {
            const status = ok ? '✓' : '✗';
            process.stdout.write(`  ${status} video ${done}/${total}\r`);
          },
        );

        process.stdout.write(' '.repeat(30) + '\r');

        const uploadedCount = Object.keys(videoUrlMap).length;
        if (uploadedCount > 0) {
          console.log(
            `✓ ${uploadedCount}/${transformed.videoRefs.length} video(s) uploaded to YouTube`,
          );
        }

        if (videoFailures.length > 0) {
          console.error(`\n  ⚠️  ${videoFailures.length} video(s) could not be processed:`);
          for (const f of videoFailures) {
            console.error(`    • ${f.title} (${f.token}): ${f.error}`);
          }
        }

        finalMarkdown = replaceVideoUrls(finalMarkdown, videoUrlMap);
      } else if (transformed.videoRefs.length > 0 && opts.skipVideos) {
        console.log(`  ℹ️  Skipping video upload (--skip-videos)`);
      }

      // ── Step 4: Print document summary ──────────────────────────────────
      const blockTypeSummary = summarizeBlockTypes(doc.blocks);
      const videoCount = countVideoBlocks(doc.blocks);

      console.log(``);
      console.log(`  Title     : ${transformed.title}`);
      console.log(`  Blocks    : ${doc.blocks.length}`);
      console.log(`  Images    : ${imageCount}`);
      console.log(`  Videos    : ${videoCount}`);
      console.log(`  Revision  : ${doc.revisionId}`);
      console.log(`  Fetched   : ${doc.fetchedAt}`);

      if (blockTypeSummary.length > 0) {
        console.log(`\n  Block breakdown:`);
        for (const [typeName, count] of blockTypeSummary) {
          const bar = '█'.repeat(Math.min(count, 30));
          console.log(`    ${typeName.padEnd(16)} ${String(count).padStart(4)}  ${bar}`);
        }
      }

      // ── Step 5: Save final Markdown to output file ───────────────────────
      writeFileSync(opts.output, finalMarkdown, 'utf-8');
      console.log(`\n  Saved to  : ${opts.output}`);

      // ── Step 6: Print Markdown preview to stdout ─────────────────────────
      const divider = '─'.repeat(60);
      console.log(`\n${divider}`);
      console.log(finalMarkdown);
      console.log(divider + '\n');
    } catch (err) {
      if (err instanceof LarkNetworkError) {
        console.error(
          `\n❌  Network error: Could not reach the Lark API.\n` +
            `    Check your internet connection and that LARK_BASE_URL is correct.\n` +
            `    Detail: ${err.message}\n`,
        );
        process.exit(1);
      }
      handleFatalError(err);
    }
  });

// ---------------------------------------------------------------------------
// publish command
// ---------------------------------------------------------------------------

program
  .command('publish')
  .description('Publish a Lark document to a specific platform')
  .requiredOption('--doc-id <id>', 'Lark document ID')
  .requiredOption(
    '--platform <name>',
    `Target platform: ${VALID_PLATFORMS.join(' | ')}`,
    parsePlatform,
  )
  .option('--tags <tags>', 'Comma-separated list of tags (e.g. typescript,nodejs)')
  .option('--canonical-url <url>', 'Canonical URL of the original post (for SEO)')
  .option('--cover-image <url>', 'Public URL of the cover image')
  .option('--draft', 'Save as a draft (default; use --no-draft to publish live)', true)
  .option('--force', 'Re-publish even if already published to this platform', false)
  .addHelpText(
    'after',
    `
Examples:
  $ content-syndicator publish --doc-id doxcnXXX --platform devto
  $ content-syndicator publish --doc-id doxcnXXX --platform hashnode --draft
  $ content-syndicator publish --doc-id doxcnXXX --platform medium \\
      --tags typescript,webdev \\
      --canonical-url https://myblog.com/my-post
`,
  )
  .action(
    async (opts: {
      docId: string;
      platform: Platform;
      tags?: string;
      canonicalUrl?: string;
      coverImage?: string;
      draft: boolean;
      force: boolean;
    }) => {
      try {
        const config = loadConfig();

        console.log(`\nPublishing to ${opts.platform}…`);

        const parsedTags = opts.tags ? opts.tags.split(',').map((t) => t.trim()) : undefined;
        const pipelineResult = await runPublishPipeline(
          config,
          {
            docId: opts.docId,
            platform: opts.platform,
            ...(parsedTags !== undefined ? { tags: parsedTags } : {}),
            ...(opts.canonicalUrl !== undefined ? { canonicalUrl: opts.canonicalUrl } : {}),
            ...(opts.coverImage !== undefined ? { coverImageUrl: opts.coverImage } : {}),
            draft: opts.draft,
            force: opts.force,
          },
          {
            onStep: (msg) => console.log(msg),
            onImageProgress: (done, total, ok) => {
              process.stdout.write(`  ${ok ? '✓' : '✗'} image ${done}/${total}\r`);
              if (done === total) process.stdout.write(' '.repeat(30) + '\r');
            },
            onVideoProgress: (done, total, ok) => {
              process.stdout.write(`  ${ok ? '✓' : '✗'} video ${done}/${total}\r`);
              if (done === total) process.stdout.write(' '.repeat(30) + '\r');
            },
            onWarn: (msg) => console.warn(`  ⚠️  ${msg}`),
          },
        );

        if (pipelineResult.skipped) {
          console.log(
            `\n  ℹ️  Already published to ${opts.platform} — skipping.\n` +
              `     Use --force to re-publish.\n` +
              `     URL: ${pipelineResult.existingUrl ?? '(unknown)'}`,
          );
          return;
        }

        const { result } = pipelineResult;
        const mode = opts.draft ? 'draft saved' : 'article published';
        console.log(`\n✓ ${mode.charAt(0).toUpperCase() + mode.slice(1)}`);
        console.log(`  URL: ${result.url}`);
        console.log(`  ID : ${result.postId}`);
        console.log(`  At : ${result.publishedAt}\n`);
      } catch (err) {
        handleFatalError(err);
      }
    },
  );

// ---------------------------------------------------------------------------
// publish-all command
// ---------------------------------------------------------------------------

program
  .command('publish-all')
  .description('Publish a Lark document to all configured platforms')
  .requiredOption('--doc-id <id>', 'Lark document ID')
  .option('--tags <tags>', 'Comma-separated list of tags')
  .option('--canonical-url <url>', 'Canonical URL of the original post')
  .option('--cover-image <url>', 'Public URL of the cover image')
  .option('--draft', 'Save as drafts on all platforms (default; use --no-draft to publish live)', true)
  .option('--force', 'Re-publish even if already published', false)
  .action(
    async (opts: {
      docId: string;
      tags?: string;
      canonicalUrl?: string;
      coverImage?: string;
      draft: boolean;
      force: boolean;
    }) => {
      try {
        const config = loadConfig();
        const configuredPlatforms = getConfiguredPlatforms(config);

        if (configuredPlatforms.length === 0) {
          console.warn(
            '\n  ⚠️  No publishing platforms are configured.\n' +
              '  Set at least one of DEVTO_API_KEY, HASHNODE_ACCESS_TOKEN, or\n' +
              '  MEDIUM_INTEGRATION_TOKEN in your .env file.\n',
          );
          return;
        }

        console.log(`\nPublishing to: ${configuredPlatforms.join(', ')}…`);

        const tags = opts.tags ? opts.tags.split(',').map((t) => t.trim()) : undefined;
        const results: Array<{ platform: string; url: string; skipped: boolean }> = [];

        for (const platformName of configuredPlatforms) {
          // Map "dev.to" display name back to the "devto" Platform key
          const platformKey: Platform =
            platformName === 'dev.to' ? 'devto' : (platformName as Platform);

          console.log(`\n  → ${platformName}`);

          try {
            const pipelineResult = await runPublishPipeline(
              config,
              {
                docId: opts.docId,
                platform: platformKey,
                ...(tags !== undefined ? { tags } : {}),
                ...(opts.canonicalUrl !== undefined ? { canonicalUrl: opts.canonicalUrl } : {}),
                ...(opts.coverImage !== undefined ? { coverImageUrl: opts.coverImage } : {}),
                draft: opts.draft,
                force: opts.force,
              },
              {
                onStep: (msg) => console.log(`     ${msg}`),
                onImageProgress: (done, total, ok) => {
                  process.stdout.write(`     ${ok ? '✓' : '✗'} image ${done}/${total}\r`);
                  if (done === total) process.stdout.write(' '.repeat(40) + '\r');
                },
                onVideoProgress: (done, total, ok) => {
                  process.stdout.write(`     ${ok ? '✓' : '✗'} video ${done}/${total}\r`);
                  if (done === total) process.stdout.write(' '.repeat(40) + '\r');
                },
                onWarn: (msg) => console.warn(`     ⚠️  ${msg}`),
              },
            );

            if (pipelineResult.skipped) {
              console.log(`     ℹ️  Already published (use --force to re-publish)`);
              results.push({ platform: platformName, url: pipelineResult.existingUrl ?? '', skipped: true });
            } else {
              results.push({ platform: platformName, url: pipelineResult.result.url, skipped: false });
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(`     ❌  Failed: ${message}`);
            results.push({ platform: platformName, url: '', skipped: false });
          }
        }

        // ── Summary ──────────────────────────────────────────────────────
        console.log('\n' + '─'.repeat(50));
        console.log('  Results:');
        for (const r of results) {
          if (r.skipped) {
            console.log(`    ${r.platform.padEnd(12)} ℹ️  already published  ${r.url}`);
          } else if (r.url) {
            console.log(`    ${r.platform.padEnd(12)} ✓  ${r.url}`);
          } else {
            console.log(`    ${r.platform.padEnd(12)} ✗  (failed)`);
          }
        }
        console.log('');
      } catch (err) {
        handleFatalError(err);
      }
    },
  );

// ---------------------------------------------------------------------------
// status command
// ---------------------------------------------------------------------------

program
  .command('status')
  .description('Show publishing status for a Lark document')
  .requiredOption('--doc-id <id>', 'Lark document ID')
  .action(async (opts: { docId: string }) => {
    try {
      const config = loadConfig();
      const store = createMetadataStore(config.metadataFilePath);
      const record = await store.get(opts.docId);

      if (record === null) {
        console.log(`\n  Document "${opts.docId}" has not been published yet.\n`);
        return;
      }

      console.log(`\n  Document : ${opts.docId}`);
      console.log(`  Fetched  : ${record.fetchedAt}`);

      const platformEntries = Object.entries(record.platforms);
      if (platformEntries.length === 0) {
        console.log('  (no platforms published)\n');
      } else {
        console.log('\n  Published to:');
        for (const [, result] of platformEntries) {
          console.log(`    ${result.platform.padEnd(12)} ${result.url}`);
          console.log(`    ${''.padEnd(12)} Post ID: ${result.postId}`);
          console.log(`    ${''.padEnd(12)} At:      ${result.publishedAt}`);
        }
        console.log('');
      }
    } catch (err) {
      handleFatalError(err);
    }
  });

// ---------------------------------------------------------------------------
// list command
// ---------------------------------------------------------------------------

program
  .command('list')
  .description('List all documents that have been syndicated')
  .action(async () => {
    try {
      const config = loadConfig();
      const store = createMetadataStore(config.metadataFilePath);
      const records = await store.list();

      if (records.length === 0) {
        console.log('\n  No documents have been syndicated yet.\n');
        return;
      }

      console.log(`\n  ${records.length} document(s) syndicated:\n`);
      for (const record of records) {
        const platformNames = Object.keys(record.platforms).join(', ') || '(none)';
        console.log(`  • ${record.docId}`);
        console.log(`      Fetched   : ${record.fetchedAt}`);
        console.log(`      Platforms : ${platformNames}`);
        for (const [, result] of Object.entries(record.platforms)) {
          console.log(`        ${result.platform.padEnd(12)} ${result.url}`);
        }
      }
      console.log('');
    } catch (err) {
      handleFatalError(err);
    }
  });

// ---------------------------------------------------------------------------
// Parse argv and handle unknown commands gracefully
// ---------------------------------------------------------------------------

program.addHelpCommand('help [command]', 'Display help for a specific command');

program.parseAsync(process.argv).catch(handleFatalError);
