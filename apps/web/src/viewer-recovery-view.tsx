import { useEffect, useState } from 'react';
import { IncompleteShareLinkError } from './capability.js';
import { LoadingView, UnavailableView } from './components/boot-views.js';
import { isModuleLoadFailure } from './module-recovery.js';
import { recoverViewerOperation } from './viewer-recovery.js';
import { isTransientViewerFailure } from './viewer-retry.js';

export function ViewerRecoveryView({
  error,
  revalidate,
  readFailure,
  recoverable = true,
}: {
  readonly error: unknown;
  readonly revalidate: () => Promise<void>;
  readonly readFailure: () => unknown;
  /** False for render faults: revalidating would remount the same failing view in a loop. */
  readonly recoverable?: boolean;
}) {
  const loadFailed = isModuleLoadFailure(error);
  const transient = recoverable && !loadFailed && isTransientViewerFailure(error);
  const [recovering, setRecovering] = useState(transient);
  const [cycle, setCycle] = useState(0);
  useEffect(() => {
    if (!transient) return;
    const controller = new AbortController();
    let first = true;
    // oxlint-disable-next-line react/set-state-in-effect -- Start the recovery indicator with the first attempt for this mount.
    setRecovering(true);
    void recoverViewerOperation(async () => {
      if (first) {
        first = false;
        // oxlint-disable-next-line react/exhaustive-effect-dependencies -- One recovery window spans revalidation changes without restarting.
        throw error;
      }
      await revalidate();
      const failure = readFailure();
      if (failure !== undefined) throw failure;
    }, controller.signal).catch(() => {
      if (!controller.signal.aborted) setRecovering(false);
    });
    return () => controller.abort();
    // oxlint-disable-next-line react/exhaustive-deps -- Revalidation can change the error within a single recovery window.
  }, [cycle]);
  useEffect(() => {
    const recover = () => {
      if (transient && !recovering) setCycle((value) => value + 1);
    };
    const visible = () => {
      if (document.visibilityState === 'visible') recover();
    };
    window.addEventListener('online', recover);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('online', recover);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [transient, recovering]);
  if (transient && recovering) return <LoadingView />;
  return (
    <UnavailableView
      incompleteLink={error instanceof IncompleteShareLinkError}
      loadFailed={loadFailed}
    />
  );
}
