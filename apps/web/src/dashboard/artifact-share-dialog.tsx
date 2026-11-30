import { Button } from '@cloudflare/kumo/components/button';
import { Select } from '@cloudflare/kumo/components/select';
import type {
  Artifact,
  ArtifactDefaultShares,
  ArtifactRevision,
  CommentPolicy,
  ShareManagementSummary,
} from '@shelf/contracts';
import { useEffect, useRef, useState } from 'react';

import { ordinal } from '../components/revision-label.js';
import { DashboardApiError, ensureArtifactDefaultShares, setShareCommentPolicy } from './api.js';
import { Modal, SecretReveal } from './dialogs.js';
import { ShareDialog } from './share-dialog.js';
import { shareSessionUsage } from './status.js';

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

export function ArtifactShareDialog({
  artifact,
  // oxlint-disable-next-line react/no-object-type-as-default-prop -- Keep the current per-render fallback and its identity.
  revisions = [artifact.latestRevision],
  open,
  onOpenChange,
}: {
  readonly artifact: Artifact;
  readonly revisions?: readonly ArtifactRevision[];
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [shares, setShares] = useState<ArtifactDefaultShares>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [policyBusy, setPolicyBusy] = useState<ReadonlySet<'protected' | 'public'>>(
    () => new Set(),
  );
  const policyBusyRef = useRef<Set<'protected' | 'public'>>(new Set());
  const [policyErrors, setPolicyErrors] = useState<Partial<Record<'protected' | 'public', string>>>(
    {},
  );

  useEffect(() => {
    if (!open || creating) return;
    const controller = new AbortController();
    setLoading(true);
    setShares(undefined);
    setError(undefined);
    setPolicyBusy(new Set());
    policyBusyRef.current = new Set();
    setPolicyErrors({});
    void ensureArtifactDefaultShares(artifact.workspaceId, artifact.artifactId, controller.signal)
      .then((defaults) => {
        if (!controller.signal.aborted) setShares(defaults);

        return undefined;
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setError(
          caught instanceof DashboardApiError ? caught.message : 'Share links could not load.',
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [artifact.artifactId, artifact.workspaceId, creating, open, retry]);

  const updatePolicy = async (share: ShareManagementSummary, commentPolicy: CommentPolicy) => {
    if (policyBusyRef.current.has(share.accessType)) return;
    policyBusyRef.current.add(share.accessType);
    setPolicyBusy((current) => new Set(current).add(share.accessType));
    setPolicyErrors((current) => ({ ...current, [share.accessType]: undefined }));
    try {
      const updated = await setShareCommentPolicy(
        artifact.workspaceId,
        share.shareId,
        commentPolicy,
      );
      setShares((current) => {
        if (current === undefined) return current;
        return {
          ...current,
          [share.accessType]: updated,
        } as ArtifactDefaultShares;
      });
    } catch (caught) {
      setPolicyErrors((current) => ({
        ...current,
        [share.accessType]:
          // oxlint-disable-next-line react/invariant -- Keep the error mapping for each share access type. The compiler misclassifies the caught value.
          caught instanceof DashboardApiError
            ? caught.message
            : 'Comments policy could not be updated.',
      }));
    } finally {
      setPolicyBusy((current) => {
        const next = new Set(current);
        next.delete(share.accessType);
        return next;
      });
      policyBusyRef.current.delete(share.accessType);
    }
  };

  if (creating) {
    return (
      <ShareDialog
        artifactId={artifact.artifactId}
        onOpenChange={(next) => {
          if (!next) {
            setCreating(false);
            onOpenChange(false);
          }
        }}
        open={open}
        revisions={revisions}
        workspaceId={artifact.workspaceId}
      />
    );
  }

  const shareCard = (share: ShareManagementSummary) => {
    const revisionLabel =
      share.target.mode === 'pinned' ? ordinal(share.target.revisionNumber) : 'Latest';
    return (
      <section className="latest-share-summary" aria-label={`${share.accessType} default link`}>
        <div className="latest-share-heading">
          <strong>{share.accessType === 'protected' ? 'Protected link' : 'Public link'}</strong>
          <time dateTime={share.createdAt}>
            {dateTimeFormatter.format(new Date(share.createdAt))}
          </time>
        </div>
        <dl className="share-dialog-metadata">
          <div>
            <dt>Revision</dt>
            <dd>{revisionLabel}</dd>
          </div>
          <div>
            <dt>Expires</dt>
            <dd>Never</dd>
          </div>
          {share.accessType === 'protected' ? (
            <div>
              <dt>Sessions</dt>
              <dd>{shareSessionUsage(share)}</dd>
            </div>
          ) : null}
        </dl>
        <div aria-busy={policyBusy.has(share.accessType)} className="share-policy-control">
          <Select<CommentPolicy>
            className="share-option-select"
            disabled={policyBusy.has(share.accessType)}
            label="Comments"
            onValueChange={(value) =>
              void updatePolicy(share, value === 'private' || value === 'shared' ? value : 'off')
            }
            renderValue={(value) =>
              value === 'private' ? 'Private' : value === 'shared' ? 'Shared' : 'Off'
            }
            value={share.commentPolicy ?? 'off'}
          >
            <Select.Option value="off">Off</Select.Option>
            <Select.Option value="private">Private</Select.Option>
            <Select.Option value="shared">Shared</Select.Option>
          </Select>
          {policyErrors[share.accessType] === undefined ? null : (
            <p aria-live="polite" className="form-error">
              {policyErrors[share.accessType]}
            </p>
          )}
        </div>
        <SecretReveal
          hint="This reusable default link stays available until you revoke it."
          label={share.accessType === 'protected' ? 'Protected URL' : 'Public URL'}
          value={new URL(share.url, window.location.origin).href}
        />
      </section>
    );
  };

  return (
    <Modal
      description={`Copy a permanent default link for ${artifact.name}, or create a custom one.`}
      onOpenChange={onOpenChange}
      open={open}
      size="xl"
      title="Share artifact"
    >
      <div className="dialog-form artifact-share-overview">
        {loading ? <p className="share-dialog-status">Loading share links…</p> : null}
        {error === undefined ? null : (
          <div className="share-dialog-error" role="alert">
            <p className="form-error">{error}</p>
            <Button onClick={() => setRetry((value) => value + 1)} size="sm" type="button">
              Try again
            </Button>
          </div>
        )}
        {shares === undefined ? null : (
          <div className="artifact-default-shares">
            {shareCard(shares.protected)}
            {shareCard(shares.public)}
          </div>
        )}
        <div className="dialog-actions">
          <Button onClick={() => onOpenChange(false)} type="button">
            Close
          </Button>
          <Button onClick={() => setCreating(true)} type="button" variant="primary">
            Create new link
          </Button>
        </div>
      </div>
    </Modal>
  );
}
