import { ARCHIVE_PREFIX, parseRequest, readPage } from './transcript.js'

export const name = 'dsh-session-reader'
export const inject = ['tools', 'sessionQuery']

const integer = { type: 'integer' }
const string = { type: 'string' }
const boolean = { type: 'boolean' }
const nil = { type: 'null' }
const eventFields = { seq: integer, time: integer }
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false })
const range = object({ start: integer, end: integer, length: integer }, ['start', 'end', 'length'])
const textFields = { text: string, text_range: range, attachments_omitted: integer }
const record = object({
  ...eventFields,
  type: { type: 'string', enum: ['user', 'assistant', 'tool'] },
  matched: boolean,
  ...textFields,
  name: string,
  name_range: range,
  status: { type: 'string', enum: ['ok', 'error', 'pending', 'no_result'] },
  call: object({ ...eventFields, arguments: string, arguments_range: range }, ['seq', 'time']),
  result: object({ ...eventFields, ...textFields }, ['seq', 'time']),
}, ['seq', 'time', 'type'])
const turn = object({
  turn: { oneOf: [integer, nil] },
  start_seq: integer,
  state: string,
  earlier_records: boolean,
  later_records: boolean,
  records: { type: 'array', items: record },
}, ['turn', 'start_seq', 'state', 'earlier_records', 'later_records', 'records'])

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register({
    name: 'read_session',
    description: 'Read a DSH session’s conversation and tool activity. Use `query` to find relevant records and their context.',
    parameters: object({
      session_id: { type: 'string', description: 'Session ID.' },
      query: { type: 'string', description: 'Search terms for messages and tool activity.' },
      seq: { type: 'integer', description: 'Event sequence number to inspect.' },
      cursor: { type: 'string', description: 'Continuation cursor returned by the tool.' },
    }, ['session_id']),
    output: {
      schema: object({
        session_id: string,
        view: { type: 'string', enum: ['recent', 'search', 'inspect'] },
        turns: { type: 'array', items: turn },
        cursor: { oneOf: [string, nil] },
      }, ['session_id', 'view', 'turns', 'cursor']),
      render(_args, value) {
        return [{ type: 'text', text: ARCHIVE_PREFIX + JSON.stringify(value) }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, { signal }) {
      const request = parseRequest(args)
      const snapshot = await ctx.sessionQuery.observeSession(request.id, { signal, projectionMode: 'none' })
      try {
        signal.throwIfAborted()
        return readPage(snapshot.events, request)
      } finally {
        snapshot[Symbol.dispose]()
      }
    },
  }))
}
