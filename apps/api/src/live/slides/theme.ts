import { readFile } from 'node:fs/promises';
import type { Config } from 'vega-lite';

interface SlideTheme {
  font: string;
  background: string;
  text: string;
  chart: Config;
}

let design: Promise<SlideTheme> | undefined;
export function theme(): Promise<SlideTheme> {
  const url = new URL('live/slides/theme.json', import.meta.resolve('@shelf/api'));
  return (design ??= readFile(url, 'utf8').then((value) => JSON.parse(value) as SlideTheme));
}
