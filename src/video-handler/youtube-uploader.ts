// =============================================================================
// video-handler/youtube-uploader.ts — YouTube Data API v3 uploader
// =============================================================================
// Uploads a video buffer to YouTube as a **private** video using the
// YouTube Data API v3 resumable upload protocol.
//
// Authentication:
//   OAuth 2.0 with a long-lived refresh token (offline access).
//   The refresh token is exchanged for a short-lived access token on each
//   process run; the access token is cached in memory for the process lifetime.
//
//   One-time setup (get a refresh token):
//     1. Create a project at https://console.cloud.google.com/
//     2. Enable "YouTube Data API v3"
//     3. Create OAuth 2.0 Desktop credentials
//     4. Visit https://developers.google.com/oauthplayground
//        - Set scope: https://www.googleapis.com/auth/youtube.upload
//        - Exchange for tokens → copy `refresh_token`
//
// Upload protocol (resumable — supports large files):
//   Step 1  POST /upload/youtube/v3/videos?uploadType=resumable&part=snippet,status
//           Body: JSON metadata  →  Location: <upload-session-url>
//   Step 2  PUT  <upload-session-url>
//           Body: raw video bytes  →  { id, ... }
//
// Video title:
//   Passed in from the caller.  The orchestrator derives it from:
//     • The Lark video block caption (first priority)
//     • "{documentTitle} — Video {n}" (fallback)
//   This ensures every uploaded video has a meaningful, human-readable title
//   rather than a random hash or token string.
//
// Privacy:
//   All uploads use `privacyStatus: "unlisted"` — visible to anyone with the
//   direct link but not surfaced in YouTube search or the channel page.
//   This is the right default for embedded blog-post videos.
//
// Rate limits:
//   YouTube Data API has a daily quota of 10,000 units.
//   A video upload costs 1,600 units.
//   At that rate, ~6 uploads/day are possible on the free quota.
//   Consider requesting a quota increase if your documents contain many videos.
//
// YouTube Data API reference:
//   https://developers.google.com/youtube/v3/docs/videos/insert
// =============================================================================

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const YOUTUBE_UPLOAD_URL =
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';

// ---------------------------------------------------------------------------
// Access-token cache — one entry per (clientId, refreshToken) pair
// ---------------------------------------------------------------------------

interface TokenEntry {
  accessToken: string;
  expiresAt: number; // Unix ms
}

const tokenCache = new Map<string, TokenEntry>();

// Refresh 5 minutes before expiry
const REFRESH_THRESHOLD_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export class YouTubeNotConfiguredError extends Error {
  constructor() {
    super(
      'YouTube credentials are not configured.\n' +
        '  Set YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, and YOUTUBE_REFRESH_TOKEN\n' +
        '  in your .env file to enable video re-hosting.\n' +
        '  See the YOUTUBE section in .env.example for setup instructions.',
    );
    this.name = 'YouTubeNotConfiguredError';
  }
}

export class YouTubeUploadError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(`YouTube upload failed (HTTP ${status}): ${message}`);
    this.name = 'YouTubeUploadError';
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface YouTubeCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/**
 * Upload a video buffer to YouTube as a private video.
 *
 * @param buffer      - Raw video binary (any format YouTube accepts: mp4, mov, webm, avi…)
 * @param mimeType    - MIME type of the video, e.g. "video/mp4"
 * @param title       - Human-readable title for the YouTube video (e.g. "My Post — Video 1")
 * @param description - Optional description shown on the YouTube video page
 * @param credentials - YouTube OAuth2 credentials
 * @returns YouTube embed URL: `https://www.youtube.com/embed/{videoId}`
 * @throws {YouTubeUploadError}   on API errors
 * @throws {Error}                on network failures
 */
/**
 * Maximum video size this tool will buffer in memory before uploading.
 *
 * The resumable upload protocol supports arbitrarily large files, but this
 * implementation downloads the entire video into a Node.js Buffer before
 * sending it.  Buffering very large files exhausts heap memory.
 *
 * 500 MiB is a conservative ceiling that covers most screen-recording /
 * demo videos while preventing OOM crashes on typical development machines.
 * Raise this constant (or implement a streaming upload) if you regularly
 * upload longer recordings.
 */
const MAX_VIDEO_BYTES = 500 * 1024 * 1024; // 500 MiB

