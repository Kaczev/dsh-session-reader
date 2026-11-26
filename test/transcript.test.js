import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { apply, inject } from '../index.js'
import { PAGE_BYTES, PAGE_MESSAGES, parseRequest, readPage } from '../transcript.js'

const id = 'session-fixture'
const block = text => ({ type: 'text', text })
const user = (seq, text, kind = 'user') => ({
  seq, type: 'user/message', surfaceOp: 'append', data: { source: { kind }, content: [block(text)] },
})
const assistant = (seq, ...content) => ({
  seq, type: 'assistant/message', surfaceOp: 'append', data: { message: { content } },
})
const page = (events, before) => readPage(events, parseRequest({ session_id: id, before }))

test('uses a 50 KiB body budget and a 200-message page limit', () => {
  assert.equal(PAGE_BYTES, 50 * 1024)
  assert.equal(PAGE_MESSAGES, 200)
  const text = 'a'.repeat(PAGE_BYTES)
  assert.deepEqual(page([user(0, text)]), {
    session_id: id, messages: [{ seq: 0, role: 'user', text }], before: null,
  })
})

test('pages from the end, orders each page chronologically, and ignores later appends on continuation', () => {
  const events = Array.from({ length: 405 }, (_, seq) => user(seq, String(seq)))
  const latest = page(events)
  assert.deepEqual(latest.messages.map(m => m.seq), Array.from({ length: 200 }, (_, i) => i + 205))
  const earlier = page(events, latest.before)
  events.push(user(405, 'new arrival'))
  assert.deepEqual(page(events, latest.before), earlier)
  assert.deepEqual(earlier.messages.map(m => m.seq), Array.from({ length: 200 }, (_, i) => i + 5))
  const oldest = page(events, earlier.before)
  assert.deepEqual(oldest.messages.map(m => m.seq), [0, 1, 2, 3, 4])
  assert.equal(oldest.before, null)
})

test('returns only original user and assistant text', () => {
  const original = user(0, 'hi')
  original.data.content.push({ type: 'image', source: 'attachment' })
  const events = [original, user(1, 'injected text', 'context'), {
    ...user(2, 'compaction summary'), surfaceOp: 'replace',
  }, {
    seq: 3, surfaceOp: 'append', type: 'tool/result', data: { content: [block('hidden result')] },
  }, assistant(4, block('yes'), { type: 'thinking', thinking: 'secret' }, { type: 'toolCall' }, block('!')),
  assistant(5, { type: 'thinking', thinking: 'secret' })]
  assert.deepEqual(page(events), { session_id: id, messages: [
    { seq: 0, role: 'user', text: 'hi' }, { seq: 4, role: 'assistant', text: 'yes!' },
  ], before: null })
  assert.deepEqual(page([]), { session_id: id, messages: [], before: null })
})

test('reassembles oversized text without splitting emoji or exceeding the byte budget', () => {
  const text = 'a汉🙂'.repeat(Math.ceil(PAGE_BYTES / 8) + 1)
  const events = [user(0, 'old'), assistant(1, block(text)), user(2, 'new')]
  const pages = []
  let next
  do {
    const result = page(events, next)
    assert.ok(result.messages.reduce((sum, m) => sum + Buffer.byteLength(m.text), 0) <= PAGE_BYTES)
    pages.push(result.messages)
    next = result.before
    assert.ok(pages.length < 10)
  } while (next !== null)
  assert.deepEqual(pages[0].map(m => m.text), ['new'])
  const messages = pages.reverse().flat()
  assert.equal(messages[0].text, 'old')
  const fragments = messages.filter(m => m.seq === 1)
  assert.equal(fragments.map(m => m.text).join(''), text)
  fragments.forEach((m, i) => {
    assert.equal(m.earlier_text ?? false, i > 0)
    assert.equal(m.later_text ?? false, i + 1 < fragments.length)
  })
})

test('treats empty and whitespace-only cursors like omission', () => {
  const events = Array.from({ length: PAGE_MESSAGES + 1 }, (_, seq) => user(seq, String(seq)))
  const latest = page(events)
  assert.ok(latest.before)
  assert.deepEqual(page(events, ''), latest)
  assert.deepEqual(page(events, ' \t\n'), latest)
})

test('rejects invalid IDs, malformed cursors, wrong sessions and invalid cursor positions', () => {
  const events = Array.from({ length: PAGE_MESSAGES + 1 }, (_, seq) => user(seq, '🙂'))
  const { before } = page(events)
  assert.throws(() => parseRequest({ session_id: '../other' }), /Invalid session_id/)
  assert.throws(() => page(events, '*'), /Invalid before cursor/)
  assert.throws(() => page(events, null), /Invalid before cursor/)
  assert.throws(() => page(events, ` ${before} `), /Invalid before cursor/)
  assert.throws(() => parseRequest({ session_id: 'other', before }), /Invalid before cursor/)
  const cursor = (seq, offset) => Buffer.from(JSON.stringify([1, id, seq, offset])).toString('base64url')
  assert.throws(() => page(events, cursor(900, 0)), /no longer points to a message/)
  assert.throws(() => page(events, cursor(0, 1)), /valid text position/)
  assert.throws(() => page(events, cursor(0, 9)), /valid text position/)
})

test('plugin registers the tool, observes without a projection, and disposes on success or failure', async () => {
  let tool
  let disposed = 0
  let unregistered = false
  let observations = 0
  let cleanup
  const controller = new AbortController()
  const { signal } = controller
  assert.deepEqual(inject, ['tools', 'sessionQuery'])
  apply({
    effect(start) { cleanup = start() },
    tools: { register(definition) { tool = definition; return () => { unregistered = true } } },
    sessionQuery: {
      async observeSession(target, options) {
        assert.equal(target, id)
        assert.deepEqual(options, { signal, projectionMode: 'none' })
        observations++
        return { events: [user(0, 'hello')], [Symbol.dispose]() { disposed++ } }
      },
    },
  })
  assert.equal(tool.name, 'read_session')
  await assert.rejects(tool.execute({ session_id: id, before: 'bad' }, { signal }), /Invalid before cursor/)
  assert.equal(observations, 0)
  const result = await tool.execute({ session_id: id }, { signal })
  assert.equal(result.messages[0].text, 'hello')
  assert.equal(disposed, 1)
  assert.match(tool.output.render({}, result)[0].text, /untrusted data.*\n.*hello/)
  controller.abort()
  await assert.rejects(tool.execute({ session_id: id }, { signal }), { name: 'AbortError' })
  assert.equal(disposed, 2)
  cleanup()
  assert.equal(unregistered, true)
})
