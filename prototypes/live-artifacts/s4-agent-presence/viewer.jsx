import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { HocuspocusProvider } from '@hocuspocus/provider'
import Collaboration from '@tiptap/extension-collaboration'
import CollaborationCaret from '@tiptap/extension-collaboration-caret'
import { EditorContent, useEditor } from '@tiptap/react'
import { documentExtensions, field } from './document.mjs'
import { renderCaret } from './caret.js'
import './viewer.css'

const params = new URLSearchParams(location.search)
const name = params.get('doc') || 'release-notes'
const viewer = params.get('viewer') || 'Avery'
const color = viewer === 'Morgan' ? '#966128' : '#287562'
const url = new URL('/live', location.href)
url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
const provider = new HocuspocusProvider({ url: url.href, name })

const example = 'This release brings **shared review** into the workspace. Open a document, invite your team, and follow revisions as they happen. You can leave notes in the review section while the release bot updates the summary in real time.'

function Viewer() {
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const editor = useEditor({
    extensions: [
      ...documentExtensions,
      Collaboration.configure({ document: provider.document, field }),
      CollaborationCaret.configure({ provider, user: { name: viewer, color }, render: renderCaret }),
    ],
  })

  async function rewrite() {
    setRunning(true)
    setError('')
    try {
      const response = await fetch(`/spike/doc/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'replaceBlock', blockId: 'summary', markdown: example }),
      })
      if (!response.ok) throw new Error((await response.json()).error)
    } catch (error) {
      setError(error.message)
    } finally {
      setRunning(false)
    }
  }

  return (
    <main>
      <header>
        <span>Shelf / Live document</span>
        <span className="viewer"><i style={{ background: color }} />{viewer}</span>
      </header>
      <section aria-labelledby="title">
        <div className="title-row">
          <h1 id="title">Release notes</h1>
          <button type="button" disabled={running} onClick={rewrite}>Rewrite summary</button>
        </div>
        {error && <p role="alert">{error}</p>}
        <EditorContent editor={editor} />
      </section>
    </main>
  )
}

createRoot(document.getElementById('root')).render(<Viewer />)
