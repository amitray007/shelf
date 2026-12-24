const notXml = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

/** Drops the characters that no XML 1.0 document can hold. */
export function xmlText(value: string): string {
  return value.replace(notXml, '');
}
