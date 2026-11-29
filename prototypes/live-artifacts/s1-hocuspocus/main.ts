import { createSpike } from './server.ts';

const { DATABASE_URL, ATTACH_METHOD = 'plugin', PORT = '3000' } = process.env;
if (!DATABASE_URL) throw new Error('Set DATABASE_URL');
if (ATTACH_METHOD !== 'plugin' && ATTACH_METHOD !== 'raw') {
  throw new Error('ATTACH_METHOD must be plugin or raw');
}

const { app } = await createSpike({
  connectionString: DATABASE_URL,
  attach: ATTACH_METHOD,
});
process.once('SIGTERM', () => void app.close());
process.once('SIGINT', () => void app.close());

try {
  const address = await app.listen({ host: '127.0.0.1', port: Number(PORT) });
  console.log(address);
} catch (error) {
  await app.close();
  throw error;
}
