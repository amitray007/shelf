import { defineConfig } from 'oxlint';
import react from 'ultracite/oxlint/react';
import root from '../../oxlint.config.ts';

export default defineConfig({
  env: root.env,
  extends: [root, react],
  ignorePatterns: root.ignorePatterns,
  jsPlugins: ['@shadcn/lint'],
  settings: {
    shadcn: {
      componentImports: ['^@cloudflare/kumo(/|$)', '(^|/)components/'],
      themeImports: ['styles\\.css$', '^@cloudflare/kumo/styles/'],
    },
  },
  overrides: [
    {
      files: ['src/**'],
      rules: {
        'shadcn/no-raw-colors': 'warn',
        'shadcn/no-arbitrary-values': 'warn',
        'shadcn/no-inline-styles': 'warn',
        'shadcn/no-unknown-classes': 'warn',
        'shadcn/require-static-classes': 'warn',
        'shadcn/no-restyle': 'warn',
      },
    },
  ],
});
