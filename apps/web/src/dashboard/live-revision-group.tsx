import { RobotIcon } from '@phosphor-icons/react/Robot';
import type { LiveRevisionGroup as RevisionGroup } from '@shelf/contracts';

import { ReviewTime } from '../components/review/comment-card.js';

type HistoryActor = Pick<RevisionGroup['steps'][number], 'actorId' | 'displayName' | 'kind'>;

function ActorName({ displayName, kind }: HistoryActor) {
  return (
    <span className="live-history-actor">
      {kind === 'agent' && <RobotIcon aria-label="Agent" size={14} />}
      <span>{displayName ?? (kind === 'agent' ? 'Agent' : 'Unknown editor')}</span>
    </span>
  );
}

export function LiveRevisionGroup({ group }: { group: RevisionGroup }) {
  const contributors =
    group.contributorDetails ?? group.contributors.map((actorId) => ({ actorId }));
  return (
    <div className="live-revision-group">
      {/* oxlint-disable-next-line jsx-a11y/no-redundant-roles -- WebKit removes list semantics when list markers are hidden. */}
      <ul aria-label="Contributors" className="live-history-contributors" role="list">
        {contributors.map((actor) => (
          <li key={actor.actorId}>
            <ActorName {...actor} />
          </li>
        ))}
      </ul>
      <details>
        <summary>
          {group.steps.length} {group.steps.length === 1 ? 'edit step' : 'edit steps'}
        </summary>
        {/* oxlint-disable-next-line jsx-a11y/no-redundant-roles -- WebKit removes list semantics when list markers are hidden. */}
        <ol role="list">
          {group.steps.map((step) => (
            <li key={step.stepId}>
              <ActorName {...step} />
              <ReviewTime value={step.startedAt} />
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}
