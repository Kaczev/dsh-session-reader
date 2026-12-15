import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { apply, inject } from '../index.js'
import { ARCHIVE_PREFIX, PAGE_BYTES, parseRequest, readPage, renderPage } from '../transcript.js'

const id = 'session-fixture'
const block = text => ({ type: 'text', text })
const event = (seq, type, data, surfaceOp) => ({ seq, time: 1000 + seq, type, data, surfaceOp })
const start = (seq, turn) => event(seq, 'turn/start', { turn })
const end = (seq, turn, kind = 'completed') => event(seq, 'turn/end', { turn, reason: { kind, private: 'turn secret' } })
const user = (seq, content, kind = 'user') => event(seq, 'user/message', {
  source: { kind }, content: typeof content === 'string' ? [block(content)] : content,
}, 'append')
const assistant = (seq, ...content) => event(seq, 'assistant/message', {
  message: { content, source: { replayState: 'provider secret' } }, stream: ['raw stream'],
}, 'append')
const call = (seq, turn, step, callId, name, args) => event(seq, 'tool/call', {
  turn, step, callId, name, arguments: args,
})
const result = (seq, turn, step, callId, text, isError = false) => event(seq, 'tool/result', {
  turn, step, message: { toolCallId: callId, content: [block(text)], isError },
  meta: { secret: 'tool private' }, error: { reason: 'not model content' },
}, 'append')
const page = (events, args = {}) => readPage(events, parseRequest({ session_id: id, ...args }))
const records = value => value.turns.flatMap(turn => turn.records)
const size = value => Math.max(Buffer.byteLength(renderPage(value)), Buffer.byteLength(JSON.stringify(value)))
const resume = (events, cursor) => readPage(events, parseRequest({ cursor }))

function turnFixture() {
  return [
    start(0, 1), user(1, 'older question'), end(2, 1),
    start(3, 2), user(4, 'Find Bilibili videos'),
    call(5, 2, 1, 'same', 'bili_browse', '{"limit":3}'),
    call(6, 2, 1, 'other', 'tool_other', '{}'),
    result(7, 2, 1, 'other', 'unrelated result'),
    result(8, 2, 1, 'same', 'Schema rejected limit', true),
    assistant(9, block('Retry without limit')),
    call(10, 2, 2, 'same', 'bili_browse', '{}'),
    result(11, 2, 2, 'same', 'success'),
    assistant(12, block('Found videos')), end(13, 2),
    start(14, 3), user(15, 'later question'), end(16, 3),
    start(17, 4), user(18, 'latest question'),
    call(19, 4, 1, 'pending', 'in_progress', '{}'),
  ]
}

test('starts with conversation across all turns, then continues the original snapshot', () => {
  const events = turnFixture()
  const latest = page(events)
  assert.equal(latest.view, 'overview')
  assert.deepEqual(latest.turns.map(turn => turn.turn), [1, 2, 3, 4])
  assert.deepEqual(latest.turns.map(turn => turn.state), ['completed', 'completed', 'completed', 'open'])
  const tool = records(latest).find(record => record.seq === 5)
  assert.deepEqual(tool, {
    seq: 5, time: 1005, type: 'tool', name: 'bili_browse', status: 'error',
    call: { seq: 5, time: 1005, arguments: '{"limit":3}' },
    result: { seq: 8, time: 1008, text: 'Schema rejected limit' },
  })
  assert.ok(latest.cursor)
  const more = resume(events, latest.cursor)
  assert.deepEqual(records(more).map(record => record.seq), [19])
  assert.equal(records(more)[0].status, 'pending')
  assert.equal(more.cursor, null)
  events.push(result(20, 4, 1, 'pending', 'finished'), end(21, 4), start(22, 5), user(23, 'new turn'))
  assert.deepEqual(resume(events, latest.cursor), more)
  assert.equal(page(events, { seq: 19 }).turns[0].records[0].status, 'ok')
})

