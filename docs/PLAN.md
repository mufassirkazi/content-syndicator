# Implementation Plan — Automated Content Syndication CLI Tool

## Executive Summary

`content-syndicator` is a Node.js/TypeScript CLI tool that fetches developer blog posts authored in **LarkSuite (Feishu/Lark)**, converts them from Lark's block-based document format to clean Markdown/HTML, handles embedded images, and publishes to **Medium**, **Hashnode**, and **Dev.to** via their respective APIs. Publishing metadata (post IDs, URLs, timestamps) is persisted locally in a JSON store. The system is designed as a modular pipeline with swappable platform adapters, making it trivially extensible to new platforms.

---

## Technology Stack

| Concern | Choice | Rationale |
|---|---|---|
| **Language** | TypeScript (strict mode, `NodeNext` module resolution) | Strong typing for complex API payloads, native fetch, ESM modules, excellent ecosystem |
| **CLI framework** | `commander` v12 | Mature, zero-dependency CLI framework, widely used in Node ecosystem |
| **HTTP client** | Native `fetch` (Node 18+) | No extra dependency; sufficient for REST and GraphQL calls |
| **Lark block → Markdown** | Custom recursive transformer | Lark's block schema is proprietary; no existing library covers Docs 2.0 blocks accurately |
| **Markdown → HTML** | `marked` v12 | For Medium (requires HTML); lightweight, well-maintained |
| **Image hosting** | Imgur anonymous upload API | Free, no auth required for uploads, returns permanent public URL, widely accessible |
| **Metadata storage** | Local JSON file | Simple, portable, no database dependency; sufficient for single-user CLI tool |
| **Test framework** | `vitest` | Fast, ESM-native, compatible with TypeScript without extra config |
| **Config management** | `dotenv` + `.env` file | Standard approach; keeps secrets out of code |
| **Package manager** | `npm` with workspaces (single package) | Simplest for a single-package CLI tool |
| **Build tool** | `tsc` (TypeScript compiler) | Direct compilation to ESM; no bundler overhead needed for CLI |
| **GraphQL client (Hashnode)** | Raw `fetch` with JSON body | Avoids Apollo/urql dependency for a single mutation use case |

---

## API Summary Table

| Platform | Auth Method | Base URL | Create Endpoint | Content Format | Image Policy | Canonical URL | Rate Limit |
|---|---|---|---|---|---|---|---|
| **LarkSuite** | App ID + Secret → `tenant_access_token` (Bearer) | `https://open.larksuite.com/open-apis` | `GET /docx/v1/documents/{doc_id}/blocks` | Block JSON | Download via `GET /drive/v1/medias/{file_token}/download` | N/A (source) | 100 req/min per app |
| **Medium** | Integration Token (Bearer) | `https://api.medium.com/v1` | `POST /users/{userId}/posts` | HTML or Markdown | External URL only (no upload API) | `canonicalUrl` field | ~10 req/min |
| **Hashnode** | Personal Access Token (`Authorization` header) | `https://gql.hashnode.com` | GraphQL `publishPost` mutation | Markdown | External URL in Markdown `img` tags | `originalArticleURL` field | ~500 req/hr |
| **Dev.to** | API Key (`api-key` header) | `https://dev.to/api` | `POST /articles` | Markdown + YAML front matter | External URL in `cover_image` front matter | `canonical_url` front matter | 30 req/min, 1000/day |

### Key API Notes

- **LarkSuite images** must be downloaded with auth then re-hosted (they are not public URLs).
- **Medium API** is partially frozen; the `createPost` endpoint still works but Medium has frozen new token issuance for new users. Adapter is built but documented as best-effort.
- **Platform adapters** are independently optional — any adapter is silently skipped if its API key is absent from `.env`.
- **Extending to new platforms** requires only: 1 new adapter file + 1 env var + 1 line in the adapter factory.

---

## Architecture

### High-Level Architecture Diagram