export async function uploadToYouTube(
  buffer: Buffer,
  mimeType: string,
  title: string,
  description: string,
  credentials: YouTubeCredentials,
): Promise<string> {
  if (buffer.length > MAX_VIDEO_BYTES) {
    const sizeMiB = (buffer.length / 1024 / 1024).toFixed(0);
    throw new YouTubeUploadError(
      `Video "${title}" is ${sizeMiB} MiB, which exceeds the 500 MiB in-memory upload limit.\n` +
        `  This tool buffers the entire video before uploading; very large files will exhaust heap memory.\n` +
        `  Options:\n` +
        `    • Compress or trim the recording before publishing\n` +
        `    • Upload the video directly to YouTube and embed the URL in your Lark document\n` +
        `    • Use --skip-videos to omit video processing for this run`,
      413,
    );
  }

  const accessToken = await getAccessToken(credentials);

  // ── Step 1: Initiate resumable upload session ──────────────────────────
  const metadata = buildVideoMetadata(title, description);

  let initResponse: Response;
  try {
    initResponse = await fetch(YOUTUBE_UPLOAD_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(buffer.length),
      },
      body: JSON.stringify(metadata),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`YouTube upload initiation failed (network error): ${message}`);
  }

  if (!initResponse.ok) {
    const errorText = await initResponse.text().catch(() => '');
    throw new YouTubeUploadError(
      `Upload initiation rejected: ${errorText}`,
      initResponse.status,
    );
  }

  const uploadUrl = initResponse.headers.get('Location');
  if (uploadUrl === null) {
    throw new YouTubeUploadError(
      'YouTube did not return an upload URL in the Location header',
      initResponse.status,
    );
  }

  // ── Step 2: Upload the video binary ────────────────────────────────────
  let uploadResponse: Response;
  try {
    uploadResponse = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
        'Content-Length': String(buffer.length),
      },
      body: buffer,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`YouTube video upload failed (network error): ${message}`);
  }

  if (!uploadResponse.ok) {
    const errorText = await uploadResponse.text().catch(() => '');
    throw new YouTubeUploadError(
      `Video upload rejected: ${errorText}`,
      uploadResponse.status,
    );
  }

  // ── Step 3: Extract video ID from response ─────────────────────────────
  let responseBody: { id?: string };
  try {
    responseBody = (await uploadResponse.json()) as { id?: string };
  } catch {
    throw new YouTubeUploadError(
      'YouTube returned an unparseable response after upload',
      uploadResponse.status,
    );
  }

  const videoId = responseBody.id;
  if (videoId === undefined || videoId === '') {
    throw new YouTubeUploadError(
      'YouTube upload response did not include a video ID',
      uploadResponse.status,
    );
  }

  return `https://www.youtube.com/embed/${videoId}`;
}

// ---------------------------------------------------------------------------
// OAuth2 token management
// ---------------------------------------------------------------------------

/**
 * Obtain a valid access token, using the in-memory cache when possible.
 * Automatically exchanges the refresh token when the cached token is
 * within REFRESH_THRESHOLD_MS of expiry.
 */
async function getAccessToken(credentials: YouTubeCredentials): Promise<string> {
  const cacheKey = `${credentials.clientId}::${credentials.refreshToken.slice(-8)}`;
  const cached = tokenCache.get(cacheKey);

  if (cached !== undefined && Date.now() < cached.expiresAt - REFRESH_THRESHOLD_MS) {
    return cached.accessToken;
  }

  let response: Response;
  try {
    response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        refresh_token: credentials.refreshToken,
        grant_type: 'refresh_token',
      }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`YouTube OAuth2 token refresh failed (network error): ${message}`);
  }

  interface TokenResponse {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  }

  let body: TokenResponse;
  try {
    body = (await response.json()) as TokenResponse;
  } catch {
    throw new YouTubeUploadError(
      `Failed to parse token refresh response (HTTP ${response.status})`,
      response.status,
    );
  }

  if (!response.ok || body.access_token === undefined) {
    const detail = body.error_description ?? body.error ?? `HTTP ${response.status}`;
    throw new YouTubeUploadError(
      `OAuth2 token refresh failed: ${detail}\n` +
        `  Ensure YOUTUBE_REFRESH_TOKEN is valid and the YouTube Data API v3 is enabled.`,
      response.status,
    );
  }

  const entry: TokenEntry = {
    accessToken: body.access_token,
    // expires_in is in seconds; default to 1 hour if absent
    expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
  };
  tokenCache.set(cacheKey, entry);

  return entry.accessToken;
}

// ---------------------------------------------------------------------------
// Metadata builder
// ---------------------------------------------------------------------------

/**
 * Build the YouTube video metadata object for the upload request.
 * Videos are uploaded as "unlisted" — visible to anyone with the direct link
 * but not surfaced in search results or the channel page.
 */
function buildVideoMetadata(title: string, description: string) {
  return {
    snippet: {
      title: sanitiseYouTubeTitle(title),
      description,
      // Category 22 = People & Blogs (generic, appropriate for blog-post videos)
      categoryId: '22',
      tags: [],
    },
    status: {
      privacyStatus: 'unlisted',
      selfDeclaredMadeForKids: false,
    },
  };
}

/**
 * Sanitise a title for YouTube's requirements:
 *   - Max 100 characters
 *   - No angle brackets (< >) — YouTube rejects them
 *   - Must not be empty
 */
function sanitiseYouTubeTitle(raw: string): string {
  let title = raw
    .replace(/[<>]/g, '')   // YouTube rejects < and >
    .trim()
    .slice(0, 100);          // YouTube hard limit

  return title || 'Untitled Video';
}
