import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite.js';
import { useSync } from '@tldraw/sync';
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import {
  atom,
  DEFAULT_THEME,
  getDefaultUserPresence,
  Tldraw,
  useValue,
  type Editor,
  type TLComponents,
} from 'tldraw';

import { readShelfDesignTokens, tldrawTheme } from '../../../design/tokens.js';
import { BoardSocket, trackBoardAssetCommits, trackBoardSaves } from '../../connection/board.js';
import type {
  LiveEditorModule,
  LiveEditorProps,
  LiveParticipant,
  LiveSyncSource,
  LiveSyncState,
} from '../../editor-module.js';
import { editorViewKey, viewStateWriter } from '../../view-state.js';
import { readBoardView, watchBoardView, type BoardView } from './view.js';
import { boardAssets } from './assets.js';
import { BoardCursor, BoardPeer } from './cursor.js';
import { SealedBoard } from './preview.js';
import 'tldraw/tldraw.css';
import './editor.css';

const assetUrls = getAssetUrlsByImport();
const components: TLComponents = { CollaboratorCursor: BoardCursor, PeopleMenuItem: BoardPeer };
type GetPresence = typeof getDefaultUserPresence;

function boardPresence(
  active: boolean,
  store: Parameters<GetPresence>[0],
  user: Parameters<GetPresence>[1],
) {
  if (active) {
    const presence = getDefaultUserPresence(store, user);
    if (presence) return { ...presence, camera: null, screenBounds: null };
  }
  // Announce the collaborator on connect without broadcasting the restored page or camera.
  const page = store.query
    .records('page')
    .get()
    .toSorted((a, b) => (a.index < b.index ? -1 : Number(a.index > b.index)))[0];
  if (!page) return null;
  return { currentPageId: page.id, userId: user.id, userName: user.name, color: user.color };
}
// Shelf stamps peer identity on the gateway. A generated SDK user would try to write
// an unauthorized user record, which closes the socket while an agent holds the write lock.
const users = { currentUser: atom('whiteboard gateway identity', null) };
const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const videoTypes: string[] = [];
const OFFLINE_GRACE_MS = 1_000;

