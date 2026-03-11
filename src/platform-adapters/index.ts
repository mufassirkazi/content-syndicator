// =============================================================================
// platform-adapters/index.ts — Adapter factory
// =============================================================================
// Returns an array of configured PlatformAdapter instances based on which
// platform API keys are present in AppConfig.
//
// Adapters are only instantiated if their corresponding credentials exist —
// unconfigured platforms are silently omitted, not errors.
//
// To add a new platform:
//   1. Create src/platform-adapters/<name>/index.ts implementing PlatformAdapter
//   2. Add a config check + instantiation below
//   3. Add the env var to .env.example and src/config.ts
// =============================================================================

import type { PlatformAdapter, AppConfig, Platform } from '../types.js';
import { DevtoAdapter } from './devto/index.js';
import { HashnodeAdapter } from './hashnode/index.js';
import { MediumAdapter } from './medium/index.js';

export { DevtoPublishError } from './devto/index.js';
export { HashnodePublishError } from './hashnode/index.js';
export { MediumPublishError } from './medium/index.js';

/**
 * Build and return all platform adapters that are currently configured.
 *
 * @param config - The loaded AppConfig
 * @returns Array of ready-to-use PlatformAdapter instances
 */
export function getAdapters(config: AppConfig): PlatformAdapter[] {
  const adapters: PlatformAdapter[] = [];

  if (config.devto !== undefined) {
    adapters.push(new DevtoAdapter(config.devto.apiKey));
  }

  if (config.hashnode !== undefined) {
    adapters.push(
      new HashnodeAdapter(config.hashnode.accessToken, config.hashnode.publicationId),
    );
  }

  if (config.medium !== undefined) {
    adapters.push(new MediumAdapter(config.medium.integrationToken));
  }

  return adapters;
}

/**
 * Get a single adapter for the specified platform.
 * Throws a descriptive error if that platform is not configured.
 */
export function getAdapter(config: AppConfig, platform: Platform): PlatformAdapter {
  const all = getAdapters(config);
  const adapter = all.find((a) => a.platform === platform);

  if (adapter === undefined) {
    const envVarHints: Record<Platform, string> = {
      devto: 'DEVTO_API_KEY (generate at https://dev.to/settings/extensions)',
      hashnode: 'HASHNODE_ACCESS_TOKEN + HASHNODE_PUBLICATION_ID',
      medium: 'MEDIUM_INTEGRATION_TOKEN',
    };
    throw new Error(
      `Platform "${platform}" is not configured.\n` +
        `  Set ${envVarHints[platform]} in your .env file.`,
    );
  }

  return adapter;
}
