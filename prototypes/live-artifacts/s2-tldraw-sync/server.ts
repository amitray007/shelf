import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import type { RawData } from 'ws';
import { applyEdit, type Edit, editBodySchema } from './edits.ts';
import { createRoomRegistry } from './rooms.ts';

const host = 'localhost';
const port = Number(process.env.S2_API_PORT ?? 5858);
const connectionString =
  process.env.S2_DATABASE_URL ?? 'postgres://shelf:shelf@localhost:55432/shelf';
const assetDir = process.env.S2_ASSET_DIR ?? 'data/assets';
const boardIdPattern = '^[A-Za-z0-9_-]{1,64}$';

const app = Fastify({ logger: true, bodyLimit: 5 * 1024 * 1024 });
await app.register(websocket, { options: { maxPayload: 256 * 1024 } });
await mkdir(assetDir, { recursive: true });
const boards = await createRoomRegistry(connectionString, app.log);
app.addHook('onClose', () => boards.close());

const boardParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', pattern: boardIdPattern } },
};
type BoardRoute = { Params: { id: string } };

app.get<BoardRoute & { Querystring: { sessionId: string } }>(
  '/connect/:id',
  {
    websocket: true,
    schema: {
      params: boardParams,
      querystring: {
        type: 'object',
        required: ['sessionId'],
        properties: { sessionId: { type: 'string', minLength: 1, maxLength: 128 } },
      },
    },
  },
  (socket, req) => {
    // Buffer the first sync frame while the PostgreSQL lookup is in flight.
    const pending: RawData[] = [];
    let bytes = 0;
    const buffer = (data: RawData) => {
      bytes += Array.isArray(data)
        ? data.reduce((total, part) => total + part.byteLength, 0)
        : data.byteLength;
      if (bytes > 1024 * 1024 || pending.length >= 32) {
        socket.close(1009, 'Too many frames before room load');
        return;
      }
      pending.push(data);
    };
    socket.on('message', buffer);
    const onLoadError = (err: Error) => req.log.warn({ err }, 'Socket error while loading board');
    socket.on('error', onLoadError);

    void boards
      .get(req.params.id)
      .then(({ room }) => {
        if (socket.readyState !== socket.OPEN) return;
        const { sessionId } = req.query;
        room.handleSocketConnect({ sessionId, socket });
        for (const message of pending) {
          room.handleSocketMessage(
            sessionId,
            Array.isArray(message) ? Buffer.concat(message) : message,
            socket,
          );
        }
      })
      .catch((err) => {
        req.log.error({ err }, 'Could not connect to board');
        if (socket.readyState === socket.OPEN) socket.close(1011, 'Could not load board');
      })
      .finally(() => {
        socket.off('message', buffer);
        socket.off('error', onLoadError);
      });
  },
);

app.get<BoardRoute>('/boards/:id/snapshot', { schema: { params: boardParams } }, async (req) => {
  const { storage } = await boards.get(req.params.id);
  return storage.getSnapshot();
});

app.post<BoardRoute & { Body: Edit }>(
  '/boards/:id/edits',
  { schema: { params: boardParams, body: editBodySchema } },
  async (req) => {
    const { room } = await boards.get(req.params.id);
    return { clock: applyEdit(room, req.body) };
  },
);

const imageTypes = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const;
type ImageExtension = keyof typeof imageTypes;
const assetParams = {
  type: 'object',
  required: ['name'],
  properties: { name: { type: 'string', pattern: '^[a-f0-9]{64}\\.(png|jpg|webp)$' } },
};

app.addContentTypeParser(Object.values(imageTypes), { parseAs: 'buffer' }, (_req, body, done) =>
  done(null, body),
);
app.put<{ Body: Buffer }>('/uploads', async (req, reply) => {
  const extension = Object.entries(imageTypes).find(
    ([, type]) => type === req.headers['content-type'],
  )?.[0];
  if (!extension || !Buffer.isBuffer(req.body) || !req.body.length) {
    return reply.code(415).send({ error: 'Expected a PNG, JPEG, or WebP image' });
  }
  const hash = createHash('sha256').update(req.body).digest('hex');
  const name = `${hash}.${extension}`;
  const temp = join(assetDir, randomUUID());
  try {
    await writeFile(temp, req.body, { flag: 'wx' });
    await rename(temp, join(assetDir, name));
  } finally {
    await rm(temp, { force: true });
  }
  return reply.code(201).send({ src: `/uploads/${name}` });
});

app.get<{ Params: { name: string } }>(
  '/uploads/:name',
  { schema: { params: assetParams } },
  async (req, reply) => {
    const { name } = req.params;
    const extension = name.split('.')[1] as ImageExtension;
    try {
      return reply
        .type(imageTypes[extension])
        .header('Content-Security-Policy', "default-src 'none'")
        .header('X-Content-Type-Options', 'nosniff')
        .send(await readFile(join(assetDir, name)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return reply.code(404).send({ error: 'Image not found' });
    }
  },
);

app.get('/health', () => ({ ok: true }));
await app.listen({ host, port });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().catch((err) => {
      app.log.error({ err }, 'Shutdown failed');
      process.exitCode = 1;
    });
  });
}
