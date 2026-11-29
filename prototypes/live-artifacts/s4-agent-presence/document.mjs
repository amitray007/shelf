import UniqueID from '@tiptap/extension-unique-id'
import StarterKit from '@tiptap/starter-kit'

export const field = 'default'
export const documentExtensions = [
  StarterKit.configure({ undoRedo: false }),
  UniqueID.configure({ types: 'all' }),
]

export const initialDocument = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      attrs: { id: 'summary' },
      content: [{ type: 'text', text: 'The summary is ready for a rewrite.' }],
    },
    {
      type: 'paragraph',
      attrs: { id: 'notes' },
      content: [{ type: 'text', text: 'Notes from the review.' }],
    },
  ],
}
