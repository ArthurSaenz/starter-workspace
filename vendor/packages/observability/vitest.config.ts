import { defineConfig } from 'vitest/config'

export default defineConfig(() => {
  return {
    plugins: [],
    test: {
      environment: 'node',
      // Without this the default include also collects `dist/**`: every test ran twice, and one deleted
      // from `src` kept passing from its stale compiled copy. `lib-core` sets it too.
      exclude: ['**/node_modules/**', 'dist/**'],
    },
  }
})