```mermaid
graph TD
    CLI["CLI (commander)"] -->|fetch command| LF["lark-fetcher"]
    CLI -->|publish command| PA["publish-all orchestrator"]
    LF -->|LarkDoc JSON| CT["content-transformer"]
    CT -->|Markdown + image refs| IH["image-handler"]
    IH -->|re-hosted image URLs| NM["normalized-manifest"]
    NM --> MA["medium-adapter"]
    NM --> HA["hashnode-adapter"]
    NM --> DA["devto-adapter"]
    MA -->|publish result| MS["metadata-store"]
    HA -->|publish result| MS
    DA -->|publish result| MS
    MS -->|.syndication-metadata.json| FS["Local Filesystem"]

    subgraph "External Systems"
        LARK["LarkSuite API"]
        IMGUR["Imgur API (image host)"]
        MED["Medium API v1"]
        HN["Hashnode GraphQL API"]
        DEVTO["Dev.to REST API v1"]
    end

    LF <--> LARK
    IH <--> IMGUR
    MA <--> MED
    HA <--> HN
    DA <--> DEVTO
```

### Data Flow Diagram

```mermaid
sequenceDiagram
    participant User
    participant CLI
    participant LarkFetcher
    participant ContentTransformer
    participant ImageHandler
    participant PlatformAdapter
    participant MetadataStore

    User->>CLI: content-syndicator publish --doc-id xyz --platform devto
    CLI->>LarkFetcher: fetchDocument(docId)
    LarkFetcher->>LarkFetcher: getAccessToken(appId, appSecret)
    LarkFetcher-->>CLI: LarkDocumentBlocks[]
    CLI->>ContentTransformer: transform(blocks)
    ContentTransformer-->>CLI: { markdown, title, imageRefs[] }
    CLI->>ImageHandler: processImages(imageRefs, accessToken)
    ImageHandler->>LarkFetcher: downloadImage(fileToken)
    LarkFetcher-->>ImageHandler: Buffer
    ImageHandler->>Imgur: uploadImage(buffer)
    Imgur-->>ImageHandler: publicUrl
    ImageHandler-->>CLI: { originalToken → publicUrl } map
    CLI->>ContentTransformer: replaceImageUrls(markdown, urlMap)
    ContentTransformer-->>CLI: finalMarkdown
    CLI->>PlatformAdapter: publish(postPayload)
    PlatformAdapter-->>CLI: { postId, url, publishedAt }
    CLI->>MetadataStore: save(docId, platform, result)
    MetadataStore-->>CLI: void
    CLI-->>User: ✅ Published to Dev.to: https://dev.to/...
```

### Module Dependency Graph

```mermaid
graph LR
    CLI --> LarkFetcher
    CLI --> ContentTransformer
    CLI --> ImageHandler
    CLI --> MediumAdapter
    CLI --> HashnodeAdapter
    CLI --> DevtoAdapter
    CLI --> MetadataStore
    ImageHandler --> LarkFetcher
    MediumAdapter --> types
    HashnodeAdapter --> types
    DevtoAdapter --> types
    ContentTransformer --> types
    LarkFetcher --> types
    MetadataStore --> types
```

---

## Directory & File Structure

```
content-syndicator/
├── .env.example                        ← Environment variable template
├── .gitignore
├── package.json
├── tsconfig.json
├── README.md
├── docs/
│   └── PLAN.md                         ← This document
├── scripts/
│   └── smoke-test.sh                   ← End-to-end smoke test script
└── src/
    ├── index.ts                        ← CLI entry point (bin)
    ├── types.ts                        ← All shared TypeScript interfaces
    ├── config.ts                       ← dotenv loader + validation
    ├── lark-fetcher/
    │   ├── index.ts                    ← Public API: fetchDocument(), downloadImage()
    │   ├── auth.ts                     ← getAccessToken() via app_id + app_secret
    │   ├── blocks.ts                   ← Paginated block fetcher
    │   └── media.ts                    ← Authenticated image downloader
    ├── content-transformer/
    │   ├── index.ts                    ← Public API: transform(), replaceImageUrls()
    │   ├── block-visitor.ts            ← Recursive Lark block → Markdown converter
    │   ├── inline-formatter.ts         ← Bold, italic, code, link inline formatting
    │   └── table-formatter.ts          ← GFM table renderer
    ├── image-handler/
    │   ├── index.ts                    ← Public API: processImages()
    │   └── imgur-uploader.ts           ← Imgur anonymous upload
    ├── platform-adapters/
    │   ├── index.ts                    ← Adapter factory: getAdapter(platform)
    │   ├── types.ts                    ← PlatformAdapter interface
    │   ├── devto/
    │   │   └── index.ts                ← Dev.to REST adapter
    │   ├── hashnode/
    │   │   └── index.ts                ← Hashnode GraphQL adapter
    │   └── medium/
    │       ├── index.ts                ← Medium REST adapter
    │       └── html-converter.ts       ← Markdown → HTML (via marked)
    ├── metadata-store/
    │   └── index.ts                    ← JSON CRUD: save(), get(), list()
    └── orchestrator/
        └── index.ts                    ← End-to-end pipeline wiring
```

