---
title: How aggregation works
description: The globs, slug derivation, and frontmatter overrides behind in-place doc aggregation.
---

# How aggregation works

All aggregation logic lives in a single engine module: `src/lib/docs-aggregation.ts`. It is
consumed by three callers inside the engine:

- `source.config.ts` — tells `fumadocs-mdx` which files to parse.
- `src/lib/source.ts` — maps each file path to its grouped sidebar slug.
- `src/engine/vite-config.ts` — enumerates every doc URL for prerender seeding.

Keeping all three callers in agreement is why the rules live in one place.

## Repo-root resolution

`createDocsAggregation({ callerDir, contentRel })` walks up from `callerDir` — the package
running `docs-engine`, here `packages/docs` — until it finds `pnpm-workspace.yaml`. That
directory becomes the repo root for every subsequent glob.

The walk starts at the caller, never at the engine, so the engine works wherever it is
installed — there is no hardcoded relative path back to the consumer repo.

## Include globs

```ts
const includeGlobs = [
  'apps/*/**/docs/**/*.{md,mdx}',
  'packages/*/**/docs/**/*.{md,mdx}',
  `${appContentRel}/**/*.{md,mdx}`, // the caller's --content dir, here 'packages/docs/content'
]
```

Notes:

- Both convention globs require a `docs/` directory **below** the package dir, so
  `packages/docs`' own `README.md` and `CLAUDE.md` are **not** swept in. Only its
  `content/` dir is.
- Negation is handled separately via `ignoreGlobs`.

## Ignore globs

Defensive ignores for paths that pnpm symlinks would normally hide anyway:

```
node_modules, dist, build, .turbo, .source, .output, .nitro, .tanstack, coverage, ios, android
```

## URL derivation

A file path is mapped to a grouped sidebar slug by `pathToSlugs`. Examples:

| File path                                      | URL                         |
| ---------------------------------------------- | --------------------------- |
| `packages/docs/content/index.mdx`              | `/docs`                     |
| `packages/docs/content/docs-ui/adding-docs.md` | `/docs/docs-ui/adding-docs` |
| `apps/ai/agent/docs/draft.md`                  | `/docs/ai-agent/draft`      |
| `packages/web-toolkit/docs/README.md`          | `/docs/web-toolkit`         |

A single `README.md` or `index.md` directly under a package's `docs/` folder
collapses to the group URL itself — there is no trailing `/readme` segment.

A page can override its URL by setting a `slug:` frontmatter field. The override is read
by both the loader and the prerender enumerator so the static site agrees with the live
routes.

## Prerendering

`getAllDocUrls()` returns every URL the site can serve. Vite uses it to seed the
prerender list at build time, so the output in `.output/public/` contains a real HTML
file for every page — no Node server is required at runtime.
