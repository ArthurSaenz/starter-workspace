import type { StorybookConfig } from '@storybook/react-vite'

const config: StorybookConfig = {
  stories: ['../src/**/*.stories.@(ts|tsx)'],
  addons: ['@storybook/addon-docs', 'storybook/actions'],
  framework: {
    name: '@storybook/react-vite',
    options: {
      builder: {
        viteConfigPath: '.storybook/custom-vite-config.js',
      },
    },
  },
  // The Catalogue page first, then the areas in registry order rather than alphabetically.
  // Storybook 11 reads the sort only from here, not from the preview's `parameters.options`.
  // A literal list, because this file cannot import the registry; features.test.ts pins it to it.
  storySorts: [
    {
      order: [
        'features',
        [
          'catalogue',
          'ai-chat',
          [
            'Surfaces and copy',
            'Suggestions',
            'Tools and generative UI',
            'Human in the loop',
            'Context and state',
            'Threads',
            'Composer',
            'Messages',
            'Theming and styling',
            'Runtime and auth',
            'Errors and observability',
            'Not exposed',
          ],
        ],
      ],
    },
  ],
}

export default config
