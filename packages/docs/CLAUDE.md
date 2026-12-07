# @pkg/docs

This repo's docs site. The `@slip-stream-kit/docs` engine renders it: this package's own pages plus every
`docs/` dir under `apps/*` and `packages/*`.

## Rules

- Pages of this package live in `content/` only. `content/index.mdx` is `/docs`; `content/a/b.md`
  is `/docs/a/b`. A `.md` anywhere else in this package is not a page, by design, not even one in a
  `docs/` dir: the engine excludes everything in the caller dir outside `content/`.
- Never rename a page file without a redirect: the file path is the URL.
- `dev` and `build` call `docs-engine` with `--content content --out .output`. Do not add a
  `vite.config.ts` here; the engine owns the Vite config.
- `react`, `react-dom`, `@tanstack/react-start` and `@tanstack/react-router` are engine peers.
  Keep them at the engine's versions; `docs-engine` refuses to run when one is missing or off its
  range (the exact version for the pinned TanStack peers).
- `--out .output` is emptied on every build; never point it at a dir with other files.
- `.output`, `.nitro`, `.source` and `.tanstack` are generated; never commit them.

## Checks

- `pnpm run docs` at the repo root — dev server on port 3030 (`--port <n>` to change it).
  `pnpm docs` is a pnpm built-in, not this script.
- `pnpm --filter @pkg/docs build` — static site in `.output/public`.
- `pnpm run qa` at the repo root — the full gate.
