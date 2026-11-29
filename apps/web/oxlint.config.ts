import { defineConfig } from 'oxlint';
import react from 'ultracite/oxlint/react';
import root from '../../oxlint.config.ts';

export default defineConfig({
  env: root.env,
  extends: [root, react],
  rules: root.rules,
  ignorePatterns: root.ignorePatterns,
  jsPlugins: ['@shadcn/lint'],
  settings: {
    shadcn: {
      componentImports: ['^@cloudflare/kumo(/|$)', '(^|/)components/'],
      themeImports: ['^@cloudflare/kumo/styles/'],
    },
  },
  overrides: [
    {
      files: ['src/**'],
      rules: {
        'shadcn/no-raw-colors': 'error',
        'shadcn/no-arbitrary-values': 'error',
        'shadcn/no-inline-styles': 'warn',
        'shadcn/no-unknown-classes': 'warn',
        'shadcn/require-static-classes': 'error',
        'shadcn/no-restyle': 'warn',
      },
    },
  ],
});
