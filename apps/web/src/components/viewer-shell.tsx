import { Select } from '@cloudflare/kumo/components/select';
import { ArrowClockwiseIcon } from '@phosphor-icons/react/ArrowClockwise';
import type { PublicShareResolution } from '@shelf/contracts';

import type { ViewerAuthority } from '../api.js';
import { type ShareRevisionPointer, shareLatestRevision } from '../share-types.js';
import { revisionLabel } from './revision-label.js';

export { LoadingView, UnavailableView } from './boot-views.js';

interface RevisionNavigationItem {
  readonly revisionId: string;
  readonly revisionNumber: number;
}

const workingRevision = 'working';

export function ViewerRevisionNavigation({
  currentRevisionId,
  latestRevisionId,
  liveWorking,
  nextRevisionId,
  onRevisionSelect,
  previousRevisionId,
  revisions,
}: {
  readonly currentRevisionId: string;
  readonly latestRevisionId: string;
  readonly liveWorking?: boolean;
  readonly nextRevisionId: string | null;
  readonly onRevisionSelect?: (revisionId: string | null) => void;
  readonly previousRevisionId: string | null;
  readonly revisions: readonly RevisionNavigationItem[];
}) {
  const newestFirst = [...revisions].sort(
    (left, right) => right.revisionNumber - left.revisionNumber,
  );

  const previous = liveWorking ? latestRevisionId : previousRevisionId;
  const next =
    liveWorking === false && currentRevisionId === latestRevisionId
      ? workingRevision
      : nextRevisionId;
  const selected = liveWorking ? workingRevision : currentRevisionId;
  const label = ({ revisionId, revisionNumber }: RevisionNavigationItem) =>
    liveWorking === undefined && revisionId === latestRevisionId
      ? 'Latest Revision'
      : revisionLabel(revisionNumber);

  return (
    <fieldset aria-label="Revision navigation" className="viewer-revision-navigation">
      <button
        aria-label="View previous revision"
        className="viewer-revision-control"
        disabled={previous === null}
        onClick={() => onRevisionSelect?.(previous)}
        type="button"
      >
        ←
      </button>
      <Select<string>
        aria-label="Select revision"
        className="viewer-revision-select"
        onValueChange={(revisionId) => {
          if (revisionId === null) return;
          onRevisionSelect?.(
            revisionId === workingRevision ||
              (liveWorking === undefined && revisionId === latestRevisionId)
              ? null
              : revisionId,
          );
        }}
        renderValue={(revisionId) => {
          if (revisionId === workingRevision) return 'Live';
          const revision = revisions.find((candidate) => candidate.revisionId === revisionId);
          return revision === undefined ? null : label(revision);
        }}
        size="sm"
        value={selected}
      >
        {liveWorking !== undefined && (
          <Select.Option className="viewer-revision-option" value={workingRevision}>
            Live
          </Select.Option>
        )}
        {newestFirst.map((candidate) => (
          <Select.Option
            className="viewer-revision-option"
            key={candidate.revisionId}
            value={candidate.revisionId}
          >
            {label(candidate)}
          </Select.Option>
        ))}
      </Select>
      <button
        aria-label="View next revision"
        className="viewer-revision-control"
        disabled={next === null}
        onClick={() => onRevisionSelect?.(next === workingRevision ? null : next)}
        type="button"
      >
        →
      </button>
    </fieldset>
  );
}

export function ViewerRefreshButton({
  checkingUpdates,
  onCheckUpdates,
}: {
  readonly checkingUpdates: boolean;
  readonly onCheckUpdates: () => void;
}) {
  return (
    <button
      aria-label={checkingUpdates ? 'Refreshing…' : 'Refresh'}
      className="viewer-update-check"
      disabled={checkingUpdates}
      onClick={onCheckUpdates}
      type="button"
    >
      <ArrowClockwiseIcon
        aria-hidden="true"
        className="viewer-update-icon"
        data-refreshing={checkingUpdates || undefined}
        size={14}
      />
      <span>Refresh</span>
    </button>
  );
}

export function ViewerRevisionLoadingState() {
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Keep the existing live region and its layout without native output element behavior.
    <div aria-live="polite" className="state-center viewer-revision-loading" role="status">
      <span aria-hidden="true" className="loading-mark" />
      <p>Loading revision…</p>
    </div>
  );
}

export function ViewerUpdateNotification({
  onRefresh,
  refreshing,
}: {
  readonly onRefresh: () => void;
  readonly refreshing: boolean;
}) {
  return (
    <div className="viewer-update-notification">
      {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Keep the existing live region and its layout without native output element behavior. */}
      <p role="status">A newer version is available</p>
      <button disabled={refreshing} onClick={onRefresh} type="button">
        {refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>
  );
}

export function ViewerRail({
  authority: _authority,
  resolution,
  liveWorking,
  checkingUpdates = false,
  latestAvailable,
  onCheckUpdates,
  onRevisionSelect,
}: {
  readonly authority: ViewerAuthority;
  readonly resolution: PublicShareResolution;
  readonly liveWorking?: boolean;
  readonly checkingUpdates?: boolean;
  readonly latestAvailable?: ShareRevisionPointer;
  readonly onCheckUpdates?: () => void;
  readonly onRevisionSelect?: (revisionId: string | null) => void;
}) {
  const revision = resolution.revision;
  const latestRevision = shareLatestRevision(resolution);
  const targetLabel =
    resolution.target.mode === 'pinned'
      ? 'Pinned'
      : liveWorking
        ? 'Live'
        : revision.revisionId === latestRevision.revisionId
          ? 'Latest'
          : 'History';
  return (
    <div className="rail-context">
      {resolution.navigation === undefined && liveWorking === undefined ? (
        <fieldset aria-label="Revision navigation" className="viewer-revision-navigation">
          <span className="target-state">
            {targetLabel} · {revisionLabel(revision.revisionNumber)}
          </span>
        </fieldset>
      ) : (
        <ViewerRevisionNavigation
          currentRevisionId={revision.revisionId}
          latestRevisionId={latestRevision.revisionId}
          {...(liveWorking === undefined ? {} : { liveWorking })}
          nextRevisionId={resolution.navigation?.next?.revisionId ?? null}
          previousRevisionId={resolution.navigation?.previous?.revisionId ?? null}
          revisions={resolution.navigation?.revisions ?? [latestRevision]}
          {...(onRevisionSelect === undefined ? {} : { onRevisionSelect })}
        />
      )}
      {latestAvailable === undefined ? null : resolution.target.mode === 'latest' ? (
        <button
          className="viewer-latest-available"
          onClick={() => onRevisionSelect?.(null)}
          type="button"
        >
          Latest Revision available
        </button>
      ) : (
        <span className="viewer-latest-notice">Latest Revision available</span>
      )}
      {onCheckUpdates === undefined ? null : (
        <ViewerRefreshButton checkingUpdates={checkingUpdates} onCheckUpdates={onCheckUpdates} />
      )}
    </div>
  );
}
