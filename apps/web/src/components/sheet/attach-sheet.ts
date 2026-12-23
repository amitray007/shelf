import { sheetCloses, sheetOffset } from './sheet-drag.js';

interface CloseWatcherLike extends EventTarget {
  destroy(): void;
}

interface Drag {
  readonly startX: number;
  readonly startY: number;
  /** Undecided until the finger moves; a sideways or upward move leaves the gesture to the browser. */
  held: boolean;
  offset: number;
  y: number;
  at: number;
  /** Pixels per millisecond, downward. */
  speed: number;
}

/** Controls that own a downward drag themselves. */
const ownsDrag = 'input[type="range"], canvas, [data-separator], [data-sheet-no-drag]';
/** A finger that rested this long before it lifted throws nothing. */
const RESTED_MS = 80;

let escapePressedAt = -Infinity;
let watchingEscape = false;

function watchEscape(): void {
  if (watchingEscape) return;
  watchingEscape = true;
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && event.isTrusted) escapePressedAt = performance.now();
    },
    { capture: true },
  );
}

/** The touched elements from the finger up to the sheet, including those in a shadow tree. */
function touchedInside(event: TouchEvent, sheet: HTMLElement): Element[] {
  const path = event.composedPath();
  return path
    .slice(0, path.indexOf(sheet) + 1)
    .filter((node): node is Element => node instanceof Element);
}

/** Follows a downward drag anywhere on the sheet that has nothing left to scroll. */
function followDrag(sheet: HTMLElement, close: () => void, signal: AbortSignal): void {
  let drag: Drag | undefined;

  const settle = () => {
    delete sheet.dataset.sheetDragging;
    sheet.style.removeProperty('--sheet-offset');
  };
  const start = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (drag?.held === true) settle();
    drag = undefined;
    if (touch === undefined || event.touches.length > 1) return;
    if (touchedInside(event, sheet).some((element) => element.matches(ownsDrag))) return;
    drag = {
      startX: touch.clientX,
      startY: touch.clientY,
      held: false,
      offset: 0,
      y: touch.clientY,
      at: event.timeStamp,
      speed: 0,
    };
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (drag === undefined || touch === undefined) return;
    const down = touch.clientY - drag.startY;
    if (!drag.held) {
      const across = Math.abs(touch.clientX - drag.startX);
      if (down === 0 && across === 0) return;
      if (
        !event.cancelable ||
        down <= across ||
        touchedInside(event, sheet).some((element) => element.scrollTop > 0)
      ) {
        drag = undefined;
        return;
      }
      drag.held = true;
      sheet.dataset.sheetDragging = '';
    }
    event.preventDefault();
    drag.offset = sheetOffset(down, sheet.offsetHeight);
    const elapsed = event.timeStamp - drag.at;
    if (elapsed > 0) drag.speed = (touch.clientY - drag.y) / elapsed;
    drag.y = touch.clientY;
    drag.at = event.timeStamp;
    sheet.style.setProperty('--sheet-offset', `${drag.offset}px`);
  };
  const end = (event: TouchEvent) => {
    const released = drag;
    drag = undefined;
    if (released?.held !== true) return;
    const speed = event.timeStamp - released.at > RESTED_MS ? 0 : released.speed;
    if (event.type === 'touchcancel' || !sheetCloses(released.offset, speed, sheet.offsetHeight)) {
      settle();
      return;
    }
    delete sheet.dataset.sheetDragging;
    close();
    // The closing style takes over from the released position. A sheet that may not close returns.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!signal.aborted) settle();
      }),
    );
  };

  sheet.addEventListener('touchstart', start, { passive: true, signal });
  sheet.addEventListener('touchmove', move, { passive: false, signal });
  sheet.addEventListener('touchend', end, { signal });
  sheet.addEventListener('touchcancel', end, { signal });
}

/**
 * Sends the Android back button or gesture to the sheet before it leaves the page. The platform keeps
 * the stack of open sheets, so browser history and the router stay untouched.
 */
function followBack(close: () => void, signal: AbortSignal): void {
  const Watcher = (window as { CloseWatcher?: new () => CloseWatcherLike }).CloseWatcher;
  if (Watcher === undefined) return;
  watchEscape();
  let watcher: CloseWatcherLike;
  const arm = () => {
    watcher = new Watcher();
    watcher.addEventListener('close', () => {
      // Escape also reaches the overlay's own key handler, which has already closed the right one.
      if (performance.now() - escapePressedAt > RESTED_MS) close();
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!signal.aborted) arm();
        }),
      );
    });
  };
  arm();
  signal.addEventListener('abort', () => watcher.destroy());
}

/** Gives an open bottom sheet its phone gestures. Call the returned function when the sheet closes. */
export function attachSheet(sheet: HTMLElement, close: () => void): () => void {
  const controller = new AbortController();
  delete sheet.dataset.sheetDragging;
  sheet.style.removeProperty('--sheet-offset');
  followDrag(sheet, close, controller.signal);
  followBack(close, controller.signal);
  return () => controller.abort();
}
