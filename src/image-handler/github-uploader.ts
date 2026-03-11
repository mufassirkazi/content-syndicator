// =============================================================================
// image-handler/github-uploader.ts — GitHub Contents API image uploader
// =============================================================================
// Uploads image buffers to a GitHub repository using the Contents API
// (PUT /repos/{owner}/{repo}/contents/{path}).  The resulting raw URL
// (raw.githubusercontent.com) is permanent, CDN-delivered, and publicly
// accessible without any authentication — ideal for blog post images.
//
// File naming:
//   Files are stored as "{sha256[:16]}.{ext}" — a content-hash prefix
//   that is collision-resistant, deterministic (same image → same path),
//   and does not leak the original Lark token.
//
// Idempotency:
//   If the file already exists (GitHub returns HTTP 422), we reconstruct
//   the raw URL from the known path instead of failing.  This means repeated
//   runs never re-upload the same binary.
//
// Configuration (via AppConfig.githubAssets):
//   GITHUB_TOKEN         — Personal Access Token with `Contents: write`
//   GITHUB_REPO          — "owner/repo" (e.g. "acme/blog-assets")
//   GITHUB_ASSETS_BRANCH — branch to commit to (default: "main")
//   GITHUB_ASSETS_PATH   — directory path inside the repo (default: "assets/images")
//
// GitHub Contents API reference:
//   https://docs.github.com/en/rest/repos/contents#create-or-update-file-contents
// =============================================================================

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Config type (mirrors AppConfig.githubAssets)
// ---------------------------------------------------------------------------

export interface GitHubAssetsConfig {
  /** GitHub PAT with `Contents: write` permission */
  token: string;
  /** "owner/repo" string, e.g. "acme/blog-assets" */
  repo: string;
  /** Branch to commit files to. Default: "main" */
  branch: string;
  /** Directory path inside the repo. Default: "assets/images" */
  assetsPath: string;
}

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export class GitHubUploaderError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(`GitHub uploader failed (HTTP ${status}): ${message}`);
    this.name = 'GitHubUploaderError';
    this.status = status;
  }
}

export class GitHubNotConfiguredError extends Error {
  constructor() {
    super(
      'GitHub Assets are not configured.\n' +
        '  Set GITHUB_TOKEN and GITHUB_REPO in your .env file to enable\n' +
        '  image hosting via GitHub raw URLs.\n' +
        '  Alternatively, set IMGUR_CLIENT_ID to use Imgur, or run with\n' +
        '  --skip-images to skip image re-hosting entirely.',
    );
    this.name = 'GitHubNotConfiguredError';
  }
}

// ---------------------------------------------------------------------------
// MIME type → file extension map
// ---------------------------------------------------------------------------

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/tiff': 'tif',
  'image/avif': 'avif',
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Upload an image buffer to a GitHub repository and return its raw URL.
 *
 * The file is stored at:
 *   {assetsPath}/{sha256[:16]}.{ext}
 *
 * @param buffer    - Raw image binary
 * @param mimeType  - MIME type (e.g. "image/png")
 * @param config    - GitHub Assets configuration
 * @returns Permanent raw.githubusercontent.com URL
 * @throws {GitHubUploaderError} on GitHub API errors
 * @throws {Error}               on network failures
 */
export async function uploadToGitHub(
  buffer: Buffer,
  mimeType: string,
  config: GitHubAssetsConfig,
): Promise<string> {
  const ext = MIME_TO_EXT[mimeType] ?? 'bin';
  const sha = createHash('sha256').update(buffer).digest('hex').slice(0, 16);
  const filename = `${sha}.${ext}`;

  const { repo, branch, assetsPath } = config;
  const filePath = `${assetsPath}/${filename}`.replace(/\/\//g, '/');

  // Raw URL that will be accessible once the file exists
  const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/${filePath}`;

  const apiUrl = `https://api.github.com/repos/${repo}/contents/${encodeURIComponent(filePath).replace(/%2F/g, '/')}`;

  const base64Content = buffer.toString('base64');

  const body = JSON.stringify({
    message: `chore: upload image ${filename}`,
    content: base64Content,
    branch,
  });

  let response: Response;
  try {
    response = await fetch(apiUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'content-syndicator/1.0',
      },
      body,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`GitHub upload failed (network error): ${message}`);
  }

  // 201 = created, 200 = updated (file already existed with different content)
  if (response.status === 201 || response.status === 200) {
    return rawUrl;
  }

  // 422 = Unprocessable Entity.  GitHub returns 422 for multiple reasons:
  //   • File already exists with the same SHA (idempotent — return rawUrl)
  //   • Branch doesn't exist, path is malformed, content too large, etc.
  // We must distinguish the idempotent case by inspecting the error message;
  // blindly returning rawUrl for all 422s would silently report success while
  // the file was never uploaded.
  if (response.status === 422) {
    let errorBody: { message?: string } = {};
    try {
      errorBody = (await response.json()) as { message?: string };
    } catch {
      // ignore parse failure — fall through to throw
    }
    // GitHub's idempotency message for an unchanged SHA contains "sha":
    //   "Invalid request.\n\n\"sha\" wasn't supplied."  (file exists, no SHA given)
    //   or the API accepts the update silently in newer versions.
    // The most reliable signal is that the message mentions "sha" in the
    // context of a content-unchanged conflict.
    const msg = (errorBody.message ?? '').toLowerCase();
    if (msg.includes('sha') || msg.includes('already exists')) {
      // Same content was already committed — the raw URL is valid.
      return rawUrl;
    }
    throw new GitHubUploaderError(
      `GitHub rejected the upload (HTTP 422): ${errorBody.message ?? '(no message)'}`,
      422,
    );
  }

  // Any other non-success status is a real error
  const errorText = await response.text().catch(() => '(no body)');
  throw new GitHubUploaderError(errorText, response.status);
}
