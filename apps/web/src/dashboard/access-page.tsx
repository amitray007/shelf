import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Empty } from '@cloudflare/kumo/components/empty';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { DotsThreeIcon } from '@phosphor-icons/react/DotsThree';
import type {
  DashboardCredentialAction,
  DashboardCredentialGrant,
  DashboardCredentialIssue,
  DashboardCredentialPage,
  DashboardCredentialSummary,
  DashboardSession,
  DashboardWorkspace,
} from '@shelf/contracts';
import { type FormEvent, useRef, useState } from 'react';
import { Link, useLoaderData, useParams, useRevalidator, useRouteLoaderData } from 'react-router';

import {
  createDashboardCredential,
  DashboardApiError,
  revokeDashboardCredential,
  updateDashboardCredentialGrants,
} from './api.js';
import { Modal, SecretReveal } from './dialogs.js';
import { useManagedStatus } from './status.js';
import './access.css';

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function dateTime(value: string | null): string {
  if (value === null) return 'Never';
  return dateTimeFormatter.format(new Date(value));
}

type GrantKey = `${string}\u0000${DashboardCredentialAction}`;

function grantKey(workspaceId: string, action: DashboardCredentialAction): GrantKey {
  return `${workspaceId}\u0000${action}`;
}

const grantCopy: Record<DashboardCredentialAction, { label: string; description: string }> = {
  'file.publish': {
    label: 'Publish files',
    description: 'Create artifacts and publish new revisions.',
  },
  'live.edit': {
    label: 'Edit live artifacts',
    description: 'Create and edit live artifacts, save checkpoints, and change edit mode.',
  },
  'live.push': {
    label: 'Push live data',
    description: 'Push rows to existing live data slots.',
  },
  'revision.read': {
    label: 'Read revisions',
    description: 'Read artifact metadata and immutable content.',
  },
};