test('retains both handoffs, user corrections and the final answer ahead of tool noise', () => {
  const handoff = '交接：' + '工作细节'.repeat(550)
  const events = [start(0, 1), user(1, '兼容性任务'), assistant(2, block(handoff))]
  for (let i = 0; i < 200; i++) {
    events.push(call(events.length, 1, i, 'id', 'pwsh', '{}'), result(events.length + 1, 1, i, 'id', 'warning'.repeat(5000)))
    if (i === 98) events.push(user(events.length, '第二份交接：界面改动'))
    if (i === 130) events.push(user(events.length, '两个任务一起做'))
  }
  events.push(end(events.length, 1))
  for (let turn = 2; turn < 80; turn++) {
    events.push(start(events.length, turn), user(events.length + 1, '继续'),
      assistant(events.length + 2, block('结果 ' + turn)), end(events.length + 3, turn))
  }
  const first = page(events)
  const text = renderPage(first)
  for (const expected of ['兼容性任务', handoff, '第二份交接：界面改动', '两个任务一起做', '结果 79']) {
    assert.ok(text.includes(expected), expected.slice(0, 10))
  }
  assert.ok(size(first) <= PAGE_BYTES)
  assert.ok(first.cursor)
})

test('searches original content on both sides of a paired call and includes nearby conversation', () => {
  const events = turnFixture()
  const found = page(events, { query: ' BILI_BROWSE ' })
  assert.equal(found.view, 'search')
  assert.deepEqual(records(found).map(record => record.seq), [5, 10, 4, 9, 12])
  assert.deepEqual(records(found).filter(record => record.matched).map(record => record.seq), [5, 10])
  assert.deepEqual(records(found).filter(record => record.type === 'tool').map(record => record.result.seq), [8, 11])
  assert.deepEqual(records(page(events, { query: 'bili_browse rejected limit' })).filter(r => r.matched).map(r => r.seq), [5, 10, 9])
  assert.deepEqual(records(page(events, { query: '{"limit":3}' })).filter(r => r.matched).map(r => r.seq), [5])
  assert.deepEqual(records(page(events, { query: 'older' })).map(record => record.seq), [1])
  assert.deepEqual(page(events, { query: 'absent' }), { session_id: id, view: 'search', turns: [], cursor: null })
})

test('searches tool pairs without re-indexing reader output and keeps explicit access', () => {
  const events = [start(0, 1), call(1, 1, 1, 'a', 'read_session', '{}'),
    result(2, 1, 1, 'a', 'focus_equate pwsh npm test intake'),
    call(3, 1, 2, 'b', 'pwsh', '{"command":"git diff"}'), result(4, 1, 2, 'b', 'npm test intake'),
    user(5, 'focus_equate'), call(6, 1, 3, 'c', 'pwsh', '{"command":"npm test"}'),
    result(7, 1, 3, 'c', 'intake passed'), call(8, 1, 4, 'd', 'focus_equate', '{}'),
    call(9, 1, 5, 'e', 'focus_equate', '{}'), call(10, 1, 6, 'f', 'find_sessions', '{"query":"focus_equate"}'),
    result(11, 1, 6, 'f', 'pwsh npm test intake')]
  const hits = query => records(page(events, { query })).filter(r => r.matched).map(r => r.seq)
  assert.deepEqual(hits('focus_equate'), [8, 9, 5])
  assert.deepEqual(hits('pwsh npm test intake'), [6, 3])
  assert.deepEqual(hits('find_sessions'), [10])
  assert.deepEqual(hits('read_session'), [1])
  assert.equal(records(page(events, { seq: 11 }))[0].result.text, 'pwsh npm test intake')
  assert.doesNotMatch(renderPage(page(events)), /read_session|find_sessions/)
})

test('inspects a paired tool by either seq and looks up conversation by seq', () => {
  const events = turnFixture()
  const detail = page(events, { seq: 5 })
  assert.equal(detail.view, 'inspect')
  assert.deepEqual(page(events, { seq: 8 }), detail)
  assert.equal(records(detail)[0].call.arguments, '{"limit":3}')
  assert.equal(records(page(events, { seq: 12 }))[0].text, 'Found videos')
  assert.throws(() => page(events, { seq: 13 }), /No readable/)
  assert.throws(() => page(events, { seq: 900 }), /No readable/)
})

