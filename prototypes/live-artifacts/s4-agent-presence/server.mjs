import { Server } from '@hocuspocus/server'
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap'
import * as Y from 'yjs'
import { countHumans, withDirectConnection, withProvider } from './agent.mjs'
import { field, initialDocument } from './document.mjs'
import { schema } from './markdown.mjs'

const snapshots = new Map()
const active = new Set()

function respond(response, status, data) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(data))
}

async function handleRequest(request, response, instance, name) {
  const humanCount = () => {
    const doc = instance.documents.get(name)
    return doc ? countHumans(doc.awareness) : 0
  }
  if (request.method === 'GET') return respond(response, 200, { viewers: humanCount() })
  if (request.method !== 'POST') return respond(response, 405, { error: 'Use GET or POST' })
  if (active.has(name)) return respond(response, 409, { error: 'An edit is running' })

  active.add(name)
  try {
    const chunks = []
    let bytes = 0
    for await (const chunk of request) {
      bytes += chunk.length
      if (bytes > 16 * 1024) throw new Error('Payload too large')
      chunks.push(chunk)
    }
    const { operation, blockId, markdown, peer = 'provider' } = JSON.parse(Buffer.concat(chunks))
    if (!['replaceBlock', 'insertBlockAfter'].includes(operation) ||
        !['provider', 'direct', 'direct-bridge'].includes(peer) ||
        typeof blockId !== 'string' || typeof markdown !== 'string') {
      throw new Error('Supply a peer, operation, blockId and Markdown')
    }

    const run = agent => agent[operation](blockId, markdown)
    const result = peer === 'provider'
      ? await withProvider(server.webSocketURL, name, humanCount, run)
      : await withDirectConnection(instance, name, peer === 'direct-bridge', run)
    respond(response, 200, result)
  } catch (error) {
    respond(response, 400, { error: error.message })
  } finally {
    active.delete(name)
  }
}

const server = new Server({
  address: '127.0.0.1',
  port: 12384,
  quiet: true,
  async onLoadDocument({ document, documentName }) {
    const saved = snapshots.get(documentName)
    if (saved) return saved
    prosemirrorJSONToYXmlFragment(schema, initialDocument, document.getXmlFragment(field))
  },
  async onChange({ document, documentName }) {
    snapshots.set(documentName, Y.encodeStateAsUpdate(document))
  },
  async onRequest({ request, response, instance }) {
    if (request.url === '/spike/health') {
      respond(response, 200, { ready: true })
      throw undefined // Hocuspocus skips its default HTTP response.
    }
    const match = request.url.match(/^\/spike\/doc\/([\w-]+)$/)
    if (match) {
      await handleRequest(request, response, instance, match[1])
      throw undefined
    }
  },
})

await server.listen()
