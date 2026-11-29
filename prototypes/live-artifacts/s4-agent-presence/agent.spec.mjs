import { expect, test } from '@playwright/test'

const initialSummary = 'The summary is ready for a rewrite.'
const rewrite = 'Workspace teams can **now review** release notes together. Invite a colleague to the document and follow changes as they happen. The release bot updates the summary while reviewers leave notes below. Every edit reaches both viewers and the final version includes their contributions.'
const finalSummary = 'Workspace teams can now review release notes together. Invite a colleague to the document and follow changes as they happen. The release bot updates the summary while reviewers leave notes below. Every edit reaches both viewers and the final version includes their contributions.'
const notesBefore = 'Notes from the review.'
const notesAfter = 'Notes from the review. Approved by Morgan.'

const route = doc => `/spike/doc/${doc}`
const summary = page => page.locator('[data-id="summary"]')
const notes = page => page.locator('[data-id="notes"]')
const bot = page => summary(page).locator('.caret-agent .caret-label')

async function openViewer(browser, baseURL, doc, viewer) {
  const context = await browser.newContext({ baseURL, viewport: { width: 1000, height: 560 } })
  const page = await context.newPage()
  await page.goto(`/?doc=${doc}&viewer=${viewer}`)
  await expect(summary(page)).toBeVisible()
  return { context, page }
}

async function textWithoutCaret(locator) {
  return locator.evaluate(element => {
    const copy = element.cloneNode(true)
    for (const caret of copy.querySelectorAll('.caret')) caret.remove()
    return copy.textContent
  })
}

async function post(request, doc, data) {
  const start = performance.now()
  const response = await request.post(route(doc), { data })
  const result = await response.json()
  const requestMs = performance.now() - start
  expect(response.ok(), JSON.stringify(result)).toBe(true)
  return { ...result, requestMs }
}

async function expectViewers(request, doc, expected) {
  await expect.poll(async () => (await (await request.get(route(doc))).json()).viewers)
    .toBe(expected)
}

