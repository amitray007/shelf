/** Marks a component that keeps typed text which may not be in a field on screen. */
export const UNSAVED_TEXT_ATTRIBUTE = 'data-unsaved-text';

/** Whether leaving the page now would lose typed text. Live editors guard their own edits. */
export function holdsUnsavedText(page: Window): boolean {
  if (page.document.querySelector(`[${UNSAVED_TEXT_ATTRIBUTE}]`) !== null) return true;
  const fields = page.document.querySelectorAll<HTMLElement>(
    'textarea:not([readonly]), [contenteditable]:not([contenteditable="false"])',
  );
  return [...fields].some((field) => {
    const text = 'value' in field ? String(field.value) : field.textContent;
    return field.closest('.live-viewer') === null && (text ?? '').trim() !== '';
  });
}
