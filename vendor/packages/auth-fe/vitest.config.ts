import { defineReactBrowserConfig } from '@wl/vitest-config'

export default defineReactBrowserConfig(import.meta.dirname, {
  // Found only mid-run otherwise, and the re-optimisation then loads a second copy of React.
  optimizeDeps: { include: ['react-dom/server'] },
  test: {
    // The client and store tests fake the API by replacing the one global `fetch`; keep the files
    // serial so one file's restore can never land on another file's install.
    fileParallelism: false,
    coverage: {
      include: ['src/**'],
      exclude: ['src/**/__tests__/**', 'src/**/index.ts', 'src/typings/**'],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    },
  },
})
