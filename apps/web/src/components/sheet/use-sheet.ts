import { type RefObject, useEffect, useEffectEvent, useRef } from 'react';

import { attachSheet } from './attach-sheet.js';
import { usePhone } from './phone.js';

const openSheets: HTMLElement[] = [];
const overlays = '[role="listbox"], [role="menu"], [role="dialog"]';

/** Escape closes the front sheet only, after any menu or dialog above it. */
function closeOnEscape(sheet: HTMLElement, close: () => void): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (openSheets.at(-1) !== sheet) return;
    const inFront = [...document.querySelectorAll(overlays)].some(
      (overlay) =>
        !overlay.contains(sheet) &&
        overlay.getClientRects().length > 0 &&
        getComputedStyle(overlay).visibility === 'visible',
    );
    if (inFront) return;
    event.preventDefault();
    close();
  };
  openSheets.push(sheet);
  document.addEventListener('keydown', onKeyDown);
  return () => {
    openSheets.splice(openSheets.indexOf(sheet), 1);
    document.removeEventListener('keydown', onKeyDown);
  };
}

/** Takes everything beside the sheet out of reach, and returns the call that brings it back. */
function holdBackground(sheet: HTMLElement): () => void {
  const held: HTMLElement[] = [];
  for (let node = sheet; node !== document.body;) {
    const parent = node.parentElement;
    if (parent === null) break;
    for (const sibling of parent.children) {
      if (sibling === node || !(sibling instanceof HTMLElement) || sibling.inert) continue;
      if (sibling.matches('.sheet-scrim, [data-base-ui-portal], [data-sheet]')) continue;
      sibling.inert = true;
      held.push(sibling);
    }
    node = parent;
  }
  return () => {
    for (const element of held) element.inert = false;
  };
}

/**
 * Makes one of Shelf's own panels a modal bottom sheet while it is open on a phone: drag and Android
 * back close it, the page behind it is out of reach, and focus returns to where it was.
 */
export function useSheet(
  sheet: RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void,
): void {
  const phone = usePhone();
  const close = useEffectEvent(onClose);
  const opener = useRef<Element | null>(null);
  useEffect(() => {
    const element = sheet.current;
    if (!phone || !open || element === null) return;
    opener.current ??= document.activeElement;
    const release = holdBackground(element);
    const detach = attachSheet(element, () => close());
    const stopEscape = closeOnEscape(element, () => close());
    if (!element.contains(document.activeElement)) {
      element.setAttribute('tabindex', '-1');
      element.focus({ preventScroll: true });
    }
    return () => {
      detach();
      stopEscape();
      release();
    };
  }, [open, phone, sheet]);

  // Separate, so that turning the phone while typing leaves the focus in the sheet.
  useEffect(() => {
    const element = sheet.current;
    if (!open || element === null) return;
    return () => {
      const origin = opener.current;
      opener.current = null;
      const active = document.activeElement;
      const lost = active === null || active === document.body || element.contains(active);
      if (lost && origin instanceof HTMLElement && !element.contains(origin)) {
        origin.focus({ preventScroll: true });
      }
    };
  }, [open, sheet]);
}
