// =============================================================================
// content-syndicator — Configuration Loader
// =============================================================================
// Loads environment variables (via dotenv) and validates them, returning a
// fully-typed AppConfig. Throws a descriptive ConfigError when required
// variables are missing or clearly malformed.
// =============================================================================

import { resolve } from 'node:path';
import type { AppConfig, GitHubAssetsConfig } from './types.js';

// ---------------------------------------------------------------------------
// Custom error class — gives callers a reliable way to catch config errors
// ---------------------------------------------------------------------------

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

// ---------------------------------------------------------------------------
// Dotenv loader — delegates to the `dotenv` package so that quoted values,
// multiline values, and other edge cases are handled correctly.
// ---------------------------------------------------------------------------

function loadDotenv(envPath: string): void {
  try {
    // dotenv is a declared dependency — use the synchronous require() path so
    // we don't need to make loadDotenv (and therefore loadConfig) async.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const dotenv = require('dotenv') as typeof import('dotenv');
    dotenv.config({ path: envPath, override: false });
  } catch {
    // Non-fatal: .env is optional when credentials come from the environment directly
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Return the value of an environment variable, or throw a ConfigError.
 */
function requireEnv(key: string, hint?: string): string {
  const value = process.env[key];
  if (!value || value.trim() === '') {
    const hintText = hint ? `\n  Hint: ${hint}` : '';
    throw new ConfigError(
      `Missing required environment variable: ${key}${hintText}\n` +
        `  Copy .env.example to .env and fill in your credentials.`,
    );
  }
  return value.trim();
}

/**
 * Return the value of an optional environment variable, or undefined.
 */
function optionalEnv(key: string): string | undefined {
  const value = process.env[key];
  return value && value.trim() !== '' ? value.trim() : undefined;
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

/**
 * Load and validate the application configuration from environment variables.
 *
 * @param envFile - Path to the .env file. Defaults to `.env` in the CWD.
 *                  Pass `null` to skip .env loading (useful in tests).
 */
export function loadConfig(envFile: string | null = '.env'): AppConfig {
  if (envFile !== null) {
    loadDotenv(resolve(process.cwd(), envFile));
  }

  // ── LarkSuite (always required) ──────────────────────────────────────────
  const larkAppId = requireEnv(
    'LARK_APP_ID',
    'Create a custom app at https://open.larksuite.com/app and copy the App ID.',
  );
  const larkAppSecret = requireEnv(
    'LARK_APP_SECRET',
    'Found in your Lark app credentials page alongside the App ID.',
  );
  const larkBaseUrl =
    optionalEnv('LARK_BASE_URL') ?? 'https://open.larksuite.com/open-apis';

  // Validate base URL format
  try {
    new URL(larkBaseUrl);
  } catch {
    throw new ConfigError(
      `LARK_BASE_URL is not a valid URL: "${larkBaseUrl}"\n` +
        `  Use "https://open.larksuite.com/open-apis" (global) or ` +
        `"https://open.feishu.cn/open-apis" (China).`,
    );
  }

  // ── Medium (optional) ────────────────────────────────────────────────────
  const mediumToken = optionalEnv('MEDIUM_INTEGRATION_TOKEN');
  const mediumAuthorId = optionalEnv('MEDIUM_AUTHOR_ID');
  const mediumConfig =
    mediumToken !== undefined
      ? {
          integrationToken: mediumToken,
          ...(mediumAuthorId !== undefined ? { authorId: mediumAuthorId } : {}),
        }
      : undefined;

  // ── Hashnode (optional) ──────────────────────────────────────────────────
  const hashnodeToken = optionalEnv('HASHNODE_ACCESS_TOKEN');
  const hashnodePubId = optionalEnv('HASHNODE_PUBLICATION_ID');

  let hashnodeConfig: AppConfig['hashnode'];
  if (hashnodeToken !== undefined && hashnodePubId !== undefined) {
    hashnodeConfig = { accessToken: hashnodeToken, publicationId: hashnodePubId };
  } else if (hashnodeToken !== undefined && hashnodePubId === undefined) {
    throw new ConfigError(
      `HASHNODE_ACCESS_TOKEN is set but HASHNODE_PUBLICATION_ID is missing.\n` +
        `  Both are required to publish to Hashnode.\n` +
        `  Find your Publication ID in your Hashnode blog dashboard → Settings.`,
    );
  } else if (hashnodeToken === undefined && hashnodePubId !== undefined) {
    throw new ConfigError(
      `HASHNODE_PUBLICATION_ID is set but HASHNODE_ACCESS_TOKEN is missing.\n` +
        `  Both are required to publish to Hashnode.\n` +
        `  Generate a token at https://hashnode.com/settings/developer`,
    );
  }

  // ── Dev.to (optional) ────────────────────────────────────────────────────
  const devtoApiKey = optionalEnv('DEVTO_API_KEY');
  const devtoConfig = devtoApiKey !== undefined ? { apiKey: devtoApiKey } : undefined;

  // ── GitHub Assets (optional — primary image host) ────────────────────────
  const githubToken = optionalEnv('GITHUB_TOKEN');
  const githubRepo = optionalEnv('GITHUB_REPO');

  let githubAssetsConfig: GitHubAssetsConfig | undefined;
  if (githubToken !== undefined && githubRepo !== undefined) {
    githubAssetsConfig = {
      token: githubToken,
      repo: githubRepo,
      branch: optionalEnv('GITHUB_ASSETS_BRANCH') ?? 'main',
      assetsPath: optionalEnv('GITHUB_ASSETS_PATH') ?? 'assets/images',
    };
  } else if (githubToken !== undefined && githubRepo === undefined) {
    throw new ConfigError(
      'GITHUB_TOKEN is set but GITHUB_REPO is missing.\n' +
        '  Set GITHUB_REPO=owner/repo to enable GitHub-hosted image assets.',
    );
  } else if (githubToken === undefined && githubRepo !== undefined) {
    throw new ConfigError(
      'GITHUB_REPO is set but GITHUB_TOKEN is missing.\n' +
        '  Set GITHUB_TOKEN to a PAT with Contents:write permission.',
    );
  }

  // ── YouTube (optional — required only if documents contain video) ─────────
  const youtubeClientId = optionalEnv('YOUTUBE_CLIENT_ID');
  const youtubeClientSecret = optionalEnv('YOUTUBE_CLIENT_SECRET');
  const youtubeRefreshToken = optionalEnv('YOUTUBE_REFRESH_TOKEN');

  let youtubeConfig: AppConfig['youtube'];
  if (youtubeClientId !== undefined || youtubeClientSecret !== undefined || youtubeRefreshToken !== undefined) {
    // All three must be present together
    if (youtubeClientId === undefined) {
      throw new ConfigError('YOUTUBE_CLIENT_SECRET and/or YOUTUBE_REFRESH_TOKEN are set but YOUTUBE_CLIENT_ID is missing.');
    }
    if (youtubeClientSecret === undefined) {
      throw new ConfigError('YOUTUBE_CLIENT_ID and/or YOUTUBE_REFRESH_TOKEN are set but YOUTUBE_CLIENT_SECRET is missing.');
    }
    if (youtubeRefreshToken === undefined) {
      throw new ConfigError('YOUTUBE_CLIENT_ID and/or YOUTUBE_CLIENT_SECRET are set but YOUTUBE_REFRESH_TOKEN is missing.');
    }
    youtubeConfig = {
      clientId: youtubeClientId,
      clientSecret: youtubeClientSecret,
      refreshToken: youtubeRefreshToken,
    };
  }

  // ── Metadata file ────────────────────────────────────────────────────────
  const metadataFilePath =
    optionalEnv('METADATA_FILE_PATH') ?? '.syndication-metadata.json';

  // ── Guard: at least one publishing platform must be configured ───────────
  // (We only enforce this at publish-time, not at config-load-time, so that
  //  `content-syndicator fetch` works without any platform credentials.)

  return {
    lark: {
      appId: larkAppId,
      appSecret: larkAppSecret,
      baseUrl: larkBaseUrl,
    },
    ...(mediumConfig !== undefined ? { medium: mediumConfig } : {}),
    ...(hashnodeConfig !== undefined ? { hashnode: hashnodeConfig } : {}),
    ...(devtoConfig !== undefined ? { devto: devtoConfig } : {}),
    ...(youtubeConfig !== undefined ? { youtube: youtubeConfig } : {}),
    ...(githubAssetsConfig !== undefined ? { githubAssets: githubAssetsConfig } : {}),
    metadataFilePath,
  };
}

/**
 * Assert that at least one platform adapter is configured.
 * Call this from the `publish` and `publish-all` commands before running the pipeline.
 */
export function assertAtLeastOnePlatform(config: AppConfig): void {
  const hasAny =
    config.medium !== undefined ||
    config.hashnode !== undefined ||
    config.devto !== undefined;

  if (!hasAny) {
    throw new ConfigError(
      `No publishing platform is configured.\n` +
        `  Set at least one of the following in your .env file:\n` +
        `    MEDIUM_INTEGRATION_TOKEN\n` +
        `    HASHNODE_ACCESS_TOKEN + HASHNODE_PUBLICATION_ID\n` +
        `    DEVTO_API_KEY`,
    );
  }
}

/**
 * Return a human-readable summary of which platforms are configured.
 * Used by the CLI to display status.
 */
export function getConfiguredPlatforms(config: AppConfig): string[] {
  const platforms: string[] = [];
  if (config.devto) platforms.push('dev.to');
  if (config.hashnode) platforms.push('hashnode');
  if (config.medium) platforms.push('medium');
  return platforms;
}
