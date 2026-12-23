import { type RefObject, useEffect, useEffectEvent } from 'react';

import { isPhone } from '../sheet/phone.js';

export interface PinchPoint {
  readonly x: number;
  readonly y: number;
}

export function pinchScale(
  startScale: number,
  startDistance: number,
  distance: number,
  min: number,
  max: number,
): number {
  if (startDistance <= 0 || distance <= 0) return startScale;
  return Math.min(max, Math.max(min, (startScale * distance) / startDistance));
}

/** The scroll position that keeps the content under `focal` in place after it grows by `ratio`. */
export function anchoredScroll(scroll: number, focal: number, ratio: number): number {
  return (scroll + focal) * ratio - focal;
}

/** Two-finger zoom on a phone. The element keeps one-finger panning through `touch-action`. */
export function usePinch(
  target: RefObject<HTMLElement | null>,
  handlers: {
    readonly start: () => number;
    readonly move: (startScale: number, ratio: number, midpoint: PinchPoint) => void;
    readonly end?: () => void;
  },
): void {
  const start = useEffectEvent(handlers.start);
  const move = useEffectEvent(handlers.move);
  const end = useEffectEvent(() => handlers.end?.());

  useEffect(() => {
    const element = target.current;
    if (element === null) return;
    let pinch: { readonly distance: number; readonly scale: number } | undefined;
    const spread = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

    const onStart = (event: TouchEvent) => {
      const [a, b] = [event.touches[0], event.touches[1]];
      if (a === undefined || b === undefined || !isPhone()) return;
      pinch = { distance: spread(a, b), scale: start() };
    };
    const onMove = (event: TouchEvent) => {
      const [a, b] = [event.touches[0], event.touches[1]];
      if (pinch === undefined || a === undefined || b === undefined || pinch.distance <= 0) return;
      if (event.cancelable) event.preventDefault();
      move(pinch.scale, spread(a, b) / pinch.distance, {
        x: (a.clientX + b.clientX) / 2,
        y: (a.clientY + b.clientY) / 2,
      });
    };
    const onEnd = (event: TouchEvent) => {
      if (pinch === undefined || event.touches.length > 1) return;
      pinch = undefined;
      end();
    };

    element.addEventListener('touchstart', onStart, { passive: true });
    element.addEventListener('touchmove', onMove, { passive: false });
    element.addEventListener('touchend', onEnd);
    element.addEventListener('touchcancel', onEnd);
    return () => {
      element.removeEventListener('touchstart', onStart);
      element.removeEventListener('touchmove', onMove);
      element.removeEventListener('touchend', onEnd);
      element.removeEventListener('touchcancel', onEnd);
    };
  }, [target]);
}
