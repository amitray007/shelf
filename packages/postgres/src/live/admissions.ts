import { Client } from 'pg';
import type { PostgresDatabaseOptions } from '../database.js';

// Session locks cover the API lifetime and the offline snapshot operation.
const LIVE_ADMISSION_LOCK = 113947172;

export class LiveAdmissionsBusyError extends Error {
  constructor(mode: 'online' | 'offline') {
    super(
      mode === 'online'
        ? 'Offline live maintenance is in progress.'
        : 'Stop the Shelf API and wait for live admissions to drain before sealing.',
    );
    this.name = 'LiveAdmissionsBusyError';
  }
}

export async function acquireLiveAdmissionLease(
  options: PostgresDatabaseOptions,
  mode: 'online' | 'offline',
  onDisconnect: (error: Error) => void,
): Promise<() => Promise<void>> {
  const client = new Client({
    connectionString: options.connectionString,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    ...(options.ssl === undefined ? {} : { ssl: options.ssl }),
  });
  client.on('error', onDisconnect);
  try {
    await client.connect();
    const statement =
      mode === 'online'
        ? 'select pg_try_advisory_lock_shared($1) as acquired'
        : 'select pg_try_advisory_lock($1) as acquired';
    const result = await client.query<{ acquired: boolean }>(statement, [LIVE_ADMISSION_LOCK]);
    if (!result.rows[0]?.acquired) throw new LiveAdmissionsBusyError(mode);
    return () => client.end();
  } catch (error) {
    await client.end();
    throw error;
  }
}
