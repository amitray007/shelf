import { useSyncExternalStore } from 'react';

/** The width where the phone layout ends. The `max-width: 680px` rules in the stylesheets match it. */
const phoneQuery = '(max-width: 680px)';

function subscribe(notify: () => void): () => void {
  const query = window.matchMedia(phoneQuery);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
}

/** Whether the window has the phone layout right now, for code outside rendering. */
export function isPhone(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.(phoneQuery).matches === true;
}

/** True while the window has the phone layout: a tab bar, bottom sheets, and rows instead of tables. */
export function usePhone(): boolean {
  return useSyncExternalStore(subscribe, isPhone, () => false);
}
