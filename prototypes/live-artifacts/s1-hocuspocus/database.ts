import { Database } from '@hocuspocus/extension-database';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

export function openDatabase(connectionString: string) {
  return new Kysely<{
    live_state: { document_name: string; state: Buffer; updated_at: Date };
  }>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString }) }),
  });
}

export async function prepareDatabase(db: ReturnType<typeof openDatabase>) {
  await db.schema
    .createTable('live_state')
    .ifNotExists()
    .addColumn('document_name', 'text', (column) => column.primaryKey())
    .addColumn('state', 'bytea', (column) => column.notNull())
    .addColumn('updated_at', 'timestamptz', (column) => column.notNull())
    .execute();
}

export function stateExtension(db: ReturnType<typeof openDatabase>) {
  return new Database({
    async fetch({ documentName }) {
      const row = await db
        .selectFrom('live_state')
        .select('state')
        .where('document_name', '=', documentName)
        .executeTakeFirst();
      return row?.state ?? null;
    },
    async store({ documentName, state }) {
      const row = {
        document_name: documentName,
        state: Buffer.from(state),
        updated_at: new Date(),
      };
      await db
        .insertInto('live_state')
        .values(row)
        .onConflict((conflict) =>
          conflict.column('document_name').doUpdateSet({
            state: row.state,
            updated_at: row.updated_at,
          }),
        )
        .execute();
    },
  });
}
