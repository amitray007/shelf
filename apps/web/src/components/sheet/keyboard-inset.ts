/**
 * Publishes the height the software keyboard covers as `--keyboard-inset`. Android shrinks the page
 * instead (`interactive-widget` in index.html), so the value stays 0 there.
 */
export function trackKeyboardInset(): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const update = () => {
    const zoomed = viewport.scale > 1.01;
    const covered = zoomed ? 0 : window.innerHeight - viewport.height - viewport.offsetTop;
    document.documentElement.style.setProperty(
      '--keyboard-inset',
      `${Math.max(0, Math.round(covered))}px`,
    );
  };
  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
}
