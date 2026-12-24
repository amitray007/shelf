import { crc32, deflateRawSync } from 'node:zlib';

import { describe, expect, it, vi } from 'vitest';

import {
  createDocxPreviewAdapter,
  createWorkbookPreviewAdapter,
} from '../src/components/preview/office-adapters.js';
import {
  assertOfficeArchiveWithinLimits,
  OFFICE_ARCHIVE_LIMITS,
} from '../src/components/preview/office-archive-limit.js';

interface Part {
  readonly name: string;
  readonly data: Buffer;
  readonly stored?: boolean;
  readonly declaredSize?: number;
}

function zip(parts: readonly Part[], prefix = Buffer.alloc(0)): ArrayBuffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name);
    const body = part.stored === true ? part.data : deflateRawSync(part.data);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(part.stored === true ? 0 : 8, 4);
    fields.writeUInt32LE(crc32(part.data), 10);
    fields.writeUInt32LE(body.length, 14);
    fields.writeUInt32LE(part.declaredSize ?? part.data.length, 18);
    fields.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\u0003\u0004'), fields, name, body]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from('PK\u0001\u0002\u0014\0'), fields, tail, name]));
    locals.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06_05_4b_50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([prefix, ...locals, central, end])).buffer;
}

const xml = (bytes: number) => Buffer.from(`<a>${' '.repeat(bytes - 7)}</a>`);
const { docxXmlBytes, workbookXmlBytes } = OFFICE_ARCHIVE_LIMITS;
const check = (source: ArrayBuffer) =>
  assertOfficeArchiveWithinLimits(source, docxXmlBytes, undefined);
const bomb = (bytes: number = docxXmlBytes) =>
  zip([{ name: 'word/document.xml', data: xml(bytes + 1) }]);

describe('Office archive limits', () => {
  it('opens a normal archive and a DOCX with a large stored image', async () => {
    await expect(check(zip([{ name: 'word/document.xml', data: xml(1000) }]))).resolves.toBe(
      undefined,
    );
    const image = Buffer.alloc(docxXmlBytes + 1, 0x89);
    await expect(
      check(
        zip([
          { name: 'word/document.xml', data: xml(1000) },
          { name: 'word/media/image1.png', data: image, stored: true },
        ]),
      ),
    ).resolves.toBe(undefined);
  });

  it('refuses a highly compressed XML part before either parser runs', async () => {
    const renderAsync = vi.fn(async () => undefined);
    const read = vi.fn(async () => ({ sheets: [] }));
    const source = bomb(workbookXmlBytes);
    expect(source.byteLength).toBeLessThan(100_000);
    await expect(
      createDocxPreviewAdapter({ renderAsync }).load(bomb(), { fileName: 'a.docx' }),
    ).rejects.toThrow('too large to preview');
    await expect(
      createWorkbookPreviewAdapter({ read }).load(source, { fileName: 'a.xlsx', format: 'xlsx' }),
    ).rejects.toThrow('too large to preview');
    expect(renderAsync).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('counts XML under another name and every entry together', async () => {
    const half = xml(docxXmlBytes / 2 + 1);
    await expect(
      check(
        zip([
          { name: 'word/a.bin', data: half },
          { name: 'word/b.bin', data: half },
        ]),
      ),
    ).rejects.toThrow('too large to preview');
  });

  it('refuses false declared sizes and shifted offsets', async () => {
    const data = xml(docxXmlBytes + 1);
    await expect(check(zip([{ name: 'a.xml', data, declaredSize: 100 }]))).rejects.toThrow(
      'could not be read',
    );
    await expect(
      check(zip([{ name: 'a.xml', data: xml(100) }], Buffer.from('prefix'))),
    ).rejects.toThrow('could not be read');
  });

  it('uses the declared sizes where the browser cannot inflate', async () => {
    vi.stubGlobal('DecompressionStream', undefined);
    try {
      await expect(check(zip([{ name: 'a.xml', data: xml(100) }]))).resolves.toBe(undefined);
      await expect(check(bomb())).rejects.toThrow('too large to preview');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
