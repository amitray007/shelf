import { getSchema } from '@tiptap/core'
import { generateUniqueIds } from '@tiptap/extension-unique-id'
import { MarkdownManager } from '@tiptap/markdown'
import { documentExtensions } from './document.mjs'

export const schema = getSchema(documentExtensions)
const markdown = new MarkdownManager({ extensions: documentExtensions })

export function parseBlock(source, id) {
  const parsed = markdown.parse(source)
  if (parsed.content?.length !== 1) throw new Error('Supply one Markdown block')
  const [block] = parsed.content
  block.attrs = { ...block.attrs, id }
  const identified = schema.nodeFromJSON(generateUniqueIds(parsed, documentExtensions)).firstChild
  identified.check()
  return identified
}
