# content-syndicator

A CLI tool that fetches developer blog posts written in **LarkSuite (Feishu/Lark)**, converts them to Markdown, and publishes them to multiple developer blogging platforms simultaneously.

## Supported Platforms

| Platform | Auth | Notes |
|---|---|---|
| [Dev.to](https://dev.to) | API Key | Full support — drafts, tags, canonical URL, cover image |
| [Hashnode](https://hashnode.com) | Personal Access Token | Full support — drafts (as scheduled posts), tags, canonical URL |
| [Medium](https://medium.com) | Integration Token | HTML-based; Medium has frozen new token issuance for accounts created after ~2023 |

## Features

- **Fetch** any Lark Docs 2.0 document via the Lark API and convert it to clean Markdown
- **Re-host images** from Lark's CDN to a public host (GitHub Assets or Imgur) so they render correctly on all platforms
- **Upload videos** embedded in Lark documents to YouTube (unlisted) and inject embeds
- **Publish** to one or all platforms in a single command
- **Idempotent** — tracks published posts in a local JSON metadata store; skips re-publishing by default (`--force` to override)
- **Draft support** — publish as draft on Dev.to and Hashnode before going live

## Requirements

- Node.js >= 18
- A [Lark](https://open.larksuite.com) (or Feishu) custom app with the following permissions:
  - `docx:document:readonly`
  - `drive:drive:readonly`

## Installation

```bash
git clone https://github.com/your-username/content-syndicator.git
cd content-syndicator
npm install
npm run build
```

Optionally link the CLI globally:

```bash
npm link
```

## Configuration

Copy the example environment file and fill in your credentials:

```bash
cp .env.example .env
```

Edit `.env` — only `LARK_APP_ID` and `LARK_APP_SECRET` are required. All platform credentials are optional; any platform whose API key is absent is silently skipped.

```bash
# Required
LARK_APP_ID=cli_xxxxxxxxxxxxxxxx
LARK_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# Optional — configure whichever platforms you want to publish to
DEVTO_API_KEY=
HASHNODE_ACCESS_TOKEN=
HASHNODE_PUBLICATION_ID=
MEDIUM_INTEGRATION_TOKEN=

# Optional — image re-hosting (GitHub Assets recommended; falls back to Imgur)
GITHUB_TOKEN=
GITHUB_REPO=owner/repo
IMGUR_CLIENT_ID=

# Optional — YouTube video upload (required only if your Lark docs contain videos)
YOUTUBE_CLIENT_ID=
YOUTUBE_CLIENT_SECRET=
YOUTUBE_REFRESH_TOKEN=
```

See [`.env.example`](.env.example) for full documentation on each variable including where to generate each credential.

## Usage

### Fetch and preview a document

Fetches a Lark document, converts it to Markdown, and saves it locally. Images are re-hosted automatically.

```bash
npx tsx src/index.ts fetch --doc-id doxcnABCDEF1234567890
# or after `npm run build`:
node dist/index.js fetch --doc-id doxcnABCDEF1234567890
```

Options:

```
--doc-id <id>       Lark document ID (required)
--output <path>     Output .md file path  [default: ./output.md]
--skip-images       Skip image re-hosting (leave lark-token:// placeholders)
--skip-videos       Skip YouTube video upload
```

### Publish to a specific platform

```bash
node dist/index.js publish --doc-id doxcnABCDEF1234567890 --platform devto
node dist/index.js publish --doc-id doxcnABCDEF1234567890 --platform hashnode --draft
node dist/index.js publish --doc-id doxcnABCDEF1234567890 --platform medium \
  --tags typescript,nodejs \
  --canonical-url https://myblog.com/original-post \
  --cover-image https://example.com/cover.png
```

Options:

```
--doc-id <id>           Lark document ID (required)
--platform <name>       devto | hashnode | medium (required)
--tags <tags>           Comma-separated tags (e.g. typescript,nodejs)
--canonical-url <url>   Canonical URL for SEO cross-posting
--cover-image <url>     Public URL of cover image
--draft                 Save as draft (default); use --no-draft to publish live
--force                 Re-publish even if a record already exists
```

### Publish to all configured platforms

```bash
node dist/index.js publish-all --doc-id doxcnABCDEF1234567890 --tags typescript,webdev
```

### Check publishing status

```bash
node dist/index.js status --doc-id doxcnABCDEF1234567890
```

### List all syndicated documents

```bash
node dist/index.js list
```

## Architecture

```
Lark Document
     │
     ▼
lark-fetcher        ← Auth + paginated block fetch + media download
     │
     ▼
content-transformer ← Block tree → Markdown (headings, lists, tables,
     │                 code blocks, images, videos, inline styles)
     ▼
image-handler       ← Download from Lark CDN → upload to GitHub/Imgur
video-handler       ← Download from Lark CDN → upload to YouTube
     │
     ▼
platform-adapters   ← Dev.to REST / Hashnode GraphQL / Medium REST
     │
     ▼
metadata-store      ← Persist post IDs + URLs in .syndication-metadata.json
```

### Module structure

```
src/
├── index.ts                    CLI entry point (commander)
├── types.ts                    Shared TypeScript interfaces
├── config.ts                   dotenv loader + validation
├── lark-fetcher/               Lark API client
├── content-transformer/        Lark blocks → Markdown
├── image-handler/              Image re-hosting (GitHub + Imgur)
├── video-handler/              Video upload (YouTube)
├── platform-adapters/          Dev.to, Hashnode, Medium
├── metadata-store/             Local JSON persistence
└── orchestrator/               Pipeline wiring
```

## Extending to new platforms

1. Create `src/platform-adapters/<name>/index.ts` implementing `PlatformAdapter`
2. Add the env var to `.env.example`
3. Register the adapter in `src/platform-adapters/index.ts`
4. Add the config entry to `src/config.ts` and `src/types.ts`

No changes required to the orchestrator, CLI, or metadata store.

## Development

```bash
npm run dev          # Run with tsx (no build step required)
npm run build        # Compile TypeScript → dist/
npm run typecheck    # Type-check without emitting
npm test             # Run tests with vitest
npm run test:watch   # Run tests in watch mode
```

## License

MIT
