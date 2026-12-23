import { attachSheet } from './attach-sheet.js';
import { isPhone } from './phone.js';

/** Kumo menus, selects and popovers open in a positioner. Tooltips do too, and stay tooltips. */
const floating =
  '[data-side]:has(> [role="menu"], > [role="dialog"], > [role="presentation"] > [role="listbox"])';
const overlays = `${floating}, [role="dialog"]:not([data-side])`;

const openSheets = new Map<HTMLElement, () => void>();

function pressEscape(overlay: HTMLElement): void {
  if (!('open' in overlay.dataset)) return;
  overlay.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );
}

function triggerName(positioner: HTMLElement): string {
  const popup = positioner.querySelector('[role="menu"], [role="listbox"]');
  if (popup === null) return '';
  const trigger =
    document.querySelector(`[aria-controls="${CSS.escape(popup.id)}"]`) ??
    document.querySelector('[data-popup-open]');
  const label = trigger?.getAttribute('aria-label');
  if (label) return label;
  const labelledBy = trigger?.getAttribute('aria-labelledby');
  const labelText = labelledBy
    ?.split(' ')
    .map((id) => document.querySelector(`#${CSS.escape(id)}`)?.textContent ?? '')
    .join(' ')
    .trim();
  return labelText || trigger?.textContent?.trim() || '';
}

/** Menus and selects have no title or close control of their own, so their sheet gets one. */
function addHeader(positioner: HTMLElement, close: () => void): () => void {
  const header = document.createElement('div');
  header.className = 'sheet-header';
  const title = document.createElement('span');
  title.setAttribute('aria-hidden', 'true');
  title.textContent = triggerName(positioner);
  const button = document.createElement('button');
  button.type = 'button';
  // Escape closes the overlay from a keyboard; this control is for touch and touch screen readers.
  button.tabIndex = -1;
  button.className = 'sheet-close';
  button.setAttribute('aria-label', 'Close');
  button.addEventListener('click', close);
  header.append(title, button);
  positioner.prepend(header);
  return () => header.remove();
}

function openSheet(overlay: HTMLElement): void {
  const close = () => pressEscape(overlay);
  overlay.dataset.sheet = '';
  const removeHeader = overlay.matches(floating) ? addHeader(overlay, close) : undefined;
  const detach = attachSheet(overlay, close);
  openSheets.set(overlay, () => {
    detach();
    // A closing sheet keeps its header until it has left the screen.
    if (removeHeader !== undefined) window.setTimeout(removeHeader, 320);
  });
}

function openNewSheets(portal: HTMLElement): void {
  if (!isPhone()) return;
  for (const overlay of portal.querySelectorAll<HTMLElement>(overlays)) {
    if ('open' in overlay.dataset && !openSheets.has(overlay)) openSheet(overlay);
  }
}

function releaseClosedSheets(): void {
  for (const [overlay, release] of openSheets) {
    if (overlay.isConnected && 'open' in overlay.dataset) continue;
    openSheets.delete(overlay);
    release();
  }
}

/**
 * Turns every Kumo overlay into a bottom sheet on a phone. Kumo owns the overlay's state, focus and
 * scroll lock; this adds only what a phone expects around it, so no caller has to change.
 */
export function installOverlaySheets(): void {
  const portals = new WeakSet<Node>();
  const changes = new MutationObserver(() => {
    for (const node of document.body.children) {
      if (node instanceof HTMLElement && 'baseUiPortal' in node.dataset) {
        if (!portals.has(node)) {
          portals.add(node);
          changes.observe(node, {
            attributeFilter: ['data-open'],
            childList: true,
            subtree: true,
          });
        }
        openNewSheets(node);
      }
    }
    releaseClosedSheets();
  });
  changes.observe(document.body, { childList: true });
}
