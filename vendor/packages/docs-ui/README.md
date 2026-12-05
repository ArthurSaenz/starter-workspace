# @wl/docs-ui

Monorepo documentation engine built with [Fumadocs](https://fumadocs.dev) on
[TanStack Start](https://tanstack.com/start). It aggregates Markdown/MDX docs **in place** from
across the monorepo (no copying) and prerenders a fully static site for S3 hosting.

The engine renders only: it holds the routes, the Vite and fumadocs config, the aggregation,
the path→slug logic and the components, but no pages and no deploy code. A caller package
(`packages/docs` in each repo) owns the pages and runs the engine.

## Usage

The caller runs the `docs-engine` bin from its own directory:

```jsonc
// packages/docs/package.json
"scripts": {
  "dev": "docs-engine dev --content content --out .output",
  "build": "docs-engine build --content content --out .output"
}
```

- `--content <dir>` — the caller's own pages; `<dir>/index.mdx` is `/docs`, `<dir>/a/b.md` is
  `/docs/a/b`. Nothing else in the caller dir is published, not even a `docs/` dir in it; a `docs/`
  dir inside `<dir>` is an ordinary content path. Its path segments use only letters, digits,
  `-`, `_` and `.`.
- `--out <dir>` — the build output; the static site is `<dir>/public`. `build` copies the SPA
  shell `_shell.html` to `index.html` and fails when it is missing. The build empties this dir, so
  it must not overlap `--content` and must be absent, empty, or an earlier engine output (it holds
  `nitro.json`).
- `--port <n>` — the dev server port (default `3030`).

Both paths resolve against the caller and must stay inside it. The Vite root is the caller, so
every generated file (`.source`, `.tanstack`, `.nitro`, `node_modules/.vite`, the output) lands
there; the engine dir is never written.

### Peers

Vite resolves `react`, `react-dom`, `@tanstack/react-start` and `@tanstack/react-router` from its
root, so the caller must install them at the versions in this package's `peerDependencies`.
`docs-engine` checks each one before it starts (the exact version for a pinned peer, the major for a
caret range) and names the line to add when one is missing.

## How aggregation works

`src/lib/docs-aggregation.ts` is the single source of truth (node-only; build/server config) for:

- **What is published** — any `.md`/`.mdx` file (a directory named `*.md` is walked, not
  published) under a `docs/` directory below an app or package dir (`apps/*/**/docs`,
  `packages/*/**/docs`), plus the caller's `--content` dir.
- **URLs** — file paths are mapped to clean, package-grouped slugs
  (e.g. `apps/ai/agent/docs/draft.md` → `/docs/ai-agent/draft`).
  A frontmatter `slug:` overrides it. Two docs that resolve to the same URL fail the build with
  both files named; rename one or give it a `slug:`.
- **Prerendering** — every doc URL is enumerated and seeded into the static build.

The repo root is found by walking up from the caller to `pnpm-workspace.yaml`.

`src/routeTree.gen.ts` is committed only for the engine's own `tsc`; a build generates its route tree in
`<caller>/.tanstack`.

Pure path→slug logic lives in `src/lib/slugs.ts` (no `node:fs`), so it can be bundled into the
client via the fumadocs loader without leaking node built-ins into the browser bundle.

### Adding docs

1. Create a `docs/` directory in your app or package (e.g. `packages/my-pkg/docs/`).
2. Add a `.md`/`.mdx` file. `title`/`description` frontmatter is optional.
3. Rebuild — the page appears under its package group in the sidebar.

## Commands

```bash
# dev server (http://localhost:3030), from the repo root
pnpm run docs

# static production build
pnpm --filter @pkg/docs build

# engine type check (regenerates .source first) and tests
pnpm --filter @wl/docs-ui ts-check
pnpm --filter @wl/docs-ui test
```

## Deploying to S3 (static)

The build runs in SPA mode with prerendering enabled, so the output is fully static — no Node
server is required at runtime. The static assets (SPA shell + prerendered pages) are emitted to
`<out>/public`, with `index.html` copied from `_shell.html`.

The engine holds no deploy code. Each repo's `packages/docs/deploy.ts` is its `docs-fe` deploy,
run by `infra-kit deploy-run docs-fe`:

```ts
// infra-kit.deploy.ts
project: 'hulyo', // the SSM prefix: deploy.ts reads /<project>/s3/docs/bucket_name and /<project>/cloudfront/docs/id
services: { 'docs-fe': { skipEnvs: ['stage', 'prod'], deploy: 'packages/docs/deploy.ts' } },
```

It builds `@pkg/docs` from the full checkout (never a `turbo prune`: the pages live all over the
monorepo), syncs `packages/docs/.output/public` to the bucket and invalidates CloudFront.

Configure the bucket/CloudFront for SPA fallback: serve existing static files as-is and rewrite
remaining 404s to `/_shell.html` so client-side routes resolve.
