import { replaceAddress } from '../components/sheet/sheet-history.js';

export function slideIdFromHash(hash: string): string | undefined {
  if (!hash.startsWith('#slide=')) return undefined;
  const id = hash.slice('#slide='.length);
  return /^[a-zA-Z0-9_-]{1,128}$/u.test(id) ? id : undefined;
}

export function reflectSlideInHash(id: string): void {
  const hash = `#slide=${id}`;
  if (window.location.hash !== hash) replaceAddress(hash);
}
