/**
 * The Office parsers expand a ZIP and parse it on the main thread, so a small file can freeze the
 * tab. This measures what the central directory, which both parsers follow, really expands to.
 */
export const OFFICE_ARCHIVE_LIMITS = {
  /** XML parts cost parsing time. docx-preview also builds a DOM, so 16 MiB takes it seconds. */
  docxXmlBytes: 16 * 1024 * 1024,
  workbookXmlBytes: 32 * 1024 * 1024,
  /** Images, fonts, and other parts are only copied. */
  otherBytes: 256 * 1024 * 1024,
} as const;

const TOO_LARGE = 'This file is too large to preview once unpacked. Download it to see it.';
const UNREADABLE = 'This file could not be read. Download it to see it.';

const END_SIGNATURE = 0x06_05_4b_50;
const ZIP64_LOCATOR_SIGNATURE = 0x07_06_4b_50;
const ZIP64_END_SIGNATURE = 0x06_06_4b_50;
const ENTRY_SIGNATURE = 0x02_01_4b_50;
const LOCAL_SIGNATURE = 0x04_03_4b_50;
const MAX16 = 0xff_ff;
const MAX32 = 0xff_ff_ff_ff;
/** Small input slices bound how much one inflate step can produce. */
const INPUT_SLICE = 16 * 1024;

interface ArchiveEntry {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly offset: number;
}

function uint64(view: DataView, at: number): number {
  return view.getUint32(at, true) + view.getUint32(at + 4, true) * 2 ** 32;
}

/** Zip64 stores the values that do not fit in 32 bits in extra field 1, in this order. */
function zip64Values(view: DataView, start: number, end: number, values: number[]): number[] {
  if (!values.includes(MAX32)) return values;
  for (let at = start; at + 4 <= end; at += 4 + view.getUint16(at + 2, true)) {
    if (view.getUint16(at, true) !== 1) continue;
    let next = at + 4;
    return values.map((value) => {
      if (value !== MAX32) return value;
      next += 8;
      return uint64(view, next - 8);
    });
  }
  throw new Error(UNREADABLE);
}

/**
 * Returns undefined for bytes that are not a ZIP, which both parsers reject themselves. Throws on
 * any layout that the parsers could read differently, such as bytes in front of the archive.
 */
function centralDirectory(view: DataView): readonly ArchiveEntry[] | undefined {
  let end = view.byteLength - 4;
  while (end >= 0 && view.getUint32(end, true) !== END_SIGNATURE) end -= 1;
  if (end < 0) return undefined;
  let count = view.getUint16(end + 10, true);
  let length = view.getUint32(end + 12, true);
  let start = view.getUint32(end + 16, true);
  if (view.getUint16(end + 8, true) !== count) throw new Error(UNREADABLE);
  let directoryEnd = end;
  if (end >= 20 && view.getUint32(end - 20, true) === ZIP64_LOCATOR_SIGNATURE) {
    directoryEnd = uint64(view, end - 12);
    if (view.getUint32(directoryEnd, true) !== ZIP64_END_SIGNATURE) throw new Error(UNREADABLE);
    const wide = [32, 40, 48].map((at) => uint64(view, directoryEnd + at)) as [
      number,
      number,
      number,
    ];
    // JSZip reads the 32-bit fields and fflate the 64-bit ones, so the two must agree.
    if (
      (count !== MAX16 && count !== wide[0]) ||
      (length !== MAX32 && length !== wide[1]) ||
      (start !== MAX32 && start !== wide[2])
    ) {
      throw new Error(UNREADABLE);
    }
    [count, length, start] = wide;
  }
  if (start + length !== directoryEnd) throw new Error(UNREADABLE);

  const entries: ArchiveEntry[] = [];
  let at = start;
  while (at < directoryEnd) {
    if (view.getUint32(at, true) !== ENTRY_SIGNATURE) throw new Error(UNREADABLE);
    const nameStart = at + 46;
    const extraStart = nameStart + view.getUint16(at + 28, true);
    const extraEnd = extraStart + view.getUint16(at + 30, true);
    const [size, compressedSize, offset] = zip64Values(view, extraStart, extraEnd, [
      view.getUint32(at + 24, true),
      view.getUint32(at + 20, true),
      view.getUint32(at + 42, true),
    ]) as [number, number, number];
    const name = new TextDecoder().decode(
      new Uint8Array(view.buffer, nameStart, extraStart - nameStart),
    );
    entries.push({ name, method: view.getUint16(at + 10, true), compressedSize, size, offset });
    at = extraEnd + view.getUint16(at + 32, true);
  }
  if (at !== directoryEnd || entries.length !== count) throw new Error(UNREADABLE);
  return entries;
}