function BoardSession({
  artifactId,
  viewContext,
  liveType,
  source,
  permission,
  licenseKey,
  onSync,
  onRestore,
  onResync,
  resyncedWithLoss,
}: LiveEditorProps & {
  source: LiveSyncSource;
  licenseKey: string;
  onRestore: (lost: boolean) => void;
  onResync: (lost: boolean) => void;
  resyncedWithLoss: boolean;
}) {
  const [editor, setEditor] = useState<Editor>();
  const active = useMemo(() => atom('whiteboard interaction', false), []);
  const viewKey = editorViewKey({
    artifactId,
    liveType,
    sync: source,
    ...(viewContext ? { viewContext } : {}),
  });
  const mount = (current: Editor) => {
    const saved = readBoardView(viewKey);
    const page = current.getPages().find(({ id }) => id === saved?.pageId);
    if (saved && page) {
      current.setCurrentPage(page);
      if (saved.camera) current.setCamera(saved.camera, { immediate: true });
      if (saved.grid !== undefined) current.updateInstanceState({ isGridMode: saved.grid });
    }
    setEditor(current);
    const writer = viewStateWriter<BoardView>(viewKey);
    const unwatch = watchBoardView(current, writer.save);
    return () => {
      unwatch();
      writer.dispose();
    };
  };
  const [saveState, setSaveState] = useState<Pick<LiveSyncState, 'save' | 'lostEdits'>>({
    save: { editedThrough: null, persistedThrough: null },
    lostEdits: false,
  });
  const edit = permission === 'edit' && source.kind === 'member';
  const tracker = useMemo(() => trackBoardSaves(setSaveState), []);
  const assetCommits = useMemo(() => trackBoardAssetCommits(), []);
  const assets = useMemo(
    () => boardAssets(artifactId, source, assetCommits.ready),
    [artifactId, source, assetCommits],
  );
  const connect = useMemo(
    () => () => {
      active.set(false);
      return new BoardSocket({
        source,
        artifactId,
        edit,
        onFrame(frame) {
          if (edit) tracker.receive(frame);
          if (source.kind !== 'member') assetCommits.receive(frame);
        },
        onPush: tracker.sent,
        onDisconnect: tracker.disconnected,
        onEpochChanged: () => onRestore(tracker.lostEdits()),
        onRoomChanged: () => onResync(tracker.lostEdits()),
      });
    },
    [active, artifactId, assetCommits, edit, onRestore, onResync, source, tracker],
  );
  const store = useSync({
    connect,
    assets,
    users,
    onCustomMessageReceived(message) {
      tracker.saved(message);
      assetCommits.saved(message);
    },
    getUserPresence: (roomStore, user) =>
      edit ? boardPresence(active.get(), roomStore, user) : null,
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

  useEffect(() => editor && tracker.observe(editor.store), [editor, tracker]);
  const offline = store.status === 'synced-remote' && store.connectionStatus === 'offline';
  useEffect(() => {
    if (!edit || !editor || !offline) return;
    const setReadonly = (isReadonly: boolean) =>
      editor.updateInstanceState({ isReadonly }, { history: 'ignore' });
    const pause = setTimeout(() => {
      editor.complete().setCurrentTool('select');
      setReadonly(true);
    }, OFFLINE_GRACE_MS);
    return () => {
      clearTimeout(pause);
      // The server can lock the board while it is offline.
      if (!editor.isDisposed)
        setReadonly(editor.store.props.collaboration?.mode?.get() === 'readonly');
    };
  }, [edit, editor, offline]);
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
      lostEdits: saveState.lostEdits || resyncedWithLoss,
    });
  }, [edit, onSync, presence, readOnly, resyncedWithLoss, store, saveState]);

  return (
    <div
      className="live-board"
      onPointerMoveCapture={() => active.set(true)}
      onPointerDownCapture={() => active.set(true)}
      style={{ '--live-board-font': shelf.fontFamily } as CSSProperties}
    >
      <Tldraw
        acceptedImageMimeTypes={imageTypes}
        acceptedVideoMimeTypes={videoTypes}
        assetUrls={assetUrls}
        colorScheme="dark"
        components={components}
        licenseKey={licenseKey}
        onMount={mount}
        store={store}
        themes={themes}
      />
    </div>
  );
}

function Board(props: LiveEditorProps) {
  const [session, setSession] = useState({
    generation: 0,
    restoredWithLoss: false,
    resyncedWithLoss: false,
  });
  const onRestore = useCallback((lost: boolean) => {
    setSession(({ generation }) => ({
      generation: generation + 1,
      restoredWithLoss: lost,
      resyncedWithLoss: false,
    }));
  }, []);
  const onResync = useCallback((lost: boolean) => {
    setSession((previous) => ({
      ...previous,
      generation: previous.generation + 1,
      resyncedWithLoss: previous.resyncedWithLoss || lost,
    }));
  }, []);
  if (props.boardLicenseKey === undefined) return null;
  if (Array.isArray(props.snapshot?.records) && props.sealedSource !== undefined)
    return (
      <SealedBoard
        artifactId={props.artifactId}
        viewKey={editorViewKey(props)}
        records={props.snapshot.records}
        licenseKey={props.boardLicenseKey}
        entryUrl={props.sealedSource.entryUrl}
      />
    );
  if (props.sync === undefined) return null;
  return (
    <>
      {session.restoredWithLoss && (
        <output>Whiteboard restored before some edits were confirmed.</output>
      )}
      <BoardSession
        {...props}
        source={props.sync}
        licenseKey={props.boardLicenseKey}
        key={session.generation}
        onRestore={onRestore}
        onResync={onResync}
        resyncedWithLoss={session.resyncedWithLoss}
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
