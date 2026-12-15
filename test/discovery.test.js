import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFinder, renderSessions } from '../discovery.js'
import { PAGE_BYTES, parseRequest, readPage } from '../transcript.js'

const exec = { signal: new AbortController().signal, agent: { id: 'caller' } }
const message = (text, seq = 0) => ({ seq, type: 'user/message', surfaceOp: 'append', time: seq,
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const session = (id, extra) => ({ header: { id, createdAt: 100, cwd: `D:\\${id}`, ...extra } })

function fixture(ids) {
  const opened = [], closed = []
  const headers = ids.map(id => typeof id === 'string' ? session(id) : id)
  const service = {
    async listSessions() { return headers },
    async searchSessions() { return { items: [] } },
    async observeSession(id, options) {
      assert.equal(options.projectionMode, 'none')
      opened.push(id)
      return { events: [message(`这是${id}发布记录`)], [Symbol.dispose]() { closed.push(id) } }
    },
    async readTitleSnapshots(keys) {
      return keys.map(id => ({ status: 'fulfilled', sessionId: id, value: { title: { title: `标题 ${id}` } } }))
    },
  }
  return { service, opened, closed, headers, find: createFinder(service) }
}

test('lists other projects first, keeps derived sessions available and pages past new arrivals', async () => {
  const ids = Array.from({ length: 9 }, (_, i) => `p${i}`)
  const { find, opened, headers, service } = fixture(['caller', session('child', { origin: 'subagent' }), ...ids])
  service.searchSessions = () => assert.fail('listing must not run search')
  const first = await find({}, exec)
  assert.deepEqual(first.sessions.map(s => s.session_id), ids.slice(0, 8))
  assert.match(renderSessions(first), /p0 · 1970-01-01T00:00:00.100Z · 标题 p0 · D:\\p0/)
  headers.unshift(session('new'))
  const next = await find({ cursor: first.cursor }, exec)
  assert.deepEqual(next.sessions.map(s => s.session_id), ['p8', 'child'])
  assert.equal(next.cursor, null)
  assert.deepEqual(opened, [])
  await assert.rejects(find({ cursor: first.cursor, query: 'x' }, exec), /cursor/)
  await assert.rejects(find({ cursor: first.cursor }, { ...exec, agent: { id: 'other' } }), /cursor/)
  await assert.rejects(find({ cursor: 'bad' }, exec), /cursor/)
  await assert.rejects(find({ query: 'x'.repeat(257) }, exec), /Invalid query/)
})

test('rechecks indexed hits and finds Chinese substrings with a readable seq outside the index', async () => {
  const { find, service, opened, closed } = fixture(['caller', 'another', 'hidden', 'indexed'])
  service.searchSessions = async ({ query }, { signal }) => {
    assert.equal(query, '发布')
    assert.equal(signal, exec.signal)
    return { items: ['caller', 'hidden', 'indexed'].map(id => ({ ...session(id), bestMatch: { snippet: 'private 发布' } })) }
  }
  const observe = service.observeSession
  service.observeSession = async (id, opts) => {
    const snap = await observe(id, opts)
    if (id === 'hidden') {
      snap.inheritedEventCount = 1
      snap.events.push({ ...message('private 发布', 1), surfaceOp: { op: 'replace' } },
        { ...message('', 2), type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'private 发布' }] } } },
        { ...message('', 3), type: 'tool/call', data: { name: 'find_sessions', arguments: '发布' } })
    }
    return snap
  }
  const page = await find({ query: ' 发布 ' }, exec)
  assert.deepEqual(page.sessions.map(s => s.session_id), ['indexed', 'another'])
  assert.deepEqual(opened, ['hidden', 'indexed', 'another'])
  assert.deepEqual(closed, opened)
  assert.doesNotMatch(JSON.stringify(page), /private|hidden|caller/)
  const { session_id, matches: [match] } = page.sessions[1]
  const detail = readPage([message('这是another发布记录')], parseRequest({ session_id, seq: match.seq }))
  assert.equal(detail.turns[0].records[0].text, match.text)
  assert.match(renderSessions(page), /#0 user: 这是another发布记录/)
})

