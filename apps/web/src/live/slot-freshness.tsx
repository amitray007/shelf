import { Badge } from '@cloudflare/kumo/components/badge';
import { Tooltip, TooltipProvider } from '@cloudflare/kumo/components/tooltip';
import { isLiveSlotStale, type LiveSlotStatus } from '@shelf/contracts';
import { useEffect, useState } from 'react';

import './slot-freshness.css';

export type SlotFreshnessData = Pick<LiveSlotStatus, 'version' | 'updatedAt' | 'staleAfter'>;

const minuteMs = 60_000;
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' });
const absolute = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' });

function relativeAge(elapsed: number) {
  const minutes = Math.max(0, Math.floor(elapsed / minuteMs));
  if (minutes >= 1440) return relative.format(-Math.floor(minutes / 1440), 'day');
  if (minutes >= 60) return relative.format(-Math.floor(minutes / 60), 'hour');
  return minutes === 0 ? 'just now' : relative.format(-minutes, 'minute');
}

function WorkingSlotTime({
  date,
  updatedAt,
  staleAfter,
}: {
  date: number;
  updatedAt: string;
  staleAfter: number | null;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const current = Date.now();
    const elapsed = current - date;
    const ageDelay = minuteMs - (Math.max(0, elapsed) % minuteMs);
    const staleDelay = staleAfter === null ? 0 : staleAfter * 1_000 - elapsed + 1;
    const changed =
      isLiveSlotStale(updatedAt, staleAfter, current) !==
      isLiveSlotStale(updatedAt, staleAfter, now);
    const delay = staleDelay > 0 ? Math.min(ageDelay, staleDelay) : ageDelay;
    const timer = setTimeout(() => setNow(Date.now()), changed ? 0 : delay);
    return () => clearTimeout(timer);
  }, [date, now, staleAfter, updatedAt]);
  const isStale = isLiveSlotStale(updatedAt, staleAfter, now);
  const age = relativeAge(now - date);
  return (
    <span className="slot-freshness">
      <TooltipProvider>
        <Tooltip
          content={absolute.format(date)}
          render={
            <button className="slot-freshness-time" type="button" aria-label={`Updated ${age}`} />
          }
        >
          <time dateTime={updatedAt}>Updated {age}</time>
        </Tooltip>
      </TooltipProvider>
      <output aria-label={isStale ? `Data stale, last updated ${age}` : undefined}>
        {isStale && <Badge variant="warning">Stale</Badge>}
      </output>
    </span>
  );
}

export function SlotFreshness({
  data,
  sealed = false,
}: {
  data: SlotFreshnessData;
  sealed?: boolean;
}) {
  if (data.version === null) return <span className="slot-freshness">No data yet</span>;
  const { updatedAt, staleAfter } = data;
  const date = updatedAt === null ? Number.NaN : Date.parse(updatedAt);
  if (updatedAt === null || !Number.isFinite(date))
    return <span className="slot-freshness">Update time unavailable</span>;
  if (sealed) {
    return (
      <time className="slot-freshness" dateTime={updatedAt}>
        Data from {absolute.format(date)}
      </time>
    );
  }
  return (
    <WorkingSlotTime key={updatedAt} date={date} updatedAt={updatedAt} staleAfter={staleAfter} />
  );
}