---

## TypeScript Interfaces (`src/types.ts`)

```typescript
// ── Lark API types ──────────────────────────────────────────────────────────

export interface LarkBlock {
  block_id: string;
  block_type: number; // 1=page, 2=text, 3=heading1…9, 22=code, 27=image, etc.
  children?: string[]; // child block IDs
  text?: LarkTextBlock;
  code?: LarkCodeBlock;
  image?: LarkImageBlock;
  table?: LarkTableBlock;
  heading1?: LarkTextBlock;
  heading2?: LarkTextBlock;
  // …heading3–9, bullet, ordered, todo, quote, divider, callout, etc.
  [key: string]: unknown;
}

export interface LarkTextBlock {
  elements: LarkTextElement[];
  style?: { align?: number; folded?: boolean };
}

export interface LarkTextElement {
  text_run?: { content: string; text_element_style?: LarkTextStyle };
  mention_user?: { user_id: string };
  mention_doc?: { token: string; title: string };
  inline_block?: unknown;
}

export interface LarkTextStyle {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  inline_code?: boolean;
  link?: { url: string };
}

export interface LarkCodeBlock {
  language: number; // 1=PlainText, 2=ABAP, ... 49=TypeScript, etc.
  style?: { wrap?: boolean };
}

export interface LarkImageBlock {
  token: string;
  width?: number;
  height?: number;
  caption?: LarkTextBlock;
}

export interface LarkTableBlock {
  cells: string[];
  property: {
    row_size: number;
    column_size: number;
    column_width: number[];
    merge_info: Array<{ row_span: number; col_span: number }>;
  };
}

// ── Transformed content ─────────────────────────────────────────────────────

export interface TransformedDocument {
  title: string;
  markdown: string;
  imageRefs: ImageRef[];       // image tokens found in document
  rawBlocks: LarkBlock[];
}

export interface ImageRef {
  token: string;               // Lark file token
  altText: string;
}

export interface ImageUrlMap {
  [token: string]: string;     // token → public URL after re-hosting
}

// ── Platform adapter types ───────────────────────────────────────────────────

export interface PostPayload {
  title: string;
  markdown: string;            // final markdown with resolved image URLs
  tags?: string[];
  canonicalUrl?: string;
  coverImageUrl?: string;
  isPublished?: boolean;       // false = draft (supported by Dev.to & Hashnode)
}

export interface PublishResult {
  platform: Platform;
  postId: string;
  url: string;
  publishedAt: string;         // ISO 8601
}

export type Platform = 'devto' | 'hashnode' | 'medium';

export interface PlatformAdapter {
  platform: Platform;
  publish(payload: PostPayload): Promise<PublishResult>;
}

// ── Metadata store ───────────────────────────────────────────────────────────

export interface SyndicationRecord {
  docId: string;
  fetchedAt: string;           // ISO 8601
  platforms: {
    [P in Platform]?: PublishResult;
  };
}

export interface MetadataStore {
  save(docId: string, result: PublishResult): Promise<void>;
  get(docId: string): Promise<SyndicationRecord | null>;
  list(): Promise<SyndicationRecord[]>;
}

// ── Config ───────────────────────────────────────────────────────────────────

export interface AppConfig {
  lark: {
    appId: string;
    appSecret: string;
    baseUrl: string;           // 'https://open.larksuite.com/open-apis'
  };
  medium?: {
    integrationToken: string;
    authorId?: string;         // fetched lazily via /v1/me
  };
  hashnode?: {
    accessToken: string;
    publicationId: string;
  };
  devto?: {
    apiKey: string;
  };
  metadataFilePath: string;    // default: '.syndication-metadata.json'
}
```

---

## Configuration Schema (`.env`)

