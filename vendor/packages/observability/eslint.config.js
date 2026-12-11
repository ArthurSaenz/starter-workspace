import config from '@wl/eslint-config'

export default config({
  userConfigs: [
    {
      files: ['src/**'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: ['@pkg/*'],
                message:
                  'This package is project-neutral and imports no project package. Declare the shape here (see `src/node/logger-contract.ts`) and let the consumer prove it matches in its own tests.',
              },
            ],
          },
        ],
      },
    },
    {
      // The collector reads client-supplied `Record<string, unknown>` maps, which
      // `noPropertyAccessFromIndexSignature` (tsconfig) requires in bracket form; core `dot-notation`
      // is not type-aware and demands the opposite.
      files: ['src/collector/**'],
      rules: {
        'dot-notation': 'off',
      },
    },
  ],
})
