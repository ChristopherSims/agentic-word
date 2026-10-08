// Actual configured-provider requests against an explicitly owned dev profile.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
const port = process.argv[process.argv.indexOf('--port') + 1]
const editOnly = process.argv.includes('--edit-only')
assert.match(port ?? '', /^\d{4,5}$/, 'Pass --port for the owned isolated application')
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
try {
  const page = browser.contexts().flatMap(context => context.pages()).find(page => page.url().startsWith('http://localhost:'))
  assert.ok(page, 'Owned renderer is unavailable')
  await page.waitForFunction(() => !!document.querySelector('.tiptap')?.editor)
  assert.equal(await page.evaluate(() => document.querySelector('.tiptap').editor.getText().trim()), '', 'Refusing to test over an existing document')
  await page.evaluate(async () => {
    const { useAppStore } = await import('/store/app-store.ts')
    // Keep unrelated automatic completions out of this disposable QA run.
    useAppStore.getState().setInlineSuggestionsEnabled(false)
  })
  await page.evaluate(() => {
    window.__liveProviderUnsubscribe?.forEach(unsubscribe => unsubscribe())
    window.__beginLiveEvidence = () => {
      window.__liveProviderEvidence = { tokens: 0, done: false, error: false, marker: false, requestId: null, receiptVerified: false, modelHash: null }
    }
    window.__beginLiveEvidence()
    window.__liveProviderUnsubscribe = [
    window.wordapp.on('agent-run-scope', data => {
      if (data.chatRequestId && !window.__liveProviderEvidence.requestId) window.__liveProviderEvidence.requestId = data.chatRequestId
    }),
    window.wordapp.on('agent-stream-token', data => {
      if (data.chatRequestId === window.__liveProviderEvidence.requestId) window.__liveProviderEvidence.tokens++
    }),
    window.wordapp.on('agent-stream-done', data => {
      if (data.chatRequestId !== window.__liveProviderEvidence.requestId) return
      window.__liveProviderEvidence.done = true
      window.__liveProviderEvidence.marker = String(data.fullContent).includes('LIVE_PROVIDER_OK')
    }),
    window.wordapp.on('agent-stream-error', data => {
      if (data.chatRequestId === window.__liveProviderEvidence.requestId) window.__liveProviderEvidence.error = true
    }),
    window.wordapp.on('agent-tool-results', data => {
      if (data.chatRequestId !== window.__liveProviderEvidence.requestId) return
      const call = data.toolCalls?.find(call =>
        call.toolName === 'structured_document_edit' && call.result?.success === true &&
        call.result.result?.status === 'applied' && /^[a-f0-9]{64}$/.test(call.result.result.modelHash) &&
        typeof call.result.result.runId === 'string')
      if (call) {
        window.__liveProviderEvidence.receiptVerified = true
        window.__liveProviderEvidence.modelHash = call.result.result.modelHash
      }
    })]
  })
  if (!editOnly) {
  await page.getByPlaceholder('Ask the AI...').fill('This is a disposable connectivity test. Do not edit the document or use tools. Reply with LIVE_PROVIDER_OK.')
  await page.getByPlaceholder('Ask the AI...').press('Enter')
  await page.waitForFunction(() => window.__liveProviderEvidence.done || window.__liveProviderEvidence.error, undefined, { timeout: 120000 })
  const evidence = await page.evaluate(() => window.__liveProviderEvidence)
  assert.equal(evidence.error, false, 'Configured live provider returned an error; inspect sanitized application diagnostics')
  assert.ok(evidence.tokens > 0, 'No real streaming token events were received')
  assert.equal(evidence.marker, true, 'The live response did not contain the requested connectivity marker')
  await page.getByText('LIVE_PROVIDER_OK', { exact: false }).last().waitFor()
  console.log(`PASS: configured live provider authenticated and streamed ${evidence.tokens} real token events`)
  await page.getByRole('button', { name: 'New Tab (Ctrl+T)', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor?.getText().trim() === '' &&
    !document.body.innerText.includes('LIVE_PROVIDER_OK'))
  await page.evaluate(() => window.__beginLiveEvidence())
  await page.getByPlaceholder('Ask the AI...').fill('Do not edit or use tools. Write an uninterrupted 1200-word fictional story about a lighthouse. No preamble, headings or explanation.')
  await page.getByPlaceholder('Ask the AI...').press('Enter')
  await page.waitForFunction(() => window.__liveProviderEvidence.tokens > 0 || window.__liveProviderEvidence.error, undefined, { timeout: 120000 })
  assert.equal(await page.evaluate(() => window.__liveProviderEvidence.error), false, 'Long live request failed before cancellation')
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click()
  await page.getByRole('button', { name: 'Stop generating', exact: true }).waitFor({ state: 'hidden' })
  const cancelledText = await page.locator('body').innerText()
  await page.waitForTimeout(1500)
  assert.equal(await page.locator('body').innerText(), cancelledText, 'Late live tokens changed the UI after cancellation')
  console.log('PASS: existing Stop control cancels a real streamed request and drops late UI tokens')
  await page.getByRole('button', { name: 'New Tab (Ctrl+T)', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.tiptap')?.editor?.getText().trim() === '' &&
    !document.body.innerText.includes('1200-word'))
  }
  await page.evaluate(() => window.__beginLiveEvidence())
  await page.evaluate(() => {
    document.querySelector('.tiptap').editor.commands.setContent(
      '<h1>Original section</h1><p>Original paragraph.</p><table><tbody><tr><td><p>Original cell</p></td><td><p>Keep cell</p></td></tr></tbody></table><h1>Second section</h1><p>Keep paragraph.</p>', true)
  })
  const planningContext = await page.evaluate(() => window.wordapp.backendTools.context())
  assert.ok(planningContext.baseModelHash && planningContext.tables?.length === 1 && planningContext.outline?.length === 2,
    'Authoritative canonical planning context is unavailable')
  await page.getByPlaceholder('Ask the AI...').fill(
    'This is a disposable structured edit test. The editor has already captured this authoritative planning context: ' +
    JSON.stringify(planningContext) +
    '. Use structured_document_edit in one batch to table_set_cell at row 0 column 0 to VERIFIED_TABLE and heading_set_text on the first heading to VERIFIED_SECTION, using these exact block IDs and baseModelHash. Do not use document_replace or plain-text editing tools. Stop after those two edits are acknowledged.')
  await page.getByPlaceholder('Ask the AI...').press('Enter')
  const reviewDeadline = Date.now() + 115000
  let reviewButton
  while (Date.now() < reviewDeadline) {
    const dialog = page.getByRole('dialog').filter({ hasText: 'Agent Approval Required' })
    if (await dialog.isVisible()) {
      const text = await dialog.innerText({ timeout: 1000 }).catch(() => null)
      if (!text) continue
      assert.match(text, /execute:\s*(structured_document_edit|document_planning_context)\b/,
        'Refusing approval of an unrelated tool')
      if (/execute:\s*structured_document_edit\b/.test(text)) {
        const args = JSON.parse(await dialog.locator('pre').innerText())
        assert.equal(args.baseModelHash, planningContext.baseModelHash)
        assert.equal(args.ops.length, 2)
        const cell = args.ops.find(op => op.op === 'table_set_cell')
        const heading = args.ops.find(op => op.op === 'heading_set_text')
        assert.ok(cell && heading, 'Refusing unrelated structured operations')
        assert.equal(cell.target.blockId, planningContext.tables[0].blockId)
        assert.equal(cell.row, 0)
        assert.equal(cell.column, 0)
        assert.equal(cell.text, 'VERIFIED_TABLE')
        assert.equal(heading.target.blockId, planningContext.outline[0].blockId)
        assert.equal(heading.text, 'VERIFIED_SECTION')
      }
      await dialog.getByRole('button', { name: 'Approve', exact: true }).click()
      console.log('Accepted the owned expected-tool permission dialog')
      await dialog.waitFor({ state: 'hidden', timeout: 5000 })
    }
    for (const name of ['Accept All', 'Accept']) {
      const button = page.getByRole('button', { name, exact: true }).first()
      if (await button.isVisible()) { reviewButton = button; break }
    }
    if (reviewButton) break
    await page.waitForTimeout(100)
  }
  assert.ok(reviewButton, 'No visible Accept review control appeared within the owned request deadline')
  assert.equal(await page.evaluate(() => document.querySelector('.tiptap').editor.getText().includes('VERIFIED_TABLE')), false,
    'Structured edit changed the editor before review acceptance')
  await reviewButton.click()
  await page.waitForFunction(() => {
    const editor = document.querySelector('.tiptap').editor
    return editor.getText().includes('VERIFIED_TABLE') && editor.getText().includes('VERIFIED_SECTION')
  }, undefined, { timeout: 30000 })
  const finalModel = await page.evaluate(() => document.querySelector('.tiptap').editor.getJSON())
  assert.equal(finalModel.content.filter(node => node.type === 'table').length, 1)
  assert.equal(finalModel.content.filter(node => node.type === 'heading').length, 2)
  await page.waitForFunction(() => window.__liveProviderEvidence.receiptVerified, undefined, { timeout: 30000 })
  assert.equal(await page.evaluate(() => window.__liveProviderEvidence.modelHash),
    createHash('sha256').update(JSON.stringify(finalModel)).digest('hex'),
    'The authoritative receipt hash does not match the applied editor model')
  console.log('PASS: real provider planned canonical table/section edits; review applied them with a main-verified model receipt')
} finally {
  for (const context of browser.contexts()) for (const page of context.pages()) {
    await page.evaluate(async () => {
      const requestId = window.__liveProviderEvidence?.requestId
      if (requestId) await window.wordapp.agent.cancelCompletion(requestId)
      window.__liveProviderUnsubscribe?.forEach(unsubscribe => unsubscribe())
    }).catch(() => {})
  }
  await browser.close()
}