```bash
# ── LarkSuite (required) ─────────────────────────────────────────────────────
LARK_APP_ID=cli_xxxxxxxxxxxxxxxx
LARK_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# For Feishu (China): https://open.feishu.cn/open-apis
# For Lark (Global):  https://open.larksuite.com/open-apis
LARK_BASE_URL=https://open.larksuite.com/open-apis

# ── Medium (optional) ────────────────────────────────────────────────────────
MEDIUM_INTEGRATION_TOKEN=

# ── Hashnode (optional) ──────────────────────────────────────────────────────
HASHNODE_ACCESS_TOKEN=
HASHNODE_PUBLICATION_ID=

# ── Dev.to / Forem (optional) ────────────────────────────────────────────────
DEVTO_API_KEY=

# ── Metadata storage ─────────────────────────────────────────────────────────
METADATA_FILE_PATH=.syndication-metadata.json
```

---

## CLI Interface

```bash
# Fetch and preview a Lark document (save to local .md file)
content-syndicator fetch --doc-id <LARK_DOC_ID> [--output ./post.md]

# Publish to a specific platform
content-syndicator publish --doc-id <LARK_DOC_ID> --platform devto
content-syndicator publish --doc-id <LARK_DOC_ID> --platform hashnode
content-syndicator publish --doc-id <LARK_DOC_ID> --platform medium

# Publish to all configured platforms at once
content-syndicator publish-all --doc-id <LARK_DOC_ID>

# Publish options
content-syndicator publish --doc-id <ID> --platform devto \
  --tags typescript,nodejs \
  --canonical-url https://myblog.com/post \
  --cover-image https://example.com/image.png \
  --draft                  # publish as draft

# View metadata for a document
content-syndicator status --doc-id <LARK_DOC_ID>

# List all syndicated documents
content-syndicator list
```

---

## Implementation Plan (Phased)

### Phase 1: Project Scaffolding & Configuration

**Goal:** Get a working TypeScript CLI project with proper tooling.

**Tasks:**
1. Initialize `package.json` with `"type": "module"`, `"bin"` entry pointing to `dist/index.js`
2. Configure `tsconfig.json` with `"module": "NodeNext"`, `"target": "ES2022"`, `"strict": true`
3. Install dependencies: `commander`, `dotenv`, `marked`
4. Install dev dependencies: `typescript`, `vitest`, `@types/node`
5. Create `src/config.ts` — load and validate `.env` variables; throw descriptive errors for missing required vars
6. Create `src/types.ts` — all shared interfaces (as defined above)
7. Create `src/index.ts` — empty CLI scaffold with commander, register subcommands
8. Add `npm` scripts: `build`, `dev` (ts-node/tsx), `test`, `start`

**Deliverable:** `content-syndicator --help` works and shows available commands.

---

### Phase 2: LarkSuite Document Fetcher

**Goal:** Fetch a complete Lark document's block tree and metadata.

**Tasks:**

1. **`src/lark-fetcher/auth.ts`**
   ```typescript
   // POST /auth/v3/tenant_access_token/internal
   // Body: { app_id, app_secret }
   // Returns: tenant_access_token (valid 2 hours, cache it)
   export async function getAccessToken(appId: string, appSecret: string): Promise<string>
   ```

2. **`src/lark-fetcher/blocks.ts`**
   ```typescript
   // GET /docx/v1/documents/{doc_id}/blocks?page_size=500&page_token=...
   // Paginate through all blocks, flatten into a map keyed by block_id
   export async function fetchAllBlocks(
     docId: string,
     token: string,
     baseUrl: string
   ): Promise<Map<string, LarkBlock>>
   ```

3. **`src/lark-fetcher/media.ts`**
   ```typescript
   // GET /drive/v1/medias/{file_token}/download?extra={"bitablePerm":{"tableId":"","rev":0}}
   // Returns: Buffer (authenticated download)
   export async function downloadMedia(
     fileToken: string,
     token: string,
     baseUrl: string
   ): Promise<Buffer>
   ```

4. **`src/lark-fetcher/index.ts`** — compose the above into a public API

**Lark Block Type Reference (key types to support):**