test('preserves unpaired evidence, including attachments as counts, while excluding private data', () => {
  const events = [start(0, 1), user(1, [
    block('hi'), { type: 'image', attachment: { path: 'private-image.png' } },
    { type: 'file', attachment: { path: 'private-file.dat' } },
  ]), user(2, 'injected text', 'context'), { ...user(3, 'compaction summary'), surfaceOp: { op: 'replace' } },
  event(4, 'system/message', { message: { content: [block('hidden system')] } }, 'append'),
  assistant(5, block('yes'), { type: 'reasoning', text: 'reasoning secret' }, block('!')),
  assistant(6, block('  \n\t')),
  call(7, 1, 1, 'missing', 'read_file', '{}'),
  { ...result(8, 1, 1, 'missing', 'replacement result'), surfaceOp: { op: 'replace' } },
  result(9, 1, 2, 'missing', 'orphan result'), end(10, 1, 'interrupted')]
  events[9].data.message.content.push({ type: 'image', attachment: { path: 'tool image secret' } })
  const latest = page(events)
  assert.deepEqual(records(latest).map(record => record.seq), [1, 5, 7, 9])
  assert.equal(records(latest)[0].attachments_omitted, 2)
  assert.equal(records(latest)[1].text, 'yes!')
  assert.equal(records(latest)[2].status, 'no_result')
  assert.equal(records(latest)[3].result.attachments_omitted, 1)
  assert.equal(records(latest)[3].call, undefined)
  const hidden = /private-image|private-file|injected text|compaction summary|hidden system|reasoning secret|provider secret|raw stream|replacement result|tool private|not model content|tool image secret|turn secret/
  assert.doesNotMatch(JSON.stringify(latest), hidden)
  assert.deepEqual(records(page(events, { query: 'secret' })), [])
  for (const seq of [2, 3, 4, 6, 8]) assert.throws(() => page(events, { seq }), /No readable/)
  assert.deepEqual(page([]), { session_id: id, view: 'overview', turns: [], cursor: null })
})

test('pairs a tool by both step and turn when a provider reuses its call id', () => {
  const events = [start(0, 1), call(1, 1, 1, 'same', 'first', '{}'), end(2, 1),
    start(3, 2), call(4, 2, 1, 'same', 'second', '{}'), result(5, 2, 1, 'same', 'second result'), end(6, 2)]
  assert.equal(records(page(events, { seq: 1 }))[0].status, 'no_result')
  assert.equal(records(page(events, { seq: 5 }))[0].name, 'second')
})

test('paginates a long turn without splitting pairs, repeating records, or exceeding rendered byte budget', () => {
  const events = [start(0, 1), user(1, 'question')]
  const escaped = '\u0000'.repeat(10000)
  for (let i = 0; i < 80; i++) {
    events.push(call(events.length, 1, 1, `call-${i}`, 'tool', escaped), result(events.length + 1, 1, 1, `call-${i}`, escaped))
  }
  events.push(end(events.length, 1))
  const seen = []
  let cursor
  do {
    const current = page(events, { cursor })
    assert.ok(size(current) <= PAGE_BYTES)
    assert.equal(current.turns.length, 1)
    for (const record of records(current)) {
      if (record.type === 'tool') {
        assert.equal(record.result.seq, record.call.seq + 1)
        assert.equal(record.result.text_range.length, escaped.length)
        assert.equal(record.call.arguments_range.length, escaped.length)
      }
      seen.push(record.seq)
    }
    cursor = current.cursor
    assert.ok(seen.length <= 81)
  } while (cursor !== null)
  assert.equal(seen.length, 81)
  assert.equal(new Set(seen).size, 81)
})

