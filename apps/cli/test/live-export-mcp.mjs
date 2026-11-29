import assert from 'node:assert/strict';
import { basename, dirname, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [artifactId, output] = process.argv.slice(2);
const client = new Client({ name: 'shelf-export-test', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve('apps/cli/dist/index.js'), 'mcp', 'serve'],
  cwd: dirname(output),
  env: { SHELF_CONFIG_DIR: process.env.SHELF_CONFIG_DIR, SHELF_TOKEN: process.env.SHELF_TOKEN },
});

try {
  await client.connect(transport);
  const result = await client.callTool({
    name: 'live_export',
    arguments: { artifactId, format: 'html', output: basename(output) },
  });
  assert.equal(result.isError ?? false, false, result.content[0]?.text);
  process.stdout.write(result.content[0].text);
} finally {
  await client.close();
}
