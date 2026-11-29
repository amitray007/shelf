import { sql, type Expression } from 'kysely';

export function autoTrashDelay(
  kind: Expression<unknown> = sql.ref('shelf_artifacts.kind'),
): Expression<unknown> {
  // Live artifacts wait 30 idle days before entering the regular 30-day grace period.
  return sql`case when ${kind} = 'live' then interval '60 days' else interval '30 days' end`;
}

export function autoTrashDeadline(now: Date | Expression<Date>): Expression<Date | null> {
  return sql<Date | null>`
    (
      select case when bool_or(share.expires_at is null) then null
        else greatest(max(share.expires_at), ${now}::timestamptz) + ${autoTrashDelay()}
      end
      from shelf_shares as share
      where share.installation_id = shelf_artifacts.installation_id
        and share.workspace_id = shelf_artifacts.workspace_id
        and share.artifact_id = shelf_artifacts.artifact_id
        and share.retention_role = 'custom'
        and share.revoked_at is null
        and (share.expires_at is null or share.expires_at > ${now}::timestamptz)
        and (share.max_sessions is null or share.sessions_used < share.max_sessions)
    )
  `;
}
