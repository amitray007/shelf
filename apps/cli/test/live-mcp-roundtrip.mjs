import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const client = new Client({ name: 'shelf-test', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['apps/cli/dist/index.js', 'mcp', 'serve'],
  env: {
    SHELF_CONFIG_DIR: process.env.SHELF_CONFIG_DIR,
    SHELF_TOKEN: process.env.SHELF_TOKEN,
  },
});
try {
  await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(({ name }) => name).sort(), [
    'artifacts_list',
    'artifacts_show',
    'live_checkpoint',
    'live_create',
    'live_edit',
    'live_export',
    'live_history',
    'live_lock',
    'live_push',
    'live_read',
    'live_restore',
    'live_show',
    'live_slots_list',
    'live_slots_rows',
    'live_slots_set',
    'live_slots_show',
    'live_slots_versions',
    'live_unlock',
    'shares_create',
    'shares_defaults',
    'shares_list',
  ]);
  const call = (name, args) => client.callTool({ name, arguments: args });
  const result = (value) => {
    assert.equal(value.isError ?? false, false, value.content[0]?.text);
    return JSON.parse(value.content[0].text);
  };
  const create = {
    liveType: 'doc',
    title: 'MCP doc',
    description: 'MCP test',
    idempotencyKey: 'mcp-create',
  };
  const created = await Promise.all([call('live_create', create), call('live_create', create)]);
  const { artifactId } = result(created[0]);
  assert.equal(result(created[1]).artifactId, artifactId);
  const mismatch = await call('live_create', { ...create, title: 'Different document' });
  assert.equal(mismatch.structuredContent.error.code, 'IDEMPOTENCY_CONFLICT');
  const edit = await call('live_edit', {
    artifactId,
    idempotencyKey: 'mcp-insert',
    operations: [
      {
        op: 'insertBlock',
        blockId: 'summary',
        afterBlockId: null,
        block: { type: 'paragraph', content: [{ type: 'text', text: 'From MCP' }] },
      },
    ],
  });
  assert.equal(result(edit).committedProgress, 1);
  const read = result(await call('live_read', { artifactId, format: 'markdown' }));
  assert.equal(read.content, 'From MCP');
  const replacement = result(
    await call('live_edit', {
      artifactId,
      idempotencyKey: 'mcp-replace-delete',
      operations: [
        {
          op: 'insertBlock',
          blockId: 'temporary',
          afterBlockId: 'summary',
          block: { type: 'paragraph', content: [{ type: 'text', text: 'Temporary' }] },
        },
        {
          op: 'replaceBlock',
          blockId: 'summary',
          block: {
            type: 'heading',
            attrs: { level: 2 },
            content: [{ type: 'text', text: 'Updated' }],
          },
        },
        { op: 'deleteBlock', blockId: 'temporary' },
      ],
    }),
  );
  assert.equal(replacement.committedProgress, 3);
  assert.equal(
    result(await call('live_read', { artifactId, format: 'markdown' })).content,
    '## Updated',
  );
  const bad = await call('live_read', { artifactId, format: 'html' });
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent.error.code, 'INVALID_REQUEST');
} finally {
  await client.close();
}