test('two viewers see named presence, incremental text and a concurrent human edit', async ({
  browser, baseURL, request,
}, info) => {
  const doc = `observed-${info.repeatEachIndex}-${info.retry}`
  const avery = await openViewer(browser, baseURL, doc, 'Avery')
  const morgan = await openViewer(browser, baseURL, doc, 'Morgan')
  const pages = [avery.page, morgan.page]
  await expectViewers(request, doc, 2)

  // Listen before the request so the test captures a brief first chunk even
  // when the browser and Playwright runner are on different schedules.
  for (const page of pages) {
    await page.locator('.tiptap').evaluate(editor => {
      window.summaryStates = []
      const observer = new MutationObserver(() => {
        const block = editor.querySelector('[data-id="summary"]')
        const copy = block.cloneNode(true)
        for (const caret of copy.querySelectorAll('.caret')) caret.remove()
        const label = block.querySelector('.caret-agent .caret-label')
        window.summaryStates.push({
          text: copy.textContent,
          label: label?.textContent,
          robot: Boolean(label?.querySelector('.caret-robot')),
          selection: copy.querySelector('.ProseMirror-yjs-selection')?.textContent,
        })
      })
      observer.observe(editor, { attributes: true, characterData: true, childList: true, subtree: true })
    })
  }

  const pending = post(request, doc, { operation: 'replaceBlock', blockId: 'summary', markdown: rewrite })
  await Promise.all(pages.map(async page => {
    await expect(bot(page)).toBeVisible()
    await expect.poll(() => page.evaluate(() => window.summaryStates)).toContainEqual({
      text: initialSummary,
      label: 'Release botRewriting the summary',
      robot: true,
      selection: initialSummary,
    })
    await expect.poll(() => page.evaluate(() => window.summaryStates.map(state => state.text)))
      .toContain('Workspace teams can')
  }))
  await expect(notes(morgan.page)).toHaveText(notesBefore)
  await notes(morgan.page).click()
  await morgan.page.keyboard.press('End')
  await morgan.page.keyboard.insertText(' Approved by Morgan.')
  expect(await textWithoutCaret(summary(morgan.page))).not.toBe(finalSummary)

  for (const page of pages) {
    const partial = await textWithoutCaret(summary(page))
    expect(partial).not.toBe(initialSummary)
    expect(partial).not.toBe(finalSummary)
  }
  await Promise.all([
    avery.page.screenshot({ path: 'screenshots/avery.png' }),
    morgan.page.screenshot({ path: 'screenshots/morgan.png' }),
  ])

  const paced = await pending
  expect(paced.viewers).toBe(2)
  expect(paced.writes).toHaveLength(15)
  expect(paced.writes[0]).toBeGreaterThanOrEqual(280)
  expect(paced.elapsedMs).toBeGreaterThan(1200)

  for (const page of pages) {
    await expect.poll(() => textWithoutCaret(summary(page))).toBe(finalSummary)
    await expect(summary(page).locator('strong')).toHaveText('now review')
    await expect.poll(() => textWithoutCaret(notes(page))).toBe(notesAfter)
    await expect(bot(page)).toHaveCount(0)
  }

  await Promise.all([avery.context.close(), morgan.context.close()])
  await expectViewers(request, doc, 0)

  const unobservedDoc = `unobserved-${info.repeatEachIndex}-${info.retry}`
  await expectViewers(request, unobservedDoc, 0)
  const instant = await post(request, unobservedDoc, {
    operation: 'replaceBlock', blockId: 'summary', markdown: rewrite,
  })
  expect(instant.viewers).toBe(0)
  expect(instant.writes).toHaveLength(1)
  expect(instant.elapsedMs).toBeLessThan(paced.elapsedMs / 10)
  expect(instant.requestMs).toBeLessThan(paced.requestMs / 5)

  const reopened = await openViewer(browser, baseURL, unobservedDoc, 'Avery')
  await expect(summary(reopened.page)).toHaveText(finalSummary)
  await expect(summary(reopened.page).locator('strong')).toHaveText('now review')
  await reopened.context.close()

  console.log(JSON.stringify({ paced, instant }))
})

test('direct edits arrive without a caret, and an explicit awareness bridge adds one', async ({
  browser, baseURL, request,
}, info) => {
  const doc = `direct-${info.repeatEachIndex}-${info.retry}`
  const { context, page } = await openViewer(browser, baseURL, doc, 'Avery')
  await expectViewers(request, doc, 1)
  await page.locator('.tiptap').evaluate(editor => {
    window.sawAgentCaret = false
    const observer = new MutationObserver(() => {
      if (editor.querySelector('.caret-agent')) window.sawAgentCaret = true
    })
    observer.observe(editor, { childList: true, subtree: true })
  })
  const direct = await post(request, doc, {
    peer: 'direct',
    operation: 'insertBlockAfter',
    blockId: 'summary',
    markdown: '## First heading has six words',
  })
  const heading = page.getByRole('heading', { name: 'First heading has six words', exact: true })
  await expect(summary(page).locator('+ h2')).toHaveText('First heading has six words')
  await expect(heading).toHaveAttribute('data-id', direct.outputId)
  expect(direct.writes).toHaveLength(2)
  expect(await page.evaluate(() => window.sawAgentCaret)).toBe(false)

  const bridgedPending = post(request, doc, {
    peer: 'direct-bridge',
    operation: 'replaceBlock',
    blockId: 'summary',
    markdown: 'A direct edit with explicit presence reaches the browser.',
  })
  await expect(bot(page)).toContainText('Release bot')
  await expect(bot(page).locator('.caret-status')).toHaveText('Rewriting the summary')
  const bridged = await bridgedPending
  expect(bridged.writes).toHaveLength(3)
  await expect(summary(page)).toHaveText('A direct edit with explicit presence reaches the browser.')
  await expect(bot(page)).toHaveCount(0)
  await expect(heading).toHaveAttribute('data-id', direct.outputId)
  await context.close()

  console.log(JSON.stringify({ direct, bridged }))
})
