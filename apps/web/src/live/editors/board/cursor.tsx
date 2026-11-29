import { RobotIcon } from '@phosphor-icons/react/Robot';
import { DefaultCursor, useEditor, useValue, type TLCursorProps } from 'tldraw';

export function BoardCursor(props: TLCursorProps) {
  const editor = useEditor();
  const agent = useValue(
    'whiteboard agent cursor',
    () =>
      editor
        .getCollaborators()
        .some((peer) => peer.userId === props.userId && peer.meta.kind === 'agent'),
    [editor, props.userId],
  );
  if (!agent) return <DefaultCursor {...props} />;

  return (
    <div className="live-board-agent-cursor">
      <DefaultCursor {...props} color="var(--action-ink)" name={null} chatMessage="" />
      {props.point !== null && (
        <div
          className="live-board-agent-label"
          style={{
            transform: `translate(${props.point.x}px, ${props.point.y}px) scale(${1 / props.zoom})`,
          }}
        >
          <span>
            <RobotIcon aria-hidden="true" size={16} />
            {props.name}
          </span>
          {props.chatMessage && <span>{props.chatMessage}</span>}
        </div>
      )}
    </div>
  );
}
