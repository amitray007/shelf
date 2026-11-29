import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const artifactId = process.argv[2];
const client = new Client({ name: 'shelf-data-test', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['apps/cli/dist/index.js', 'mcp', 'serve'],
  env: {
    SHELF_CONFIG_DIR: process.env.SHELF_CONFIG_DIR,
    SHELF_TOKEN: process.env.SHELF_TOKEN,
  },
});
const tile = {
  type: 'chart',
  title: 'Revenue by month',
  slot: 'revenue',
  spec: {
    mark: 'bar',
    encoding: {
      x: { field: 'label', type: 'nominal' },
      y: { field: 'value', type: 'quantitative' },
    },
  },
};

async function call(name, args) {
  const response = await client.callTool({ name, arguments: { artifactId, ...args } });
  assert.equal(response.isError ?? false, false, response.content[0]?.text);
  return JSON.parse(response.content[0].text);
}

try {
  await client.connect(transport);
  const edited = await call('live_edit', {
    liveType: 'data',
    idempotencyKey: 'mcp-add-chart',
    operations: [{ op: 'upsertTile', tileId: 'revenue-chart', tile }],
  });
  assert.equal(edited.committedProgress, 1);
  const { content } = await call('live_read', { format: 'json' });
  assert.deepEqual(content.tiles['revenue-chart'], tile);
} finally {
  await client.close();
}
