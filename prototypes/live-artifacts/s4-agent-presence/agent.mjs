import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { Selection } from '@tiptap/pm/state'
import {
  absolutePositionToRelativePosition,
  initProseMirrorDoc,
  updateYFragment,
} from '@tiptap/y-tiptap'
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { field } from './document.mjs'
import { parseBlock, schema } from './markdown.mjs'

export const presence = {
  user: { name: 'Release bot', color: '#7041bb' },
  kind: 'agent',
  status: 'Rewriting the summary',
}

// The caret extension's render hook receives only the nested user object.
function withCursor(cursor) {
  const { kind, status, user } = presence
  return { ...presence, user: { ...user, kind, status }, cursor }
}

const origin = 'release-bot'
const leadMs = 300
const intervalMs = 75
const wordsPerChunk = 3

export function countHumans(awareness) {
  return [...awareness.getStates().values()].filter(state => state.kind !== 'agent').length
}

function findBlock(fragment, id) {
  const { doc, meta } = initProseMirrorDoc(fragment, schema)
  let found
  doc.forEach((node, offset, index) => {
    if (node.attrs.id === id) found = { node, offset, index, doc, meta }
  })
  if (!found) throw new Error(`Top-level block ${id} was not found`)
  return found
}

function relativeCursor(fragment, block, highlight) {
  const { doc, meta, node, offset } = block
  const pack = position => absolutePositionToRelativePosition(position, fragment, meta.mapping)
  const first = Selection.findFrom(doc.resolve(offset), 1, true)
  const last = Selection.findFrom(doc.resolve(offset + node.nodeSize), -1, true)
  // A leaf block has no text cursor position of its own.
  if (!first || !last || first.from > last.to) {
    const position = pack(offset)
    return { anchor: position, head: position }
  }
  return { anchor: pack(highlight ? first.from : last.to), head: pack(last.to) }
}

function pacedPrefixes(block) {
  const wordEnds = []
  function collectWords(textblock, offset) {
    const text = textblock.textBetween(0, textblock.content.size, '', ' ')
    for (const word of text.matchAll(/\S+/gu)) wordEnds.push(offset + word.index + word[0].length)
  }

  if (block.isTextblock) collectWords(block, 0)
  else {
    block.descendants((node, offset) => {
      if (node.isTextblock) {
        collectWords(node, offset + 1)
        return false
      }
    })
  }

  return wordEnds
    .slice(0, -1)
    .filter((_, index) => (index + 1) % wordsPerChunk === 0)
    .map(end => block.cut(0, end))
    .concat(block)
}

function writeBlock(doc, fragment, block, content, insert) {
  let element = fragment.get(block.index)
  if (insert || element.nodeName !== content.type.name) {
    element = new Y.XmlElement(content.type.name)
    if (!insert) fragment.delete(block.index, 1)
    fragment.insert(block.index + Number(insert), [element])
  }
  updateYFragment(doc, element, content, block.meta)
}

export function blockOperations({ doc, transact, publish, humanCount }) {
  async function edit(blockId, markdown, insert) {
    const fragment = doc.getXmlFragment(field)
    const outputId = insert ? randomUUID() : blockId
    const finalBlock = parseBlock(markdown, outputId)
    const viewers = humanCount()
    const chunks = viewers ? pacedPrefixes(finalBlock) : [finalBlock]
    const started = performance.now()
    const writes = []
    const observe = (_update, _origin, _doc, transaction) => {
      if (transaction.local) writes.push(performance.now() - started)
    }
    doc.on('update', observe)

    try {
      const target = findBlock(fragment, blockId)
      if (viewers && publish) publish(relativeCursor(fragment, target, !insert))
      if (viewers) await delay(leadMs)

      for (const [index, content] of chunks.entries()) {
        if (index) await delay(intervalMs)
        await transact(current => {
          const block = findBlock(fragment, index ? outputId : blockId)
          writeBlock(current, fragment, block, content, insert && index === 0)
        })
        if (viewers && publish) publish(relativeCursor(fragment, findBlock(fragment, outputId), false))
      }

      return { outputId, viewers, writes, elapsedMs: performance.now() - started }
    } finally {
      doc.off('update', observe)
    }
  }

  return {
    replaceBlock: (id, markdown) => edit(id, markdown, false),
    insertBlockAfter: (id, markdown) => edit(id, markdown, true),
  }
}

async function waitFor(predicate, label) {
  const deadline = performance.now() + 5000
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await delay(10)
  }
}

export async function withProvider(url, name, humanCount, run) {
  const doc = new Y.Doc()
  const provider = new HocuspocusProvider({ url, name, document: doc })
  provider.awareness.setLocalState(presence)
  try {
    await waitFor(() => provider.synced, 'initial Yjs sync')
    const result = await run(blockOperations({
      doc,
      transact: change => doc.transact(() => change(doc), origin),
      publish: cursor => provider.awareness.setLocalState(withCursor(cursor)),
      humanCount,
    }))
    await waitFor(() => !provider.hasUnsyncedChanges, 'server acknowledgement')
    return result
  } finally {
    provider.destroy()
    doc.destroy()
  }
}

export async function withDirectConnection(server, name, bridge, run) {
  const connection = await server.openDirectConnection(name, presence)
  const doc = connection.document
  // A direct connection has no peer awareness. A separate Awareness instance
  // supplies a peer ID and clocks without claiming the document's own client ID.
  const identityDoc = bridge ? new Y.Doc() : null
  const awareness = identityDoc && new Awareness(identityDoc)
  const forward = () => applyAwarenessUpdate(
    doc.awareness,
    encodeAwarenessUpdate(awareness, [awareness.clientID]),
    origin,
  )
  awareness?.on('update', forward)

  try {
    return await run(blockOperations({
      doc,
      transact: change => connection.transact(change),
      publish: awareness && (cursor => awareness.setLocalState(withCursor(cursor))),
      humanCount: () => countHumans(doc.awareness),
    }))
  } finally {
    // Explicitly propagate the tombstone before destroying this ephemeral peer.
    awareness?.setLocalState(null)
    identityDoc?.destroy()
    await connection.disconnect()
  }
}
