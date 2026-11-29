import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite.js';
import type { RoomSnapshot } from '@tldraw/sync-core';
import { useSync } from '@tldraw/sync';
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { atom, DEFAULT_THEME, Tldraw, useValue, type Editor, type TLComponents } from 'tldraw';

import { readShelfDesignTokens, tldrawTheme } from '../../../design/tokens.js';
import { BoardSocket, trackBoardSaves } from '../../connection/board.js';
import type {
  LiveEditorModule,
  LiveEditorProps,
  LiveParticipant,
  LiveSyncSource,
  LiveSyncState,
} from '../../editor-module.js';
import { boardAssets } from './assets.js';
import { BoardCursor } from './cursor.js';
import { SealedBoard } from './preview.js';
import 'tldraw/tldraw.css';
import './editor.css';

const assetUrls = getAssetUrlsByImport();
const components: TLComponents = { CollaboratorCursor: BoardCursor };
const noPresence = () => null;
// Shelf stamps peer identity on the gateway. A generated SDK user would try to write
// an unauthorized user record, which closes the socket while an agent holds the write lock.
const users = { currentUser: atom('whiteboard gateway identity', null) };
const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const videoTypes: string[] = [];

function BoardSession({
  artifactId,
  source,
  permission,
  licenseKey,
  onSync,
  onRestore,
}: LiveEditorProps & {
  source: LiveSyncSource;
  licenseKey: string;
  onRestore: (lost: boolean) => void;
}) {
  const [editor, setEditor] = useState<Editor>();
  const [saveState, setSaveState] = useState<Pick<LiveSyncState, 'save' | 'lostEdits'>>({
    save: { editedThrough: null, persistedThrough: null },
    lostEdits: false,
  });
  const edit = permission === 'edit' && source.kind === 'member';
  const tracker = useMemo(() => trackBoardSaves(setSaveState), []);
  const assets = useMemo(() => boardAssets(artifactId, source), [artifactId, source]);
  const connect = useMemo(
    () => () =>
      new BoardSocket({
        source,
        artifactId,
        edit,
        onFrame: tracker.receive,
        onPush: tracker.sent,
        onDisconnect: tracker.disconnected,
        onEpochChanged: () => onRestore(tracker.lostEdits()),
      }),
    [artifactId, edit, onRestore, source, tracker],
  );
  const store = useSync({
    connect,
    assets,
    users,
    onCustomMessageReceived: tracker.saved,
    ...(edit ? {} : { getUserPresence: noPresence }),
  });
  const shelf = useMemo(() => tldrawTheme(readShelfDesignTokens()), []);
  const themes = useMemo(
    () => ({
      default: {
        ...DEFAULT_THEME,
        fontSize: shelf.fontSize || DEFAULT_THEME.fontSize,
        colors: {
          light: { ...DEFAULT_THEME.colors.light, ...shelf.light },
          dark: { ...DEFAULT_THEME.colors.dark, ...shelf.dark },
        },
      },
    }),
    [shelf],
  );
  const readOnly = useValue('whiteboard permission', () => editor?.getIsReadonly() ?? true, [
    editor,
  ]);

  const collaborators = useValue('whiteboard collaborators', () => editor?.getCollaborators(), [
    editor,
  ]);
  const presence = useMemo(
    () =>
      (collaborators ?? []).map((peer): LiveParticipant => {
        const participant = { id: peer.userId, name: peer.userName };
        return peer.meta.kind === 'agent'
          ? { ...participant, kind: 'agent', status: peer.chatMessage }
          : { ...participant, kind: 'human' };
      }),
    [collaborators],
  );

  useEffect(
    () =>
      editor?.store.listen(tracker.localEdit, {
        source: 'user',
        scope: 'document',
      }),
    [editor, tracker],
  );
  useEffect(() => {
    const connection =
      store.status === 'loading'
        ? 'connecting'
        : store.status === 'synced-remote' && store.connectionStatus === 'online'
          ? 'connected'
          : 'offline';
    onSync?.({
      connection,
      permission: edit && !readOnly ? 'edit' : 'read-only',
      presence,
      ...saveState,
    });
  }, [edit, onSync, presence, readOnly, store, saveState]);

  return (
    <div className="live-board" style={{ '--live-board-font': shelf.fontFamily } as CSSProperties}>
      <Tldraw
        acceptedImageMimeTypes={imageTypes}
        acceptedVideoMimeTypes={videoTypes}
        assetUrls={assetUrls}
        colorScheme="dark"
        components={components}
        licenseKey={licenseKey}
        onMount={setEditor}
        store={store}
        themes={themes}
      />
    </div>
  );
}

function Board(props: LiveEditorProps) {
  const [session, setSession] = useState({ generation: 0, lost: false });
  const onRestore = useCallback((lost: boolean) => {
    setSession(({ generation }) => ({ generation: generation + 1, lost }));
  }, []);
  if (props.boardLicenseKey === undefined) return null;
  if (props.snapshot !== undefined && props.sealedSource !== undefined)
    return (
      <SealedBoard
        artifactId={props.artifactId}
        room={props.snapshot as unknown as RoomSnapshot}
        licenseKey={props.boardLicenseKey}
        entryUrl={props.sealedSource.entryUrl}
      />
    );
  if (props.sync === undefined) return null;
  return (
    <>
      {session.lost && <output>Whiteboard restored before some edits were confirmed.</output>}
      <BoardSession
        {...props}
        source={props.sync}
        licenseKey={props.boardLicenseKey}
        key={session.generation}
        onRestore={onRestore}
      />
    </>
  );
}

export const editor: LiveEditorModule = {
  mount(container, props) {
    const root = createRoot(container);
    const update = (next: LiveEditorProps) => root.render(<Board {...next} />);
    update(props);
    return { update, dispose: () => queueMicrotask(() => root.unmount()) };
  },
};