function entryData(view: DataView, entry: ArchiveEntry): Uint8Array<ArrayBuffer> {
  if (view.getUint32(entry.offset, true) !== LOCAL_SIGNATURE) throw new Error(UNREADABLE);
  const start =
    entry.offset +
    30 +
    view.getUint16(entry.offset + 26, true) +
    view.getUint16(entry.offset + 28, true);
  return new Uint8Array(view.buffer as ArrayBuffer, start, entry.compressedSize);
}

function inflater(): DecompressionStream | undefined {
  try {
    return new DecompressionStream('deflate-raw');
  } catch {
    return undefined;
  }
}

/** A DOCX relationship can name any part as XML, so the content counts too, not only the name. */
function startsLikeXml(bytes: Uint8Array): boolean {
  // Skips white space and a UTF-8 byte order mark.
  const first = bytes.find((byte) => ![9, 10, 13, 32, 0xef, 0xbb, 0xbf].includes(byte));
  return first === undefined || first === 0x3c;
}

/** Inflates one entry and stops as soon as it passes its declared size or the room left. */
async function measureDeflated(
  data: Uint8Array<ArrayBuffer>,
  stream: DecompressionStream,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly bytes: number; readonly xml: boolean }> {
  let sent = 0;
  const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (sent >= data.length) return controller.close();
      controller.enqueue(data.subarray(sent, (sent += INPUT_SLICE)));
    },
  });
  const reader = input.pipeThrough(stream).getReader();
  let bytes = 0;
  let xml = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return { bytes, xml };
      if (bytes === 0) xml = startsLikeXml(value);
      bytes += value.length;
      if (bytes > limit) return { bytes, xml };
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** Throws before a parser runs if the archive expands past a limit or cannot be measured. */
export async function assertOfficeArchiveWithinLimits(
  source: ArrayBuffer,
  maxXmlBytes: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  let entries: readonly ArchiveEntry[] | undefined;
  const view = new DataView(source);
  try {
    entries = centralDirectory(view);
  } catch {
    // Offsets that point outside the file surface here as a RangeError.
    throw new Error(UNREADABLE);
  }
  if (entries === undefined) return;

  const total = { xml: 0, other: 0 };
  const count = (xml: boolean, bytes: number) => {
    total[xml ? 'xml' : 'other'] += bytes;
    if (total.xml > maxXmlBytes || total.other > OFFICE_ARCHIVE_LIMITS.otherBytes) {
      throw new Error(TOO_LARGE);
    }
  };
  const named = (entry: ArchiveEntry) => /\.(?:xml|rels)$/iu.test(entry.name);

  // Declared sizes reject early. They can be false, so every entry is measured after this.
  for (const entry of entries) count(named(entry), entry.size);
  total.xml = 0;
  total.other = 0;

  for (const entry of entries) {
    signal?.throwIfAborted();
    let measured: { readonly bytes: number; readonly xml: boolean };
    try {
      const data = entryData(view, entry);
      if (entry.method === 0) {
        measured = { bytes: data.length, xml: startsLikeXml(data.subarray(0, 64)) };
      } else {
        const stream = inflater();
        // A browser without raw inflate keeps the declared-size check above.
        if (stream === undefined) return;
        if (entry.method !== 8) throw new Error(UNREADABLE);
        measured = await measureDeflated(data, stream, entry.size, signal);
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw new Error(UNREADABLE, { cause: error });
    }
    if (measured.bytes !== entry.size) throw new Error(UNREADABLE);
    count(named(entry) || (entry.size > 0 && measured.xml), measured.bytes);
  }
}
