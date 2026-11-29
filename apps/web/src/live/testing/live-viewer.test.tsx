import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  editorTypography,
  readShelfDesignTokens,
  tldrawTheme,
  vegaLiteConfig,
} from '../../design/tokens.js';
import type { LiveConnection } from '../editor-module.js';
import { LiveViewer, PresenceBar, SaveState } from '../live-viewer.js';

const presence = [
  { id: 'human', kind: 'human', name: 'Nina Singh' },
  { id: 'agent', kind: 'agent', name: 'Report agent', status: 'Updating revenue' },
] as const;

describe('live viewer', () => {
  it('renders human initials and a robot, name, and status for the agent', () => {
    const html = renderToStaticMarkup(<PresenceBar presence={presence} />);
    expect(html).toContain('>NS</span>');
    expect(html).toContain('Nina Singh');
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/u);
    expect(html).toContain('Agent</span>');
    expect(html).toContain('Report agent');
    expect(html).toContain('Updating revenue');
  });

  it.each<{
    connection: LiveConnection;
    editedThrough: number | null;
    persistedThrough: number | null;
    label: string;
  }>([
    { connection: 'connecting', editedThrough: null, persistedThrough: null, label: 'Connecting…' },
    { connection: 'connected', editedThrough: null, persistedThrough: null, label: 'Connected' },
    { connection: 'connected', editedThrough: 8, persistedThrough: null, label: 'Saving…' },
    { connection: 'connected', editedThrough: 8, persistedThrough: 7, label: 'Saving…' },
    { connection: 'connected', editedThrough: 8, persistedThrough: 8, label: 'Saved' },
    { connection: 'offline', editedThrough: 8, persistedThrough: 8, label: 'Offline' },
    { connection: 'connected', editedThrough: 9, persistedThrough: 8, label: 'Saving…' },
  ])(
    'shows $label for $connection with edit $editedThrough and marker $persistedThrough',
    ({ connection, editedThrough, persistedThrough, label }) => {
      const html = renderToStaticMarkup(
        <SaveState connection={connection} save={{ editedThrough, persistedThrough }} />,
      );
      expect(html).toContain(`>${label}</output>`);
    },
  );

  it.each(['edit', 'read-only'] as const)('identifies %s permission', (permission) => {
    const html = renderToStaticMarkup(
      <LiveViewer
        artifactId="test"
        connection="connected"
        liveType="doc"
        permission={permission}
        presence={[]}
        save={{ editedThrough: null, persistedThrough: null }}
        title="Revenue"
      />,
    );
    expect(html).toContain('<h1>Revenue</h1>');
    expect(html.includes('>Read-only<')).toBe(permission === 'read-only');
  });
});

describe('live token adapters', () => {
  const source: Record<string, string> = {
    '--canvas': '  rgb(12, 14, 16)  ',
    '--surface': 'rgb(22, 24, 26)',
    '--line': 'rgb(42, 44, 46)',
    '--line-strong': 'rgb(62, 64, 66)',
    '--text': 'rgb(232, 234, 236)',
    '--text-muted': 'rgb(142, 144, 146)',
    '--action-ink': 'rgb(72, 124, 226)',
    '--proof': 'rgb(72, 224, 126)',
    '--warning': 'rgb(232, 224, 26)',
    '--danger': 'rgb(232, 24, 26)',
    '--font-body': '18px',
    '--font-meta': '16px',
    '--font-title': '26px',
    '--font-title-line': '34px',
  };

  const tokens = readShelfDesignTokens({
    fontFamily: '"Fixture Sans", sans-serif',
    getPropertyValue: (name) => source[name] ?? '',
  });

  it('maps resolved chart colors and typography to Vega-Lite', () => {
    expect(vegaLiteConfig(tokens)).toMatchObject({
      background: 'rgb(12, 14, 16)',
      font: 'Fixture Sans',
      mark: { color: 'rgb(72, 124, 226)' },
      axis: { gridColor: 'rgb(42, 44, 46)', titleFontSize: 18, labelFontSize: 16 },
    });
  });

  it('uses the same canvas for tldraw editing and export', () => {
    expect(tldrawTheme(tokens)).toMatchObject({
      cssVariables: { '--tl-color-background': 'rgb(12, 14, 16)' },
      dark: { background: 'rgb(12, 14, 16)', text: 'rgb(232, 234, 236)' },
      fontFamily: '"Fixture Sans", sans-serif',
    });
  });

  it('maps the typography scale to the document and slides editors', () => {
    expect(editorTypography(tokens)).toEqual({
      fontFamily: '"Fixture Sans", sans-serif',
      body: { fontSize: 18 },
      title: { fontSize: 26, lineHeight: 34 },
    });
  });
});
