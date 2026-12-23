import { type RefObject, useEffect, useEffectEvent } from 'react';

import { attachSheet } from './attach-sheet.js';
import { usePhone } from './phone.js';

/** Phone gestures for a sheet that Shelf renders itself, while it is open. */
export function useSheet(
  sheet: RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void,
): void {
  const phone = usePhone();
  const close = useEffectEvent(onClose);
  useEffect(() => {
    if (!phone || !open || sheet.current === null) return;
    return attachSheet(sheet.current, () => close());
  }, [open, phone, sheet]);
}
