# @pkg/docs

This repo's docs site. Its own pages live in `content/`; the `@slip-stream-kit/docs` engine renders them
together with every `docs/` dir under `apps/*` and `packages/*`. This README is not a page.

```bash
pnpm run docs                      # dev server, http://localhost:3030 (from the repo root)
pnpm --filter @pkg/docs build      # static site in packages/docs/.output/public
```

See `CLAUDE.md` for the rules of this package and the engine's README for how pages and URLs are
derived.
