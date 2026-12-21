import { defineNodeConfig } from '@wl/vitest-config'

export default defineNodeConfig(import.meta.dirname, {
  test: {
    coverage: {
      include: ['src/**'],
      exclude: ['src/**/__tests__/**', 'src/bin.ts'],
    },
  },
})