| Block Type ID | Name | Notes |
|---|---|---|
| 1 | Page | Root block; `children` = ordered list of top-level block IDs |
| 2 | Text/Paragraph | `text.elements[]` with inline styles |
| 3–11 | Heading 1–9 | Same structure as text |
| 12 | Bullet list item | `children` may contain sub-items |
| 13 | Ordered list item | Same |
| 14 | Code block | `code.language` (int enum) |
| 15 | Quote | `children` = quoted content blocks |
| 17 | Divider | Renders as `---` |
| 18 | Image | `image.token` = file token to download |
| 19 | Table | Complex; `table.cells[]` = child block IDs in row-major order |
| 22 | Callout | `children` = content, has emoji/color metadata |

---

### Phase 3: Content Transformer (Lark Blocks → Markdown)

**Goal:** Convert the block map into clean, normalized Markdown.

**Tasks:**

1. **`src/content-transformer/block-visitor.ts`**
   - Recursive visitor starting from the Page block's `children`
   - Maintain indentation depth for nested lists
   - Collect image refs (tokens) as a side effect

2. **`src/content-transformer/inline-formatter.ts`**
   - Process `LarkTextElement[]` into Markdown inline syntax
   - Handle: bold (`**`), italic (`_`), strikethrough (`~~`), inline code (`` ` ``), links (`[text](url)`)
   - URL-decode Lark's encoded link URLs

3. **`src/content-transformer/table-formatter.ts`**
   - Render GFM pipe tables
   - Handle merged cells with colspan/rowspan (use empty cells for merged spans)

4. **Code language mapping** — Lark uses integer enum for languages:
   ```typescript
   const LARK_LANG_MAP: Record<number, string> = {
     1: '', 2: 'abap', 4: 'bash', 9: 'c', 10: 'cpp', 11: 'csharp',
     12: 'css', 16: 'go', 23: 'html', 25: 'java', 26: 'javascript',
     27: 'json', 32: 'kotlin', 35: 'markdown', 37: 'objc', 41: 'php',
     43: 'python', 44: 'r', 45: 'ruby', 46: 'rust', 47: 'scala',
     48: 'shell', 49: 'sql', 50: 'swift', 52: 'typescript', 53: 'xml', 54: 'yaml'
   };
   ```

5. **`src/content-transformer/index.ts`** — compose into `transform()` and `replaceImageUrls()`

---

### Phase 4: Image Handler

**Goal:** Download images from Lark CDN and re-host them publicly.

**Tasks:**

1. **`src/image-handler/imgur-uploader.ts`**
   ```typescript
   // POST https://api.imgur.com/3/image
   // Body: FormData with image (base64 or binary)
   // No auth required for anonymous upload
   // Returns: { data: { link: string } }
   export async function uploadToImgur(imageBuffer: Buffer, mimeType: string): Promise<string>
   ```

2. **`src/image-handler/index.ts`**
   ```typescript
   export async function processImages(
     imageRefs: ImageRef[],
     larkToken: string,
     config: AppConfig
   ): Promise<ImageUrlMap>
   // For each ref: download from Lark → upload to Imgur → return token→url map
   ```

3. **MIME type detection** — use `Buffer` magic bytes to detect PNG/JPEG/GIF/WebP
4. **Caching** — skip re-upload if token already in metadata store (future optimization)

**Alternative image hosts** (documented for extensibility):
- **Cloudflare Images** — requires account, more reliable for production
- **GitHub** — upload to a repo and use raw.githubusercontent.com URL (free, reliable)
- **S3/R2** — for teams with cloud infrastructure

---

### Phase 5: Platform Adapters

#### Dev.to Adapter (`src/platform-adapters/devto/index.ts`)

Dev.to is the simplest to implement — start here.

```typescript
// POST https://dev.to/api/articles
// Headers: { 'api-key': DEVTO_API_KEY, 'Content-Type': 'application/json' }
// Body:
{
  "article": {
    "title": "My Post Title",
    "body_markdown": "---\ntitle: My Post Title\ntags: typescript,nodejs\ncanonical_url: https://...\ncover_image: https://...\npublished: true\n---\n\n# Content here...",
    "published": true
  }
}
// Response: { id, url, published_at }
```

Note: Dev.to embeds YAML front matter inside `body_markdown`. The adapter must prepend the YAML block.

#### Hashnode Adapter (`src/platform-adapters/hashnode/index.ts`)

```graphql
mutation PublishPost($input: PublishPostInput!) {
  publishPost(input: $input) {
    post {
      id
      url
      publishedAt
    }
  }
}
```

```typescript
// Input type:
interface PublishPostInput {
  title: string;
  contentMarkdown: string;
  publicationId: string;
  tags?: Array<{ id?: string; name: string; slug: string }>;
  originalArticleURL?: string;  // canonical URL
  coverImageOptions?: { coverImageURL: string };
  publishedAt?: string;         // ISO 8601; if future = scheduled post
}
```

#### Medium Adapter (`src/platform-adapters/medium/index.ts`)

```typescript
// Step 1: GET https://api.medium.com/v1/me → { data: { id } }
// Step 2: POST https://api.medium.com/v1/users/{authorId}/posts
{
  "title": "My Post Title",
  "contentFormat": "html",   // or "markdown"
  "content": "<h1>...</h1>",
  "canonicalUrl": "https://...",
  "publishStatus": "public", // "draft" | "public" | "unlisted"
  "tags": ["typescript", "nodejs"]
}
```

⚠️ Medium note: Medium no longer issues new integration tokens for new accounts. This adapter works for existing token holders. Content format is HTML (convert Markdown via `marked`).

---

### Phase 6: Metadata Store

**Goal:** Persist publishing results to avoid duplicate posts.

**`src/metadata-store/index.ts`:**

```typescript
// File format: .syndication-metadata.json
// Structure:
{
  "<docId>": {
    "docId": "doxcnABCD1234",
    "fetchedAt": "2026-03-07T07:22:25Z",
    "platforms": {
      "devto": {
        "platform": "devto",
        "postId": "1234567",
        "url": "https://dev.to/username/my-post-title-abcd",
        "publishedAt": "2026-03-07T07:22:30Z"
      },
      "hashnode": { ... },
      "medium": { ... }
    }
  }
}
```

**Functions:**
- `save(docId, result)` — upsert publish result for a platform
- `get(docId)` — retrieve full record
- `list()` — return all records
- `exists(docId, platform)` — idempotency check before publishing

---

### Phase 7: CLI Interface

**Goal:** Wire everything into a polished CLI using `commander`.

**`src/index.ts`** — register commands:

```typescript
program
  .name('content-syndicator')
  .description('Syndicate LarkSuite documents to developer blogging platforms')
  .version('1.0.0');

program
  .command('fetch')
  .description('Fetch a Lark document and save as Markdown')
  .requiredOption('--doc-id <id>', 'Lark document ID')
  .option('--output <path>', 'Output file path', './output.md')
  .action(fetchCommand);

program
  .command('publish')
  .description('Publish a Lark document to a specific platform')
  .requiredOption('--doc-id <id>', 'Lark document ID')
  .requiredOption('--platform <name>', 'Target platform: devto | hashnode | medium')
  .option('--tags <tags>', 'Comma-separated tags')
  .option('--canonical-url <url>', 'Canonical URL for cross-posting')
  .option('--cover-image <url>', 'Cover image URL')
  .option('--draft', 'Publish as draft', false)
  .option('--force', 'Re-publish even if already published', false)
  .action(publishCommand);

program
  .command('publish-all')
  .description('Publish to all configured platforms')
  .requiredOption('--doc-id <id>', 'Lark document ID')
  .option('--tags <tags>', 'Comma-separated tags')
  .option('--canonical-url <url>', 'Canonical URL')
  .action(publishAllCommand);

program
  .command('status')
  .description('Show publishing status for a document')
  .requiredOption('--doc-id <id>', 'Lark document ID')
  .action(statusCommand);

program
  .command('list')
  .description('List all syndicated documents')
  .action(listCommand);
```

---

### Phase 8: Testing & Validation

**Unit Tests (vitest):**
- `content-transformer` — test each block type with snapshot tests
- `inline-formatter` — test all style combinations
- `metadata-store` — test CRUD operations with temp files
- `config.ts` — test validation with missing/invalid env vars
- Each platform adapter — mock `fetch` and verify request payload shape

**Smoke Test Script (`scripts/smoke-test.sh`):**
```bash
#!/bin/bash
# Run after setting up .env with real credentials
DOC_ID="${1:?Usage: ./smoke-test.sh <LARK_DOC_ID>}"

echo "=== 1. Fetch document ==="
content-syndicator fetch --doc-id "$DOC_ID" --output /tmp/test-post.md
cat /tmp/test-post.md

echo "=== 2. Publish to Dev.to (draft) ==="
content-syndicator publish --doc-id "$DOC_ID" --platform devto --draft

echo "=== 3. Check status ==="
content-syndicator status --doc-id "$DOC_ID"
```

**E2E Verification Checklist:**
- [ ] Headings render correctly (H1–H4)
- [ ] Bold, italic, inline code, links work
- [ ] Code blocks have correct language tags
- [ ] Ordered and unordered lists (including nested)
- [ ] Images appear in published post
- [ ] Canonical URL is set correctly
- [ ] Metadata JSON is updated after publish
- [ ] Running publish again (without `--force`) skips re-publishing

---

## Known Risks & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Medium API token unavailable** for new accounts | High | Medium | Document limitation clearly; provide manual HTML export fallback |
| **Lark block schema changes** between Docs versions | Medium | High | Pin to Docs API v1; add version check; log unknown block types as warnings |
| **Imgur rate limits** (anonymous: 1250 uploads/day) | Low | Medium | Cache uploaded image URLs in metadata store; add Cloudflare/S3 adapter option |
| **Lark CDN token expiry** during long runs | Medium | Low | Refresh `tenant_access_token` before download if older than 90 minutes |
| **Platform API downtime** | Low | Low | Wrap each adapter in try/catch; report partial failures; allow retry |
| **Complex Lark tables** with merged cells | High | Medium | Flatten merged cells; document known limitation in README |
| **Rate limiting** on Dev.to (30 req/min) | Low | Low | Add `p-limit` concurrency control; add retry with exponential backoff |
| **Unicode/emoji in titles** causing API rejections | Medium | Low | Sanitize titles; strip emoji or replace with text equivalents |

---

## How to Extend for New Platforms

Adding a new platform (e.g., Hackernoon, Ghost, Substack) requires:

1. **Create adapter file** `src/platform-adapters/<name>/index.ts`:
   ```typescript
   import type { PlatformAdapter, PostPayload, PublishResult } from '../../types.js';

   export class MyPlatformAdapter implements PlatformAdapter {
     platform = 'myplatform' as const;
     
     constructor(private readonly apiKey: string) {}
     
     async publish(payload: PostPayload): Promise<PublishResult> {
       // Call platform API, return { platform, postId, url, publishedAt }
     }
   }
   ```

2. **Add env var** to `.env.example`:
   ```
   MY_PLATFORM_API_KEY=
   ```

3. **Register adapter** in `src/platform-adapters/index.ts`:
   ```typescript
   if (config.myPlatform?.apiKey) {
     adapters.push(new MyPlatformAdapter(config.myPlatform.apiKey));
   }
   ```

4. **Add config entry** in `src/config.ts` and `src/types.ts`.

That's it — no changes required to the orchestrator, CLI, or metadata store.

---

## Step-by-Step Quick Start (After Implementation)

```bash
# 1. Clone and install
cd content-syndicator
npm install

# 2. Configure credentials
cp .env.example .env
# Edit .env with your Lark App ID/Secret and platform API keys

# 3. Build
npm run build

# 4. Link CLI globally (optional)
npm link

# 5. Fetch your first document
content-syndicator fetch --doc-id doxcnABCDEF1234567890 --output ./my-post.md

# 6. Review the Markdown output
cat my-post.md

# 7. Publish to Dev.to as a draft first
content-syndicator publish --doc-id doxcnABCDEF1234567890 --platform devto --draft \
  --tags typescript,developer-tools \
  --canonical-url https://myblog.com/original-post

# 8. Once happy, publish to all platforms
content-syndicator publish-all --doc-id doxcnABCDEF1234567890 \
  --tags typescript,developer-tools

# 9. Check status
content-syndicator status --doc-id doxcnABCDEF1234567890
```

---

## Summary

This plan provides a complete, production-ready blueprint for the `content-syndicator` CLI tool. The implementation is straightforward to execute phase-by-phase, with each phase producing a testable deliverable. The modular adapter pattern ensures the system can grow to support additional platforms with minimal friction.
