import { finished } from 'node:stream/promises';
import { LIVE_XLSX_IMPORT_BYTES } from '@shelf/contracts';
import { fromBufferPromise, type Entry, type ZipFile } from 'yauzl';

const mib = 1024 * 1024;
const entryLimit = 256;
const totalLimit = 50 * mib;
const entrySizeLimit = 16 * mib;
const ratioLimit = 200;

class ArchiveError extends Error {
  override name = 'ArchiveError';
}

function checkEntry(entry: Entry) {
  const { compressedSize, uncompressedSize } = entry;
  if (uncompressedSize > entrySizeLimit)
    throw new ArchiveError('An XLSX archive entry exceeds 16 MiB expanded.');
  if (uncompressedSize > compressedSize * ratioLimit)
    throw new ArchiveError('An XLSX archive entry exceeds the 200:1 expansion ratio.');
}

async function verifyEntry(zip: ZipFile, entry: Entry) {
  const local = await zip.readLocalFileHeaderPromise(entry);
  if (
    local.compressionMethod !== entry.compressionMethod ||
    local.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
    !local.fileName.equals(entry.fileNameRaw)
  )
    throw new ArchiveError('The XLSX archive has conflicting entry headers.');
  // Stream one entry at a time so the archive reader verifies actual expansion with bounded memory.
  const stream = await zip.openReadStreamPromise(entry);
  const completion = finished(stream, { cleanup: true });
  stream.resume();
  await completion;
}

export async function validateXlsxArchive(bytes: Uint8Array) {
  if (bytes.byteLength > LIVE_XLSX_IMPORT_BYTES)
    throw new ArchiveError('The compressed XLSX workbook exceeds 10 MiB.');
  let zip: ZipFile | undefined;
  try {
    zip = await fromBufferPromise(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      validateEntrySizes: true,
      strictFileNames: true,
    });
    if (zip.entryCount > entryLimit)
      throw new ArchiveError('The XLSX archive contains more than 256 entries.');
    let total = 0;
    let worksheets = 0;
    const entries = new Map<string, Entry>();
    for await (const entry of zip.eachEntry()) {
      checkEntry(entry);
      total += entry.uncompressedSize;
      if (total > totalLimit) throw new ArchiveError('The XLSX archive exceeds 50 MiB expanded.');
      if (entries.has(entry.fileName))
        throw new ArchiveError('The XLSX archive contains duplicate entry names.');
      entries.set(entry.fileName, entry);
      if (/^xl\/worksheets\/[^/]+\.xml$/iu.test(entry.fileName)) worksheets++;
      if (worksheets > 1)
        throw new ArchiveError('Import an XLSX workbook with exactly one worksheet.');
    }
    for (const entry of entries.values()) await verifyEntry(zip, entry);
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    throw new ArchiveError(
      'The XLSX archive is invalid or its expanded size does not match its directory.',
    );
  } finally {
    zip?.close();
  }
}
