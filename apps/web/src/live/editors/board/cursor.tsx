import { RobotIcon } from '@phosphor-icons/react/Robot';
import {
  DefaultCursor,
  TldrawUiButton,
  TldrawUiIcon,
  useEditor,
  usePresence,
  useValue,
  type TLCursorProps,
  type TLUiPeopleMenuItemProps,
} from 'tldraw';

// Match the doc caret's name-based collaborator colors.
const humanColors = ['--action-ink', '--warning', '--danger', '--text-subtle'];

function humanCursorColor(name: string) {
  let hash = 2_166_136_261;
  for (const character of name) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 16_777_619);
  }
  return `var(${humanColors[(hash >>> 0) % humanColors.length]})`;
}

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
  if (!agent) return <DefaultCursor {...props} color={humanCursorColor(props.name ?? '')} />;

  return (
    <div className="live-board-agent-cursor">
      <DefaultCursor {...props} color="var(--proof)" name={null} chatMessage="" />
      {props.point !== null && (
        <div
          className="live-board-agent-label"
          style={{
            transform: `translate(${props.point.x}px, ${props.point.y}px) scale(${1 / props.zoom})`,
          }}
        >
          <span>
            <RobotIcon aria-hidden="true" size="1em" />
            <span>{props.name}</span>
          </span>
          {props.chatMessage && <span>{props.chatMessage}</span>}
        </div>
      )}
    </div>
  );
}

// People can jump to a collaborator's cursor. Continuous follow needs their camera.
export function BoardPeer({ userId }: TLUiPeopleMenuItemProps) {
  const editor = useEditor();
  const presence = usePresence(userId);
  if (!presence) return null;
  return (
    <div className="tlui-people-menu__item">
      <TldrawUiButton
        type="menu"
        className="tlui-people-menu__item__button"
        onClick={() => editor.zoomToUser(userId)}
      >
        <TldrawUiIcon aria-hidden="true" icon="color" label="" color={presence.color} />
        <div className="tlui-people-menu__name">{presence.userName}</div>
      </TldrawUiButton>
    </div>
  );
}
