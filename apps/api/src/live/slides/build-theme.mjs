import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { readShelfDesignTokens, vegaLiteConfig } from '../../../../web/src/design/tokens.ts';

const css = await readFile(new URL('../../../../web/src/styles.css', import.meta.url), 'utf8');
const root = /:root\s*\{([^}]+)\}/u.exec(css)?.[1];
if (!root) throw new Error('Shelf design tokens are missing.');
const properties = new Map(
  [...root.matchAll(/^\s*([\w-]+):\s*([^;]+);/gmu)].map(([, key, value]) => [key, value]),
);
const tokens = readShelfDesignTokens({
  fontFamily: properties.get('font-family') ?? '',
  getPropertyValue: (name) => properties.get(name) ?? '',
});
const directory = new URL('../../../dist/live/slides/', import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(
  new URL('theme.json', directory),
  JSON.stringify({
    font: tokens.typography.primaryFont,
    background: tokens.colors.canvas,
    text: tokens.colors.text,
    chart: vegaLiteConfig(tokens),
  }),
);