test('works without FTS, skips missing sessions, and continues without re-running the index', async () => {
  const { find, service, opened, closed } = fixture(['gone', ...Array.from({ length: 10 }, (_, i) => `s${i}`)])
  let searches = 0
  service.searchSessions = async () => { searches++; throw Object.assign(new Error(), { code: 'SESSION_QUERY_SEARCH_DISABLED' }) }
  const observe = service.observeSession
  service.observeSession = (id, opts) => {
    if (id === 'gone') throw Object.assign(new Error(), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    return observe(id, opts)
  }
  const page = await find({ query: '发布 记录' }, exec)
  assert.equal(page.skipped, 1)
  assert.match(renderSessions(page), /Unavailable sessions skipped: 1/)
  const next = await find({ cursor: page.cursor }, exec)
  assert.deepEqual(next.sessions.map(s => s.session_id), ['s8', 's9'])
  assert.equal(searches, 1)
  assert.equal(next.cursor, null)
  assert.deepEqual(closed, opened)
  assert.equal((await find({ query: '发布 unrelated' }, exec)).sessions.length, 0)
})

test('releases observations on cancellation', async () => {
  const { find, service, opened, closed } = fixture(['one', 'two'])
  const controller = new AbortController()
  const observe = service.observeSession
  service.observeSession = (id, opts) => { controller.abort(); return observe(id, opts) }
  await assert.rejects(find({ query: '发布' }, { signal: controller.signal }), { name: 'AbortError' })
  assert.deepEqual(opened, ['one'])
  assert.deepEqual(closed, opened)
})

test('combines terms across messages and includes execution evidence for a tool name', async () => {
  const { service, find } = fixture(['project'])
  service.observeSession = async () => ({
    events: [message('SessionFlow'), message('publish to npm', 1),
      { type: 'tool/call', seq: 2, data: { name: 'pwsh', arguments: 'npm test', callId: 'a' } },
      { type: 'tool/result', seq: 3, surfaceOp: 'append', data: { message: {
        toolCallId: 'a', isError: true, content: [{ type: 'text', text: 'test failed' }],
      } } }],
    [Symbol.dispose]() {},
  })
  const page = await find({ query: 'SessionFlow npm' }, exec)
  assert.deepEqual(page.sessions[0].matches.map(m => m.seq), [0, 1])
  assert.match(renderSessions(await find({ query: 'pwsh' }, exec)), /#2 pwsh \[error\]: npm test → test failed/)
})

test('keeps escaped output bounded and resumes at the first session that did not fit', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `project-${i}`)
  const long = '\u0000'.repeat(1000)
  const { service, find } = fixture(ids.map(id => session(id, { cwd: long })))
  service.observeSession = async () => ({
    events: ['alpha', 'beta', 'gamma'].map((word, seq) => message(word + long, seq)),
    [Symbol.dispose]() {},
  })
  service.readTitleSnapshots = async keys => keys.toReversed().map(id => ({
    status: 'fulfilled', sessionId: id, value: { title: { title: id + long } },
  }))
  const seen = []
  let args = { query: 'alpha beta gamma' }
  do {
    const page = await find(args, exec)
    assert.ok(page.sessions.length > 0 && page.sessions.length < 8)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= PAGE_BYTES)
    assert.ok(Buffer.byteLength(renderSessions(page)) <= PAGE_BYTES)
    for (const item of page.sessions) {
      assert.ok(item.title.startsWith(item.session_id))
      seen.push(item.session_id)
    }
    args = { cursor: page.cursor }
    assert.ok(seen.length <= ids.length)
  } while (args.cursor)
  assert.deepEqual(seen, ids)
})
