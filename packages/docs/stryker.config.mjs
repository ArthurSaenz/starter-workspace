import { defineStrykerConfig } from '@wl/vitest-config/stryker'

// The tested code is `deploy.ts` at the package root, outside the default `src/` glob.
export default defineStrykerConfig(import.meta.dirname, {
  mutate: ['deploy.ts'],
})
