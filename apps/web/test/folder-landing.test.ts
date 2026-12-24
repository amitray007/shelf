import { describe, expect, it } from 'vitest';

import { folderDefaultPath } from '../src/folder-landing.js';
import { folderLandingFile } from '../src/viewer-loader.js';

const file = (path: string, byteCount = 10) => ({
  path,
  kind: 'file' as const,
  mediaType: 'text/plain',
  contentHash: `sha256:${'a'.repeat(64)}`,
  byteCount,
});

describe('folder landing prefetch', () => {
  it('picks the file the folder browser opens first', () => {
    expect(folderLandingFile([file('app.js'), file('README.md'), file('index.html')])).toBe(
      'index.html',
    );
    expect(folderLandingFile([file('notes.txt'), file('README.md')])).toBe('README.md');
  });

  it('skips folders without a landing file and large landing files', () => {
    expect(folderLandingFile([file('app.js'), { path: 'docs', kind: 'directory' }])).toBe(
      undefined,
    );
    expect(folderLandingFile([file('index.html', 2 * 1024 * 1024)])).toBeUndefined();
  });
});

describe('folder default file', () => {
  const choose = (paths: string[], treeComplete: boolean) =>
    folderDefaultPath(new Set(paths), paths[0], paths.at(-1), treeComplete);

  it('waits for the part of a large tree that can hold index.html', () => {
    expect(choose(['README.md', 'about.html'], false)).toBeUndefined();
    expect(choose(['README.md', 'about.html', 'index.html'], false)).toBe('index.html');
    expect(choose(['README.md', 'zebra.txt'], false)).toBe('README.md');
    expect(choose(['about.html', 'zebra.txt'], false)).toBe('about.html');
  });

  it('opens the first file of a complete tree without a landing file', () => {
    expect(choose(['a.txt', 'b.txt'], true)).toBe('a.txt');
    expect(choose([], true)).toBeUndefined();
  });
});
