import { Banner } from '@cloudflare/kumo/components/banner';
import type { ReactNode } from 'react';

// Every line becomes a DOM row, so many short lines cost as much as many characters. These caps
// keep the longest main-thread task under one second with room for slower devices.
const MAX_SOURCE_CHARACTERS = 500_000;
const MAX_SOURCE_LINES = 5_000;

export interface SourceExcerpt {
  readonly lineCount: number;
  readonly text: string;
  readonly truncated: boolean;
}

/** Returns the leading lines that a browser can render without freezing the page. */
export function sourceExcerpt(source: string): SourceExcerpt {
  let lineCount = 1;
  let lastBreak = -1;
  for (
    let index = source.indexOf('\n');
    index !== -1 && index <= MAX_SOURCE_CHARACTERS;
    index = source.indexOf('\n', index + 1)
  ) {
    if (lineCount === MAX_SOURCE_LINES && index + 1 < source.length) {
      return { lineCount, text: source.slice(0, index), truncated: true };
    }
    lineCount += 1;
    lastBreak = index;
  }
  if (source.length <= MAX_SOURCE_CHARACTERS) return { lineCount, text: source, truncated: false };
  return lastBreak === -1
    ? { lineCount: 1, text: source.slice(0, MAX_SOURCE_CHARACTERS), truncated: true }
    : { lineCount: lineCount - 1, text: source.slice(0, lastBreak), truncated: true };
}

export function SourceExcerptNotice({
  download,
  excerpt,
}: {
  readonly download?: ReactNode | undefined;
  readonly excerpt: SourceExcerpt;
}) {
  if (!excerpt.truncated) return null;
  const shown =
    excerpt.lineCount === 1
      ? `${excerpt.text.length.toLocaleString()} characters`
      : `${excerpt.lineCount.toLocaleString()} lines`;
  return (
    <Banner
      action={download}
      className="source-excerpt-notice"
      description="This file is too large to show in full. Download it to see the rest."
      size="sm"
      title={`Showing the first ${shown}`}
    />
  );
}
