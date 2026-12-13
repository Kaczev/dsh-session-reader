import { parseRequest, readPage, renderPage } from './transcript.js'

export const name = 'dsh-session-reader'
export const inject = ['tools', 'sessionQuery', 'systemPrompt']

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
  records: { type: 'array', items: record },
}, ['turn', 'start_seq', 'state', 'records'])

export function apply(ctx) {
  ctx.effect(() => ctx.systemPrompt.section({
    name,
    order: 500,
    text: "read_session retrieves conversation and tool activity from another session. Use it when the current request depends on that session's context.",
  }))
  ctx.effect(() => ctx.tools.register({
    name: 'read_session',
    description: 'Pass a session ID for a conversation overview, add a query for relevant passages, or specify an event number for detail. Pass a returned cursor alone to continue.',
    parameters: object({
      session_id: { type: 'string', description: 'The session to read.' },
      query: { type: 'string', maxLength: 256, description: 'Terms identifying the information to find.' },
      seq: { type: 'integer', minimum: 0, description: 'The event number to inspect.' },
      cursor: { type: 'string', description: 'The continuation position from a previous result.' },
    }, []),
    output: {
      schema: object({
        session_id: string,
        view: { type: 'string', enum: ['overview', 'search', 'inspect'] },
        turns: { type: 'array', items: turn },
        cursor: { oneOf: [string, nil] },
      }, ['session_id', 'view', 'turns', 'cursor']),
      render(_args, value) {
        return [{ type: 'text', text: renderPage(value) }]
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
