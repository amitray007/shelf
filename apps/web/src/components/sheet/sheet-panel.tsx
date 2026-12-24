import { type ReactNode, useRef } from 'react';

import { usePhone } from './phone.js';
import { useSheet } from './use-sheet.js';

/** A side panel that a phone shows as a bottom sheet. Wider windows keep it in the page's layout. */
export function SheetPanel({
  children,
  onClose,
  open,
}: {
  readonly children: ReactNode;
  readonly onClose: () => void;
  readonly open: boolean;
}) {
  const phone = usePhone();
  const ref = useRef<HTMLDivElement>(null);
  useSheet(ref, open, onClose);
  return (
    <>
      <SheetScrim onClose={onClose} open={open} />
      <div className="sheet-panel" data-sheet={phone ? '' : undefined} hidden={!open} ref={ref}>
        {phone || open ? children : null}
      </div>
    </>
  );
}

/** The dimmed page behind a sheet. A tap on it closes the sheet; keyboards use Escape. */
export function SheetScrim({
  onClose,
  open,
}: {
  readonly onClose: () => void;
  readonly open: boolean;
}) {
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- Escape and the sheet's own close button are the keyboard paths.
    <div
      aria-hidden="true"
      className="sheet-scrim"
      data-open={open || undefined}
      onClick={onClose}
    />
  );
}
