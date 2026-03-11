// =============================================================================
// image-handler/imgur-uploader.ts — Imgur image uploader
// =============================================================================
// Imgur supports anonymous uploads using a registered client_id in the
// Authorization header. You must register your own application at
// https://api.imgur.com/oauth2/addclient and set IMGUR_CLIENT_ID in .env.
//
// Endpoint:
//   POST https://api.imgur.com/3/image
//   Headers:
//     Authorization: Client-ID <client_id>
//     Content-Type:  <mime-type>   (binary upload)
//
// Rate limits (anonymous):
//   50 uploads per hour per IP address
//   1,250 uploads per day per IP address
//
// Imgur API docs: https://apidocs.imgur.com/#c85c9dfc-7487-4de2-9ecd-66f727cf3139
// =============================================================================

const IMGUR_UPLOAD_URL = 'https://api.imgur.com/3/image';

interface ImgurSuccessResponse {
  data: {
    id: string;
    link: string;
    type: string;
    width: number;
    height: number;
    size: number;
  };
  success: true;
  status: 200;
}

interface ImgurErrorResponse {
  data: {
    error: string;
    request: string;
    method: string;
  };
  success: false;
  status: number;
}

type ImgurResponse = ImgurSuccessResponse | ImgurErrorResponse;

export class ImgurUploadError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ImgurUploadError';
    this.status = status;
  }
}

export class ImgurNotConfiguredError extends Error {
  constructor() {
    super(
      'IMGUR_CLIENT_ID is not set.\n' +
        '  Register a free application at https://api.imgur.com/oauth2/addclient\n' +
        '  (choose "OAuth 2 authorization without a callback URL") then add\n' +
        '  IMGUR_CLIENT_ID=<your-client-id> to your .env file.\n' +
        '  Alternatively, run with --skip-images to skip image re-hosting.',
    );
    this.name = 'ImgurNotConfiguredError';
  }
}

/**
 * Upload a raw image buffer to Imgur and return the public URL.
 *
 * Requires IMGUR_CLIENT_ID to be set in the environment.
 *
 * Uses the base64 upload variant (image sent as a base64 string inside
 * a `application/x-www-form-urlencoded` form body). This is the most
 * reliable approach for anonymous uploads — raw binary upload requires
 * the authenticated endpoint.
 *
 * @param buffer   - Raw binary image data
 * @param mimeType - MIME type of the image, e.g. "image/png" (informational only)
 * @returns Permanent public URL of the uploaded image
 * @throws {ImgurNotConfiguredError} when IMGUR_CLIENT_ID is not set
 * @throws {ImgurUploadError}        when Imgur rejects the upload
 * @throws {Error}                   on network or parse failures
 */
export async function uploadToImgur(buffer: Buffer, _mimeType: string): Promise<string> {
  // Read at call time so that loadDotenv() has already populated process.env.
  const clientId = process.env['IMGUR_CLIENT_ID'];
  if (!clientId) {
    throw new ImgurNotConfiguredError();
  }

  // Encode the image as base64 and send it as a form field.
  // Imgur auto-detects the image format from the data — the mime type
  // does not need to be sent separately for this upload variant.
  const base64Image = buffer.toString('base64');
  const formBody = new URLSearchParams({ image: base64Image, type: 'base64' });

  let response: Response;
  try {
    response = await fetch(IMGUR_UPLOAD_URL, {
      method: 'POST',
      headers: {
        Authorization: `Client-ID ${clientId}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: formBody.toString(),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Imgur upload failed (network error): ${message}`);
  }

  let body: ImgurResponse;
  try {
    body = (await response.json()) as ImgurResponse;
  } catch {
    throw new ImgurUploadError(
      `Imgur returned an unparseable response (HTTP ${response.status})`,
      response.status,
    );
  }

  if (!body.success) {
    const errorBody = body as ImgurErrorResponse;
    throw new ImgurUploadError(
      `Imgur rejected the upload: ${errorBody.data.error} (HTTP ${body.status})`,
      body.status,
    );
  }

  return (body as ImgurSuccessResponse).data.link;
}
