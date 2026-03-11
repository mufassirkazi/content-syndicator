// =============================================================================
// metadata-store/index.ts — JSON-file-backed publishing metadata store
// =============================================================================
// Persists syndication records to a local JSON file so the CLI can:
//   • Skip re-publishing a document that is already live on a platform
//   • Show a history of published posts with the `status` and `list` commands
//
// File format (.syndication-metadata.json):
// {
//   "<docId>": {
//     "docId": "doxcnABCDEF1234",
//     "fetchedAt": "2026-03-07T07:22:25Z",
//     "platforms": {
//       "devto": { "platform": "devto", "postId": "123", "url": "...", "publishedAt": "..." }
//     }
//   }
// }
//
// All reads and writes are synchronous to keep the implementation simple —
// this is a single-user CLI tool and the metadata file is small.
// =============================================================================

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { IMetadataStore, SyndicationRecord, PublishResult, Platform } from '../types.js';

type StoreData = Record<string, SyndicationRecord>;

export class JsonMetadataStore implements IMetadataStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    // Resolve relative paths from CWD so the store is always predictable
    this.filePath = resolve(process.cwd(), filePath);
  }

  // ---------------------------------------------------------------------------
  // IMetadataStore interface
  // ---------------------------------------------------------------------------

  async save(docId: string, result: PublishResult): Promise<void> {
    const data = this.read();
    const existing = data[docId];

    if (existing !== undefined) {
      // Upsert: update the specific platform entry, preserve everything else
      data[docId] = {
        ...existing,
        platforms: {
          ...existing.platforms,
          [result.platform]: result,
        },
      };
    } else {
      // New record
      data[docId] = {
        docId,
        fetchedAt: new Date().toISOString(),
        platforms: {
          [result.platform]: result,
        },
      };
    }

    this.write(data);
  }

  async get(docId: string): Promise<SyndicationRecord | null> {
    const data = this.read();
    return data[docId] ?? null;
  }

  async list(): Promise<SyndicationRecord[]> {
    const data = this.read();
    return Object.values(data).sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt));
  }

  async exists(docId: string, platform: Platform): Promise<boolean> {
    const record = await this.get(docId);
    return record?.platforms[platform] !== undefined;
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private read(): StoreData {
    if (!existsSync(this.filePath)) return {};
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf-8');
    } catch (err) {
      // IO error reading the file — treat as empty and warn
      process.stderr.write(
        `[content-syndicator] WARNING: Could not read metadata file "${this.filePath}": ` +
          `${err instanceof Error ? err.message : String(err)}\n` +
          `  Existing syndication history may be lost on the next write.\n`,
      );
      return {};
    }
    try {
      return JSON.parse(raw) as StoreData;
    } catch {
      // JSON is present but malformed (e.g. truncated write from a previous crash).
      // Warn loudly — silently returning {} here would cause the next save() to
      // overwrite the file with only the new record, discarding all history.
      process.stderr.write(
        `[content-syndicator] WARNING: Metadata file "${this.filePath}" contains invalid JSON and cannot be parsed.\n` +
          `  Existing syndication records will NOT be modified until the file is fixed or removed.\n` +
          `  To start fresh, delete the file manually: rm "${this.filePath}"\n`,
      );
      // Return the corrupted data wrapped in an object so the caller can still
      // read existing data for the `status` and `list` commands — but throw on
      // write attempts by keeping the stale data that will fail JSON.parse.
      // Safest approach: throw so the caller surfaces the problem immediately.
      throw new Error(
        `Metadata file is corrupted (invalid JSON): ${this.filePath}\n` +
          `  Delete or repair the file before running this command again.`,
      );
    }
  }

  /**
   * Write `data` atomically using a write-to-temp-then-rename pattern.
   *
   * `writeFileSync` is not atomic: a crash or signal during the write leaves
   * a partially-written file that fails JSON.parse on the next read.  Writing
   * to a `.tmp` sibling first and then renaming (which is atomic on POSIX
   * filesystems) ensures the live file is never in a partial state.
   */
  private write(data: StoreData): void {
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
    renameSync(tmpPath, this.filePath);
  }
}

/**
 * Create a JsonMetadataStore using the path from AppConfig.
 */
export function createMetadataStore(filePath: string): IMetadataStore {
  return new JsonMetadataStore(filePath);
}
