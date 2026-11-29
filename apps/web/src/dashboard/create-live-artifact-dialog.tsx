import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import { type LiveType, PUBLISHER_METADATA_LIMITS } from '@shelf/contracts';
import { type FormEvent, useEffect, useRef, useState } from 'react';

import { createLiveArtifact, DashboardApiError, loadLiveFeatureFlags } from './api.js';
import { Modal } from './dialogs.js';
import { liveArtifactTypes } from './live-artifact-types.js';

export function CreateLiveArtifactDialog({
  workspaceId,
  onCreated,
  onClose,
}: {
  readonly workspaceId: string;
  readonly onCreated: (artifactId: string) => void;
  readonly onClose: () => void;
}) {
  const [flags, setFlags] = useState({ boardsEnabled: false, sheetsEnabled: false });
  const [liveType, setLiveType] = useState<LiveType>('doc');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void loadLiveFeatureFlags(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setFlags(result);
        return undefined;
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setError('Optional artifact types could not load. Reopen this dialog to retry.');
        }
      });
    return () => controller.abort();
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || title.trim() === '' || description.trim() === '') return;
    setBusy(true);
    setError(undefined);
    try {
      const created = await createLiveArtifact({
        workspaceId,
        liveType,
        title: title.trim(),
        description: description.trim(),
      });
      onCreated(created.artifactId);
    } catch (caught) {
      setError(caught instanceof DashboardApiError ? caught.message : 'Artifact creation failed.');
      setBusy(false);
    }
  };

  const types = liveArtifactTypes.filter(({ value }) => {
    if (value === 'board') return flags.boardsEnabled;
    if (value === 'sheet') return flags.sheetsEnabled;
    return true;
  });

  return (
    <Modal
      canClose={!busy}
      description="Choose a type and name your artifact."
      initialFocus={titleRef}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open
      title="New live artifact"
    >
      <form className="dialog-form" onSubmit={(event) => void submit(event)}>
        <Select<LiveType>
          disabled={busy}
          label="Type"
          onValueChange={(value) => {
            if (value !== null) setLiveType(value);
          }}
          renderValue={(value) => types.find((type) => type.value === value)?.label}
          value={liveType}
        >
          {types.map(({ value, label }) => (
            <Select.Option key={value} value={value}>
              {label}
            </Select.Option>
          ))}
        </Select>
        <Input
          disabled={busy}
          label="Title"
          maxLength={255}
          onChange={(event) => setTitle(event.currentTarget.value)}
          ref={titleRef}
          required
          value={title}
        />
        <Input
          disabled={busy}
          label="Description"
          maxLength={PUBLISHER_METADATA_LIMITS.maxValueLength}
          onChange={(event) => setDescription(event.currentTarget.value)}
          required
          value={description}
        />
        {error === undefined ? null : (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <Button disabled={busy} onClick={onClose} type="button">
            Cancel
          </Button>
          <Button
            disabled={busy || title.trim() === '' || description.trim() === ''}
            loading={busy}
            type="submit"
            variant="primary"
          >
            Create artifact
          </Button>
        </div>
      </form>
    </Modal>
  );
}
