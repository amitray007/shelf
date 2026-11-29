import { Switch } from '@cloudflare/kumo/components/switch';
import type { LiveEditMode } from '@shelf/contracts';
import { useId, useState } from 'react';

import { DashboardApiError, setLiveEditMode } from './api.js';

export function LiveEditModeControl({
  artifactId,
  initialMode,
}: {
  readonly artifactId: string;
  readonly initialMode: LiveEditMode;
}) {
  const descriptionId = useId();
  const [mode, setMode] = useState(initialMode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const change = async (locked: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      setMode(await setLiveEditMode(artifactId, locked ? 'locked' : 'open'));
    } catch (caught) {
      setError(
        caught instanceof DashboardApiError ? caught.message : 'Edit mode could not be saved.',
      );
    }
    setBusy(false);
  };

  return (
    <div className="live-artifact-settings">
      <Switch
        aria-describedby={descriptionId}
        checked={mode === 'locked'}
        disabled={busy}
        label="Lock browser editing"
        onCheckedChange={(checked) => void change(checked)}
      />
      <p id={descriptionId}>
        When locked, people can view the artifact. Authorized agents can still edit it.
      </p>
      {error === undefined ? null : (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