test('searches beyond previews and continues the original search after appends', () => {
  const events = []
  for (let turn = 1; turn <= 12; turn++) {
    events.push(start(events.length, turn), user(events.length + 1, '🙂'.repeat(3200) + ' needle'), end(events.length + 2, turn))
  }
  const first = page(events, { query: 'needle' })
  assert.ok(first.cursor)
  assert.ok(records(first).every(r => r.text.includes('needle') && r.text_range.start > 0 && !r.text.includes('\uFFFD')))
  const second = page(events, { cursor: first.cursor })
  assert.ok(second.turns[0].turn > first.turns.at(-1).turn)
  events.push(start(events.length, 13), user(events.length + 1, 'needle'))
  assert.deepEqual(page(events, { cursor: first.cursor }), second)
})

test('continues original arguments and result text without splitting Unicode characters', () => {
  const args = 'a汉🙂'.repeat(3100)
  const output = '\u0000'.repeat(10002) + '尾🙂'
  const events = [start(0, 1), call(1, 1, 1, 'id', 'tool', args), result(2, 1, 1, 'id', output), end(3, 1)]
  let cursor
  const chunks = { arguments: '', text: '' }
  do {
    const part = page(events, cursor === undefined ? { seq: 2 } : { cursor })
    assert.ok(size(part) <= PAGE_BYTES)
    const [record] = records(part)
    assert.equal(record.call.seq, 1)
    assert.equal(record.result.seq, 2)
    for (const [field, holder] of [['arguments', record.call], ['text', record.result]]) {
      if (holder[field] === undefined) continue
      const range = holder[`${field}_range`]
      assert.equal(range?.start ?? 0, chunks[field].length)
      assert.equal(range?.end ?? holder[field].length, chunks[field].length + holder[field].length)
      assert.ok(Buffer.from(holder[field]).toString('utf8') === holder[field])
      chunks[field] += holder[field]
    }
    cursor = part.cursor
    assert.ok(chunks.arguments.length <= args.length)
  } while (cursor !== null)
  assert.deepEqual(chunks, { arguments: args, text: output })
})

test('inspects long text in one page when possible and continues from exact offsets otherwise', () => {
  const message = '交接\n'.repeat(1800)
  const events = [user(0, message), assistant(1, block(message.repeat(8)))]
  const detail = page(events, { seq: 0 })
  assert.equal(detail.cursor, null)
  assert.ok(renderPage(detail).includes(message))
  const overview = renderPage(page(events))
  assert.match(overview, /excerpt.*\n/)
  assert.match(overview, /session_id and seq/)
  let full = '', current = page(events, { seq: 1 })
  do {
    assert.ok(size(current) <= PAGE_BYTES)
    const [row] = records(current)
    assert.equal(row.text_range.start, full.length)
    full += row.text
    current = current.cursor ? resume(events, current.cursor) : null
  } while (current)
  assert.equal(full, message.repeat(8))
})

test('rejects incompatible selectors and invalid or stale cursors', () => {
  const events = turnFixture()
  const { cursor } = page(events)
  assert.throws(() => parseRequest({ session_id: '../other' }), /Invalid session_id/)
  assert.throws(() => page(events, { seq: -1 }), /Invalid seq/)
  assert.throws(() => page(events, { query: 'x'.repeat(257) }), /Invalid query/)
  assert.throws(() => page(events, { query: 'bili', seq: 0 }), /Use query or seq/)
  assert.deepEqual(parseRequest({ session_id: id, cursor: '', query: '', seq: 0 }), { id, view: 'inspect', target: 0 })
  assert.deepEqual(page(events, { cursor: '', query: '', seq: 5 }), page(events, { seq: 5 }))
  for (const invalid of [null, '*', ` ${cursor}`, 'a'.repeat(3000)]) {
    assert.throws(() => page(events, { cursor: invalid }), /Invalid cursor/)
  }
  assert.throws(() => parseRequest({ session_id: 'other', cursor }), /Invalid cursor/)
  assert.throws(() => page(events, { cursor, seq: 1 }), /Invalid cursor/)
  assert.throws(() => page(events.slice(0, -1), { cursor }), /Invalid cursor/)
  assert.deepEqual(page(events, { query: ' \n ' }), page(events))
})

