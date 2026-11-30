import { react, type Editor } from 'tldraw';

import { readViewState } from '../../view-state.js';

interface Camera {
  x: number;
  y: number;
  z: number;
}

export interface BoardView {
  pageId: string;
  camera?: Camera;
  grid?: boolean;
}

function readCamera(value: unknown): Camera | undefined {
  if (
    value !== null &&
    typeof value === 'object' &&
    'x' in value &&
    typeof value.x === 'number' &&
    Number.isFinite(value.x) &&
    'y' in value &&
    typeof value.y === 'number' &&
    Number.isFinite(value.y) &&
    'z' in value &&
    typeof value.z === 'number' &&
    Number.isFinite(value.z) &&
    value.z > 0
  )
    return { x: value.x, y: value.y, z: value.z };
  return undefined;
}

export function readBoardView(key: string): BoardView | undefined {
  const state = readViewState(key);
  if (
    state === null ||
    typeof state !== 'object' ||
    !('pageId' in state) ||
    typeof state.pageId !== 'string'
  )
    return undefined;
  const camera = 'camera' in state ? readCamera(state.camera) : undefined;
  return {
    pageId: state.pageId,
    ...(camera !== undefined ? { camera } : {}),
    ...('grid' in state && typeof state.grid === 'boolean' ? { grid: state.grid } : {}),
  };
}

export function watchBoardView(editor: Editor, save: (view: BoardView) => void): () => void {
  let previous: BoardView | undefined;
  return react('Shelf whiteboard view', () => {
    const { x, y, z } = editor.getCamera();
    const { currentPageId: pageId, isGridMode: grid } = editor.getInstanceState();
    if (
      previous &&
      (previous.pageId !== pageId ||
        previous.grid !== grid ||
        previous.camera?.x !== x ||
        previous.camera.y !== y ||
        previous.camera.z !== z)
    )
      save({ pageId, grid, camera: { x, y, z } });
    previous = { pageId, grid, camera: { x, y, z } };
  });
}
