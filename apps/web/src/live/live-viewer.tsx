import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { RobotIcon } from '@phosphor-icons/react/Robot';

import { liveEditors } from './editor-host.js';
import type {
  LiveConnection,
  LiveEditorProps,
  LiveParticipant,
  LiveSyncState,
} from './editor-module.js';
import './live-viewer.css';

// Both watermarks belong to the current artifact session and engine sequence.
export interface LiveSaveProgress {
  readonly editedThrough: number | null;
  readonly persistedThrough: number | null;
}

export interface LiveViewerProps extends LiveEditorProps {
  readonly title: string;
  readonly save: LiveSaveProgress;
  /** The way back when the page around the viewer has no bar of its own. */
  readonly back?: ReactNode;
}

function initials(name: string) {
  return name
    .trim()
    .split(/\s+/u, 2)
    .map((word) => Array.from(word)[0])
    .join('')
    .toLocaleUpperCase();
}

export function PresenceBar({ presence }: { readonly presence: readonly LiveParticipant[] }) {
  if (presence.length === 0) return null;
  return (
    // oxlint-disable-next-line jsx-a11y/no-redundant-roles -- WebKit removes list semantics when list markers are hidden.
    <ul aria-label="Present collaborators" className="live-presence" role="list">
      {presence.map((participant) => (
        <li className="live-participant" key={participant.id}>
          {participant.kind === 'agent' ? (
            <Badge variant="secondary">
              <span className="live-agent-label">
                <RobotIcon aria-hidden="true" size={16} />
                Agent
              </span>
            </Badge>
          ) : (
            <span aria-hidden="true" className="live-initials">
              {initials(participant.name)}
            </span>
          )}
          <span>{participant.name}</span>
          {participant.kind === 'agent' && participant.status && (
            <span className="live-participant-status">{participant.status}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function SaveState({
  connection,
  save: { editedThrough, persistedThrough },
}: {
  readonly connection: LiveConnection;
  readonly save: LiveSaveProgress;
}) {
  let label = 'Connected';
  if (connection === 'offline') label = 'Offline';
  else if (connection === 'connecting') label = 'Connecting…';
  else if (
    editedThrough !== null &&
    (persistedThrough === null || persistedThrough < editedThrough)
  ) {
    label = 'Saving…';
  } else if (persistedThrough !== null) label = 'Saved';

  return (
    <output aria-label="Connection and save status" className="live-save-state">
      {label}
    </output>
  );
}

export function LiveViewer(props: LiveViewerProps) {
  return <LiveViewerSession key={props.artifactId} {...props} />;
}

function BoardStage({ props }: { readonly props: LiveEditorProps }) {
  const [config, setConfig] = useState<string | null | 'error'>();
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await fetch('/api/v1/public/config', {
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Whiteboard configuration unavailable.');
      const value: unknown = await response.json();
      if (typeof value !== 'object' || value === null) throw new Error('Invalid configuration.');
      if ('boardsEnabled' in value && value.boardsEnabled === false) {
        setConfig(null);
      } else if (
        'boardsEnabled' in value &&
        value.boardsEnabled === true &&
        'tldrawLicenseKey' in value &&
        typeof value.tldrawLicenseKey === 'string' &&
        value.tldrawLicenseKey.trim() !== ''
      ) {
        setConfig(value.tldrawLicenseKey);
      } else {
        setConfig('error');
      }
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setConfig('error');
    });
    return () => controller.abort();
  }, []);

  if (config === undefined) return <output>Checking whiteboard availability…</output>;
  if (config === null) return <output>Whiteboards need a tldraw license key.</output>;
  if (config === 'error') return <output>Whiteboard configuration is unavailable.</output>;
  return <liveEditors.board {...props} boardLicenseKey={config} />;
}

function LiveViewerSession({ back, title, save, onSync, ...editorProps }: LiveViewerProps) {
  const [session, setSession] = useState<LiveSyncState>();
  const sync = useCallback(
    (next: LiveSyncState) => {
      setSession(next);
      onSync?.(next);
    },
    [onSync],
  );
  const Editor = liveEditors[editorProps.liveType];
  const permission = session?.permission ?? editorProps.permission;

  return (
    <section aria-label={title} className="live-viewer">
      <header className="live-map-bar">
        <div className="live-title-row">
          {back}
          <h1>{title}</h1>
          <div className="live-state">
            {permission === 'read-only' && <Badge variant="secondary">Read-only</Badge>}
            {editorProps.snapshot === undefined && editorProps.sealedSource === undefined ? (
              <SaveState
                connection={session?.connection ?? editorProps.connection}
                save={session?.save ?? save}
              />
            ) : (
              <Badge variant="secondary">Sealed revision</Badge>
            )}
          </div>
        </div>
        <PresenceBar presence={session?.presence ?? editorProps.presence} />
        {session?.lostEdits && (
          <output>
            Connection lost before some edits were confirmed. Check the document before continuing.
          </output>
        )}
      </header>
      {session?.editNotice !== undefined && (
        <Banner
          description={session.editNotice}
          role="alert"
          size="sm"
          title="Edit not saved"
          variant="error"
        />
      )}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users must be able to scroll the editor stage. */}
      <section
        aria-label="Artifact content"
        className="live-stage"
        tabIndex={editorProps.liveType === 'doc' && permission === 'edit' ? undefined : 0}
      >
        {editorProps.liveType === 'board' ? (
          <BoardStage props={{ ...editorProps, onSync: sync }} />
        ) : (
          <Editor {...editorProps} onSync={sync} />
        )}
      </section>
    </section>
  );
}