test('registers the approved tool copy, observes without a projection, and disposes on success or failure', async () => {
  const tools = new Map()
  let disposed = 0
  let observations = 0
  const cleanup = []
  let section
  const controller = new AbortController()
  const { signal } = controller
  assert.deepEqual(inject, ['tools', 'sessionQuery', 'systemPrompt'])
  apply({
    effect(start) { cleanup.push(start()) },
    systemPrompt: { section(value) { section = value; return () => { section = null } } },
    tools: { register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name) } },
    sessionQuery: {
      async observeSession(target, options) {
        assert.equal(target, id)
        assert.deepEqual(options, { signal, projectionMode: 'none' })
        observations++
        return { events: [user(0, 'hello')], [Symbol.dispose]() { disposed++ } }
      },
    },
  })
  const tool = tools.get('read_session')
  const finder = tools.get('find_sessions')
  assert.equal(section.text, 'read_session and find_sessions retrieve conversation history and tool activity. Use them when the current request depends on earlier details missing from your context.')
  assert.equal(tool.description, 'Read an overview, search for relevant passages, or inspect a single record.')
  assert.deepEqual(Object.entries(tool.parameters.properties).map(([name, schema]) => [name, schema.description]), [
    ['session_id', 'Session ID. Defaults to the current session.'], ['query', 'Search terms. Mutually exclusive with seq.'],
    ['seq', 'Event number to inspect.'], ['cursor', 'Pass alone to continue a previous read.'],
  ])
  assert.equal(finder.description, 'Find sessions by content or list recent sessions.')
  assert.deepEqual(Object.entries(finder.parameters.properties).map(([name, schema]) => [name, schema.description]), [
    ['query', 'Search terms. Omit to list recent sessions.'], ['cursor', 'Pass alone to continue a previous search.'],
  ])
  assert.deepEqual(tool.parameters.required, [])
  assert.equal(tool.parameters.additionalProperties, false)
  await assert.rejects(tool.execute({ session_id: id, cursor: 'bad' }, { signal }), /Invalid cursor/)
  await assert.rejects(tool.execute({}, { signal }), /No current session. Provide session_id./)
  assert.equal(observations, 0)
  const value = await tool.execute({ session_id: id }, { signal })
  assert.equal(records(value)[0].text, 'hello')
  assert.equal(disposed, 1)
  assert.ok(tool.output.render({}, value)[0].text.startsWith(ARCHIVE_PREFIX))
  assert.match(tool.output.render({}, value)[0].text, /#0 user: hello/)
  await assert.rejects(tool.execute({ session_id: id, seq: 500 }, { signal }), /No readable/)
  assert.equal(disposed, 2)
  controller.abort()
  await assert.rejects(tool.execute({ session_id: id }, { signal }), { name: 'AbortError' })
  assert.equal(disposed, 3)
  for (const dispose of cleanup) dispose()
  assert.equal(section, null)
  assert.equal(tools.size, 0)
})

test('defaults to the calling agent, cuts before the current call and follows the original session cursor', async () => {
  const events = [...turnFixture(), call(20, 4, 2, 'root', 'run_code', 'self probe')]
  const exec = { signal: new AbortController().signal, agent: { id }, rootCallId: 'root', callId: 'nested' }
  let read
  apply({
    effect(start) { start() }, systemPrompt: { section() {} },
    tools: { register(tool) { if (tool.name === 'read_session') read = args => tool.execute(args, exec) } },
    sessionQuery: { async observeSession(target) {
      return { events: target === id ? events : [...turnFixture(), user(20, 'other')], [Symbol.dispose]() {} }
    } },
  })
  const first = await read({})
  assert.equal(first.session_id, id)
  assert.deepEqual(records(await read({ query: 'probe' })), [])
  assert.equal(records(await read({ seq: 1 }))[0].text, 'older question')
  await assert.rejects(read({ seq: 20 }), /No readable/)
  const other = await read({ session_id: 'other' })
  assert.equal((await read({ cursor: other.cursor })).session_id, 'other')
  events.push(result(21, 4, 2, 'root', 'done'), user(22, 'later'))
  assert.deepEqual(records(await read({ cursor: first.cursor })).map(r => r.seq), [19])
  assert.equal((await read({ session_id: 'current' })).session_id, 'current')
})