function GrantPicker({
  description,
  disabled = false,
  onChange,
  selected,
  workspaces,
}: {
  readonly description: string;
  readonly disabled?: boolean;
  readonly onChange: (
    workspaceId: string,
    action: DashboardCredentialAction,
    checked: boolean,
  ) => void;
  readonly selected: ReadonlySet<GrantKey>;
  readonly workspaces: readonly DashboardWorkspace[];
}) {
  return (
    <fieldset className="grant-fieldset" disabled={disabled}>
      <legend className="field-label">Permissions</legend>
      <p>{description}</p>
      {workspaces.map((workspace) => (
        <div className="grant-workspace" key={workspace.workspaceId}>
          <div className="grant-workspace-heading">
            <span>Workspace</span>
            <code title={workspace.workspaceId}>{workspace.workspaceId}</code>
          </div>
          <div className="grant-actions">
            {workspace.actions.map((action) => (
              <div className="grant-action" key={action}>
                <Checkbox
                  checked={selected.has(grantKey(workspace.workspaceId, action))}
                  controlFirst
                  label={grantCopy[action].label}
                  onCheckedChange={(checked) => onChange(workspace.workspaceId, action, checked)}
                />
                <span>{grantCopy[action].description}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </fieldset>
  );
}

function useGrantSelection(initial: DashboardCredentialGrant[] = []) {
  const [selected, setSelected] = useState(
    () => new Set(initial.map(({ workspaceId, action }) => grantKey(workspaceId, action))),
  );
  const selectGrant = (
    workspaceId: string,
    action: DashboardCredentialAction,
    checked: boolean,
  ) => {
    const key = grantKey(workspaceId, action);
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  return { selected, selectGrant, clearSelection: () => setSelected(new Set()) };
}

function selectedGrants(
  workspaces: readonly DashboardWorkspace[],
  selected: ReadonlySet<GrantKey>,
): DashboardCredentialGrant[] {
  return workspaces.flatMap(({ workspaceId, actions }) =>
    actions
      .filter((action) => selected.has(grantKey(workspaceId, action)))
      .map((action) => ({ workspaceId, action })),
  );
}

function CredentialGrantBadges({
  credential,
  workspaceId,
}: {
  readonly credential: DashboardCredentialSummary;
  readonly workspaceId: string;
}) {
  return (
    <div className="grant-list">
      {credential.grants
        .filter((grant) => grant.workspaceId === workspaceId)
        .map((grant) => (
          <span className="grant-badge" key={grant.action} title={grant.action}>
            {grantCopy[grant.action].label}
          </span>
        ))}
    </div>
  );
}

function IssueCredentialDialog({
  session,
  workspaceId,
  open,
  onOpenChange,
}: {
  readonly session: DashboardSession;
  readonly workspaceId: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const revalidator = useRevalidator();
  const [actorName, setActorName] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const { selected, selectGrant, clearSelection } = useGrantSelection();
  const [issued, setIssued] = useState<DashboardCredentialIssue>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const agentNameRef = useRef<HTMLInputElement>(null);
  const close = (next: boolean) => {
    if (!next && busy) return;
    if (!next) {
      setIssued(undefined);
      setError(undefined);
      setActorName('');
      setExpiresAt('');
      clearSelection();
    }
    onOpenChange(next);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const grants = selectedGrants(
      session.workspaces.filter((workspace) => workspace.workspaceId === workspaceId),
      selected,
    );
    if (grants.length === 0) {
      setError('Select at least one permission.');
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = await createDashboardCredential({
        actorName,
        grants,
        ...(expiresAt === '' ? {} : { expiresAt: new Date(expiresAt).toISOString() }),
      });
      setIssued(result);
      void revalidator.revalidate();
    } catch (caught) {
      setError(
        caught instanceof DashboardApiError ? caught.message : 'Credential creation failed.',
      );
      // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      canClose={!busy}
      description="Create an agent identity with only the workspace actions it needs."
      initialFocus={agentNameRef}
      onOpenChange={close}
      open={open}
      title="Create credential"
    >
      {issued === undefined ? (
        <form className="dialog-form" onSubmit={submit}>
          <Input
            label="Agent name"
            maxLength={128}
            onChange={(event) => setActorName(event.currentTarget.value)}
            placeholder="release-agent"
            ref={agentNameRef}
            required
            value={actorName}
          />
          <GrantPicker
            description="Choose what this credential can do in the current workspace."
            disabled={busy}
            onChange={selectGrant}
            selected={selected}
            workspaces={session.workspaces.filter(
              (workspace) => workspace.workspaceId === workspaceId,
            )}
          />
          <Input
            label="Expires (optional)"
            onChange={(event) => setExpiresAt(event.currentTarget.value)}
            type="datetime-local"
            value={expiresAt}
          />
          {error === undefined ? null : (
            <Banner
              description={error}
              role="alert"
              size="sm"
              title="Credential wasn't issued"
              variant="error"
            />
          )}
          <div className="dialog-actions">
            <Button disabled={busy} onClick={() => close(false)} type="button">
              Cancel
            </Button>
            <Button disabled={busy} loading={busy} type="submit" variant="primary">
              {busy ? 'Creating…' : 'Create Credential'}
            </Button>
          </div>
        </form>
      ) : (
        <div className="dialog-form">
          <Banner
            description="Put it in a keyring or an explicitly named environment variable. Shelf cannot show it again."
            size="sm"
            title="Copy this token now"
            variant="alert"
          />
          <SecretReveal
            hint="This value exists only in this reveal-once response."
            label="Access token"
            value={issued.token}
          />
          <div className="dialog-actions">
            <Button onClick={() => close(false)} type="button" variant="primary">
              I saved it
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function GrantChanges({
  title,
  grants,
}: {
  readonly title: string;
  readonly grants: DashboardCredentialGrant[];
}) {
  if (grants.length === 0) return null;
  return (
    <div className="grant-changes">
      <strong>{title}</strong>
      <ul>
        {grants.map(({ workspaceId, action }) => (
          <li key={grantKey(workspaceId, action)}>
            {grantCopy[action].label} <span>· {workspaceId}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function EditCredentialDialog({
  credential,
  onClose,
  session,
}: {
  readonly credential: DashboardCredentialSummary;
  readonly onClose: (saved?: boolean) => void;
  readonly session: DashboardSession;
}) {
  const revalidator = useRevalidator();
  const { selected, selectGrant } = useGrantSelection(credential.grants);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pickerFocus = useRef<HTMLButtonElement>(null);
  const reviewFocus = useRef<HTMLButtonElement>(null);
  const grants = selectedGrants(session.workspaces, selected);
  const previousKeys = new Set(
    credential.grants.map(({ workspaceId, action }) => grantKey(workspaceId, action)),
  );
  const nextKeys = new Set(grants.map(({ workspaceId, action }) => grantKey(workspaceId, action)));
  const added = grants.filter(
    ({ workspaceId, action }) => !previousKeys.has(grantKey(workspaceId, action)),
  );
  const removed = credential.grants.filter(
    ({ workspaceId, action }) => !nextKeys.has(grantKey(workspaceId, action)),
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await updateDashboardCredentialGrants(credential.credentialId, {
        grants,
        expectedGrants: credential.grants,
      });
      void revalidator.revalidate();
      onClose(true);
    } catch (caught) {
      setError(
        caught instanceof DashboardApiError ? caught.message : 'Permissions could not be saved.',
      );
      // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      canClose={!busy}
      description={
        confirming
          ? 'These changes take effect when you save.'
          : `Choose what ${credential.actorName} can do.`
      }
      initialFocus={confirming ? reviewFocus : pickerFocus}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open
      title={confirming ? 'Confirm permission changes' : 'Edit permissions'}
    >
      <form className="dialog-form" onSubmit={submit}>
        {confirming ? (
          <>
            <GrantChanges title="Added" grants={added} />
            <GrantChanges title="Removed" grants={removed} />
            {removed.some(({ action }) => action !== 'revision.read') ? (
              <Banner
                description="Running agents using this token will lose the removed write permissions."
                size="sm"
                title="Running agents will lose access"
                variant="alert"
              />
            ) : null}
          </>
        ) : (
          <GrantPicker
            description="Choose at least one permission across your workspaces."
            onChange={selectGrant}
            selected={selected}
            workspaces={session.workspaces}
          />
        )}
        {error === undefined ? null : (
          <Banner
            description={error}
            role="alert"
            size="sm"
            title="Permissions could not be saved"
            variant="error"
          />
        )}
        {confirming ? (
          <div className="dialog-actions">
            <Button
              disabled={busy}
              onClick={() => {
                setError(undefined);
                setConfirming(false);
              }}
              ref={reviewFocus}
              type="button"
            >
              Back
            </Button>
            <Button disabled={busy} loading={busy} type="submit" variant="primary">
              {busy ? 'Saving…' : 'Save permissions'}
            </Button>
          </div>
        ) : (
          <div className="dialog-actions">
            <Button onClick={() => onClose()} ref={pickerFocus} type="button">
              Cancel
            </Button>
            <Button
              disabled={grants.length === 0 || added.length + removed.length === 0}
              type="submit"
              variant="primary"
            >
              Review changes
            </Button>
          </div>
        )}
      </form>
    </Modal>
  );
}

function CredentialIdentity({ credential }: { readonly credential: DashboardCredentialSummary }) {
  return (
    <div className="credential-identity">
      <strong>{credential.actorName}</strong>
      <code title={credential.credentialId}>{credential.credentialId}</code>
      {credential.grantsUpdatedAt === null ? null : (
        <span className="credential-permissions-changed">
          Permissions changed{' '}
          <time dateTime={credential.grantsUpdatedAt}>{dateTime(credential.grantsUpdatedAt)}</time>
        </span>
      )}
    </div>
  );
}

function CredentialActions({
  credential,
  active,
  onDetails,
  onEdit,
  onRevoke,
}: {
  readonly credential: DashboardCredentialSummary;
  readonly active: boolean;
  readonly onDetails: () => void;
  readonly onEdit: () => void;
  readonly onRevoke: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <Button
            aria-label={`Actions for ${credential.actorName}`}
            className="credential-actions-trigger"
            icon={DotsThreeIcon}
            shape="square"
            size="sm"
            variant="ghost"
          />
        }
      />
      <DropdownMenu.Content align="end">
        <DropdownMenu.Item onClick={onDetails}>View details</DropdownMenu.Item>
        {active ? (
          <>
            <DropdownMenu.Item onClick={onEdit}>Edit permissions</DropdownMenu.Item>
            <DropdownMenu.Item onClick={onRevoke} variant="danger">
              Revoke credential
            </DropdownMenu.Item>
          </>
        ) : null}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

function CredentialDetailsDialog({
  credential,
  workspaceId,
  onOpenChange,
}: {
  readonly credential: DashboardCredentialSummary | undefined;
  readonly workspaceId: string;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const status = useManagedStatus(credential?.revokedAt ?? null, credential?.expiresAt ?? null);
  return (
    <Modal
      description="Credential identity, grants, and lifecycle state. Token material is never returned here."
      onOpenChange={onOpenChange}
      open={credential !== undefined}
      title={credential?.actorName ?? 'Credential details'}
    >
      {credential === undefined ? null : (
        <div className="dialog-form credential-details">
          <dl>
            <div>
              <dt>Credential ID</dt>
              <dd>
                <code>{credential.credentialId}</code>
              </dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{status}</dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{dateTime(credential.createdAt)}</dd>
            </div>
            <div>
              <dt>Last used</dt>
              <dd>{dateTime(credential.lastUsedAt)}</dd>
            </div>
            <div>
              <dt>Expires</dt>
              <dd>{dateTime(credential.expiresAt)}</dd>
            </div>
            <div>
              <dt>Revoked</dt>
              <dd>{dateTime(credential.revokedAt)}</dd>
            </div>
          </dl>
          <section aria-labelledby="credential-grants-title" className="credential-details-grants">
            <h3 id="credential-grants-title">Workspace grants</h3>
            <CredentialGrantBadges credential={credential} workspaceId={workspaceId} />
          </section>
          <div className="dialog-actions">
            <Button onClick={() => onOpenChange(false)} type="button" variant="primary">
              Done
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function CredentialTableRow({
  credential,
  workspaceId,
  onDetails,
  onEdit,
  onRevoke,
}: {
  readonly credential: DashboardCredentialSummary;
  readonly workspaceId: string;
  readonly onDetails: () => void;
  readonly onEdit: () => void;
  readonly onRevoke: () => void;
}) {
  const status = useManagedStatus(credential.revokedAt, credential.expiresAt);
  return (
    <Table.Row>
      <Table.Cell>
        <CredentialIdentity credential={credential} />
      </Table.Cell>
      <Table.Cell>
        <CredentialGrantBadges credential={credential} workspaceId={workspaceId} />
      </Table.Cell>
      <Table.Cell>{dateTime(credential.lastUsedAt)}</Table.Cell>
      <Table.Cell>{dateTime(credential.expiresAt)}</Table.Cell>
      <Table.Cell>
        <span className={status === 'Active' ? 'credential-status' : 'credential-status is-muted'}>
          {status}
        </span>
      </Table.Cell>
      <Table.Cell>
        <CredentialActions
          active={status === 'Active'}
          credential={credential}
          onDetails={onDetails}
          onEdit={onEdit}
          onRevoke={onRevoke}
        />
      </Table.Cell>
    </Table.Row>
  );
}

function CredentialMobileRow({
  credential,
  onDetails,
  onEdit,
  onRevoke,
}: {
  readonly credential: DashboardCredentialSummary;
  readonly onDetails: () => void;
  readonly onEdit: () => void;
  readonly onRevoke: () => void;
}) {
  const status = useManagedStatus(credential.revokedAt, credential.expiresAt);
  return (
    <li className="credential-mobile-row">
      <CredentialIdentity credential={credential} />
      <span className={status === 'Active' ? 'credential-status' : 'credential-status is-muted'}>
        {status}
      </span>
      <CredentialActions
        active={status === 'Active'}
        credential={credential}
        onDetails={onDetails}
        onEdit={onEdit}
        onRevoke={onRevoke}
      />
    </li>
  );
}

function RevokeCredentialDialog({
  credential,
  onOpenChange,
}: {
  readonly credential: DashboardCredentialSummary | undefined;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const revalidator = useRevalidator();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const close = (open: boolean) => {
    if (!open && busy) return;
    if (!open) setError(undefined);
    onOpenChange(open);
  };
  const revoke = async () => {
    if (credential === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      await revokeDashboardCredential(credential.credentialId);
      onOpenChange(false);
      void revalidator.revalidate();
    } catch (caught) {
      setError(caught instanceof DashboardApiError ? caught.message : 'Revocation failed.');
      // oxlint-disable-next-line react/todo -- React Compiler skips functions with a finally clause.
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      canClose={!busy}
      description="The token stops authenticating immediately. Existing artifacts and provenance stay intact."
      onOpenChange={close}
      open={credential !== undefined}
      title={credential === undefined ? 'Revoke credential' : `Revoke ${credential.actorName}?`}
    >
      <div className="dialog-form">
        {error === undefined ? null : (
          <Banner
            description={error}
            role="alert"
            size="sm"
            title="Credential wasn't revoked"
            variant="error"
          />
        )}
        <div className="dialog-actions">
          <Button disabled={busy} onClick={() => close(false)} type="button">
            Cancel
          </Button>
          <Button
            disabled={busy}
            loading={busy}
            onClick={() => void revoke()}
            type="button"
            variant="destructive"
          >
            {busy ? 'Revoking…' : 'Revoke credential'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function AccessPage() {
  const page = useLoaderData() as DashboardCredentialPage;
  const session = useRouteLoaderData('dashboard') as DashboardSession;
  const { workspaceId = '' } = useParams();
  const [issueOpen, setIssueOpen] = useState(false);
  const [detailsCredential, setDetailsCredential] = useState<DashboardCredentialSummary>();
  const [editCredential, setEditCredential] = useState<DashboardCredentialSummary>();
  const [permissionsStatus, setPermissionsStatus] = useState('');
  const [revokeCredential, setRevokeCredential] = useState<DashboardCredentialSummary>();
  return (
    <div className="dashboard-page access-page">
      <header className="page-heading">
        <div>
          <h1>Access</h1>
          <p>Scoped credentials for CLI and non-interactive agent workflows.</p>
        </div>
        <Button
          disabled={!session.workspaces.some((workspace) => workspace.workspaceId === workspaceId)}
          onClick={() => setIssueOpen(true)}
          type="button"
          variant="primary"
        >
          Create Credential
        </Button>
      </header>
      <Banner
        className="access-principle"
        description="Issue only the workspace actions an agent needs. Shelf stores a one-way digest and never returns token material in this ledger."
        size="sm"
        title="Tokens are reveal-once"
        variant="secondary"
      />
      {page.items.length === 0 ? (
        <Empty
          className="credential-empty"
          description="Create one only when a CLI or agent needs scoped workspace access."
          size="sm"
          title="No access credentials"
        />
      ) : (
        <>
          <div className="credential-table-shell">
            <Table aria-label="Access credentials" className="credential-table" layout="fixed">
              <colgroup>
                <col className="credential-column-identity" />
                <col className="credential-column-grants" />
                <col className="credential-column-date" />
                <col className="credential-column-date" />
                <col className="credential-column-status" />
                <col className="credential-column-action" />
              </colgroup>
              <Table.Header variant="compact">
                <Table.Row>
                  <Table.Head>Identity</Table.Head>
                  <Table.Head>Grants</Table.Head>
                  <Table.Head>Last used</Table.Head>
                  <Table.Head>Expires</Table.Head>
                  <Table.Head>Status</Table.Head>
                  <Table.Head>
                    <span className="visually-hidden">Actions</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {page.items.map((credential) => (
                  <CredentialTableRow
                    credential={credential}
                    key={credential.credentialId}
                    onDetails={() => setDetailsCredential(credential)}
                    onEdit={() => {
                      setPermissionsStatus('');
                      setEditCredential(credential);
                    }}
                    onRevoke={() => setRevokeCredential(credential)}
                    workspaceId={workspaceId}
                  />
                ))}
              </Table.Body>
            </Table>
          </div>
          <ul aria-label="Access credentials" className="credential-mobile-list">
            {page.items.map((credential) => (
              <CredentialMobileRow
                credential={credential}
                key={credential.credentialId}
                onDetails={() => setDetailsCredential(credential)}
                onEdit={() => {
                  setPermissionsStatus('');
                  setEditCredential(credential);
                }}
                onRevoke={() => setRevokeCredential(credential)}
              />
            ))}
          </ul>
        </>
      )}
      {page.nextCursor === null ? null : (
        <footer className="pagination">
          <Link className="control" to={`?cursor=${encodeURIComponent(page.nextCursor)}`}>
            Next page
          </Link>
        </footer>
      )}
      <IssueCredentialDialog
        onOpenChange={setIssueOpen}
        open={issueOpen}
        session={session}
        workspaceId={workspaceId}
      />
      <CredentialDetailsDialog
        credential={detailsCredential}
        onOpenChange={(open) => {
          if (!open) setDetailsCredential(undefined);
        }}
        workspaceId={workspaceId}
      />
      <output className="visually-hidden">{permissionsStatus}</output>
      {editCredential === undefined ? null : (
        <EditCredentialDialog
          credential={editCredential}
          key={editCredential.credentialId}
          onClose={(saved) => {
            if (saved) setPermissionsStatus(`Permissions saved for ${editCredential.actorName}.`);
            setEditCredential(undefined);
          }}
          session={session}
        />
      )}
      <RevokeCredentialDialog
        credential={revokeCredential}
        onOpenChange={(open) => {
          if (!open) setRevokeCredential(undefined);
        }}
      />
    </div>
  );
}
