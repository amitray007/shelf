import { sql } from 'kysely';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { createPostgresDatabase } from '../src/index.js';

const connectionString = process.env.SHELF_TEST_POSTGRES_URL;
const describePostgres = connectionString === undefined ? describe.skip : describe;

describePostgres('createPostgresDatabase', () => {
  it('logs a dropped idle connection without its details and reconnects', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const database = createPostgresDatabase({ connectionString: connectionString ?? '' });
    const admin = new Pool({ connectionString });
    try {
      const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(database);
      await admin.query('select pg_terminate_backend($1)', [rows[0]?.pid]);

      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith('Shelf lost an idle PostgreSQL connection.', '57P01'),
      );
      await expect(sql`select 1 as ok`.execute(database)).resolves.toMatchObject({
        rows: [{ ok: 1 }],
      });
    } finally {
      log.mockRestore();
      await admin.end();
      await database.destroy();
    }
  });
});
