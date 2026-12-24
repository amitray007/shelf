export function parseClipboard(text: string): string[][] {
  // A quote that does not enclose the whole cell is ordinary text, such as `5" pipe`.
  const field = /(?:"((?:[^"]|"")*)"(?=[\t\r\n]|$)|([^\t\r\n]*))(\t|\r\n|\n|\r|$)/uy;
  const records: string[][] = [];
  let record: string[] = [];
  let delimiter: string | undefined;
  do {
    const match = field.exec(text);
    record.push(match?.[1]?.replaceAll('""', '"') ?? match?.[2] ?? '');
    delimiter = match?.[3];
    if (delimiter === '\t') continue;
    records.push(record);
    record = [];
  } while (delimiter && (delimiter === '\t' || field.lastIndex < text.length));
  return records;
}

export function formatClipboard(records: readonly (readonly string[])[]): string {
  return records
    .map((record) =>
      record
        .map((value) => (/^"|[\t\r\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value))
        .join('\t'),
    )
    .join('\n');
}
