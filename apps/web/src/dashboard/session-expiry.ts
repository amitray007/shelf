import { useEffect } from 'react';
import { useNavigation, useRevalidator } from 'react-router';

import { holdsUnsavedText } from '../unsaved-text.js';
import { onDashboardSessionExpired } from './api.js';

/**
 * Sends an expired session to sign-in when an action finds it. Revalidation reruns the route
 * loaders, which own the redirect and its return path. Loaders that are already running redirect
 * by themselves, so this listens only while the router is idle. A page with unsaved text stays
 * open, and the failed action tells the user to sign in again.
 */
export function useSessionExpiryRedirect(): void {
  const navigation = useNavigation();
  const { revalidate, state } = useRevalidator();
  const idle = navigation.state === 'idle' && state === 'idle';
  useEffect(
    () =>
      idle
        ? onDashboardSessionExpired(() => {
            if (!holdsUnsavedText(window)) void revalidate();
          })
        : undefined,
    [idle, revalidate],
  );
}
