import { useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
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

function LiveViewerSession({ title, save, ...editorProps }: LiveViewerProps) {
  const [session, setSession] = useState<LiveSyncState>();
  const Editor = liveEditors[editorProps.liveType];
  const permission = session?.permission ?? editorProps.permission;

  return (
    <section aria-label={title} className="live-viewer">
      <header className="live-map-bar">
        <div className="live-title-row">
          <h1>{title}</h1>
          <div className="live-state">
            {permission === 'read-only' && <Badge variant="secondary">Read-only</Badge>}
            {editorProps.snapshot === undefined ? (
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
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users must be able to scroll the editor stage. */}
      <section
        aria-label="Artifact content"
        className="live-stage"
        tabIndex={editorProps.liveType === 'doc' && permission === 'edit' ? undefined : 0}
      >
        <Editor {...editorProps} onSync={setSession} />
      </section>
    </section>
  );
}
