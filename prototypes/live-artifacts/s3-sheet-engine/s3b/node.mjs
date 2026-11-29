import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { measure, probe } from './run.ts';

const [engine, mode] = process.argv.slice(2);
const { open } = await import(`../.s3b/${engine}.node.cjs`).then((m) => m.default);
const make = await open((name) => readFile(new URL(`../.s3b/${name}`, import.meta.url)));
if (mode === 'probe') {
  console.log(JSON.stringify({ engine, probes: await probe(make) }));
} else {
  const { sample, close, ...timing } = await measure(make, 100_000);
  const rss = process.resourceUsage().maxRSS;
  close();
  const hash = createHash('sha256').update(JSON.stringify(sample)).digest('hex');
  console.log(JSON.stringify({ engine, round: Number(process.env.S3B_ROUND ?? 0), ...timing, rss, hash,
    errors: sample.filter((value) => value.startsWith('#') || value === 'undefined' || value === 'null').length,
    numericErrors: sample.filter((value) => value === '[object Object]').length }));
}
