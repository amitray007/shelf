import { useEffect } from 'react';
import { useBlocker } from 'react-router';

const SAVE_GRACE_MS = 500;

/** Holds navigation while edits are unconfirmed, and lets it continue once they are saved. */
export function useUnsavedEditsGuard(unsaved: boolean) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      unsaved && currentLocation.pathname !== nextLocation.pathname,
  );

  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (!unsaved) {
      blocker.proceed();
      return;
    }
    // Most saves finish within this time, so quick navigation needs no question.
    const timer = setTimeout(() => {
      // oxlint-disable-next-line no-alert -- Matches the browser's own prompt on tab close.
      if (window.confirm('Your last edits are not saved yet. Leave and lose them?'))
        blocker.proceed();
      else blocker.reset();
    }, SAVE_GRACE_MS);
    return () => clearTimeout(timer);
  }, [blocker, unsaved]);
}
