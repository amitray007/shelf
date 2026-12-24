import { useEffect } from 'react';
import { useNavigation, useRevalidator } from 'react-router';

import { onDashboardSessionExpired } from './api.js';

/**
 * Sends an expired session to sign-in when an action finds it. Revalidation reruns the route
 * loaders, which own the redirect and its return path. Loaders that are already running redirect
 * by themselves, so this listens only while the router is idle.
 */
export function useSessionExpiryRedirect(): void {
  const navigation = useNavigation();
  const { revalidate, state } = useRevalidator();
  const idle = navigation.state === 'idle' && state === 'idle';
  useEffect(
    () => (idle ? onDashboardSessionExpired(() => void revalidate()) : undefined),
    [idle, revalidate],
  );
}
