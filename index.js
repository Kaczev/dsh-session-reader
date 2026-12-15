import { parseRequest, readPage, renderPage } from './transcript.js'
import { createFinder, renderSessions } from './discovery.js'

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
    text: 'read_session and find_sessions retrieve conversation history and tool activity. Use them when the current request depends on earlier details missing from your context.',
  }))
  ctx.effect(() => ctx.tools.register({
    name: 'read_session',
    description: 'Read an overview, search for relevant passages, or inspect a single record.',
    parameters: object({
      session_id: { type: 'string', description: 'Session ID. Defaults to the current session.' },
      query: { type: 'string', maxLength: 256, description: 'Search terms. Mutually exclusive with seq.' },
      seq: { type: 'integer', minimum: 0, description: 'Event number to inspect.' },
      cursor: { type: 'string', description: 'Pass alone to continue a previous read.' },
    }, []),
    output: {
      schema: object({
        session_id: string,
        view: { type: 'string', enum: ['overview', 'search', 'inspect'] },
        turns: { type: 'array', items: turn },
        cursor: { oneOf: [string, nil] },
      }, ['session_id', 'view', 'turns', 'cursor']),
      render(args, value) {
        return [{ type: 'text', text: renderPage(value, args.session_id === undefined && !args.cursor) }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, { signal, agent, rootCallId, callId }) {
      const request = parseRequest(args, agent?.id)
      const snapshot = await ctx.sessionQuery.observeSession(request.id, { signal, projectionMode: 'none' })
      try {
        signal.throwIfAborted()
        return readPage(snapshot.events, request, request.id === agent?.id ? rootCallId ?? callId : undefined)
      } finally {
        snapshot[Symbol.dispose]()
      }
    },
  }))
  ctx.effect(() => ctx.tools.register({
    name: 'find_sessions',
    description: 'Find sessions by content or list recent sessions.',
    parameters: object({
      query: { type: 'string', maxLength: 256, description: 'Search terms. Omit to list recent sessions.' },
      cursor: { type: 'string', description: 'Pass alone to continue a previous search.' },
    }, []),
    output: {
      schema: object({
        sessions: { type: 'array', items: object({
          session_id: string, created_at: integer, cwd: string, title: string,
          matches: { type: 'array', items: object({ seq: integer, source: string, text: string }, ['seq', 'source', 'text']) },
        }, ['session_id', 'created_at', 'cwd']) },
        skipped: integer,
        cursor: { oneOf: [string, nil] },
      }, ['sessions', 'skipped', 'cursor']),
      render(_args, value) {
        return [{ type: 'text', text: renderSessions(value) }]
      },
    },
    isConcurrencySafe: () => true,
    execute: createFinder(ctx.sessionQuery),
  }))
}
