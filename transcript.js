import { Buffer } from 'node:buffer'

export const PAGE_BYTES = 50 * 1024
export const PAGE_MESSAGES = 200
const SESSION_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}$/u

export function parseRequest(args) {
  const { session_id: id, before } = args
  if (typeof id !== 'string' || !SESSION_ID.test(id)) throw new Error('Invalid session_id.')
  if (before === undefined || (typeof before === 'string' && before.trim() === '')) return { id }
  let cursor
  try {
    if (typeof before !== 'string' || before.length > 512 || !/^[A-Za-z0-9_-]+$/u.test(before)) throw new Error()
    const decoded = Buffer.from(before, 'base64url')
    if (decoded.toString('base64url') !== before) throw new Error()
    cursor = JSON.parse(decoded.toString('utf8'))
  } catch {
    throw new Error('Invalid before cursor. Use before from a result for this session.')
  }
  if (!Array.isArray(cursor) || cursor.length !== 4 || cursor[0] !== 1 || cursor[1] !== id ||
      !Number.isSafeInteger(cursor[2]) || cursor[2] < 0 || !Number.isSafeInteger(cursor[3]) || cursor[3] < 0) {
    throw new Error('Invalid before cursor. Use before from a result for this session.')
  }
  return { id, seq: cursor[2], offset: cursor[3] }
}

function messageText(event) {
  const message = event.type === 'assistant/message' ? event.data.message : event.data
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

function isVisibleMessage(event) {
  // Exclude compaction replacements and injected context masquerading as user-role messages.
  return event.surfaceOp === 'append' && (event.type === 'assistant/message' ||
    (event.type === 'user/message' && event.data.source.kind === 'user'))
}

function isCharacterBoundary(text, offset) {
  return !(text.charCodeAt(offset - 1) >= 0xD800 && text.charCodeAt(offset - 1) <= 0xDBFF &&
    text.charCodeAt(offset) >= 0xDC00 && text.charCodeAt(offset) <= 0xDFFF)
}

function suffixStart(text, end, bytes) {
  let start = end
  while (start > 0) {
    const previous = isCharacterBoundary(text, start - 1) ? start - 1 : start - 2
    const cost = Buffer.byteLength(text.slice(previous, start), 'utf8')
    if (cost > bytes) break
    bytes -= cost
    start = previous
  }
  return start
}

export function readPage(events, request) {
  const { id, seq, offset } = request
  const messages = []
  let remaining = PAGE_BYTES
  let earlier
  const boundary = seq === undefined ? undefined : events[seq]
  if (seq !== undefined && (boundary?.seq !== seq || !isVisibleMessage(boundary))) {
    throw new Error('The before cursor no longer points to a message in this session.')
  }
  // Log positions equal sequence numbers; appending to a live session cannot shift this bound.
  for (let index = seq ?? events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (!isVisibleMessage(event)) continue
    const text = messageText(event)
    const end = event.seq === seq ? offset : text.length
    if (end > text.length || !isCharacterBoundary(text, end)) {
      throw new Error('The before cursor no longer points to a valid text position.')
    }
    if (end === 0) continue
    // Prefer whole messages unless a message cannot fit on a page by itself.
    const size = Buffer.byteLength(text.slice(0, end), 'utf8')
    if (messages.length === PAGE_MESSAGES || (messages.length > 0 && size > remaining)) {
      earlier = [event.seq, end]
      break
    }
    const start = size <= remaining ? 0 : suffixStart(text, end, remaining)
    const part = text.slice(start, end)
    messages.push({
      seq: event.seq,
      role: event.type === 'assistant/message' ? 'assistant' : 'user',
      text: part,
      ...(start > 0 ? { earlier_text: true } : {}),
      ...(end < text.length ? { later_text: true } : {}),
    })
    if (start > 0) {
      earlier = [event.seq, start]
      break
    }
    remaining -= size
  }
  return {
    session_id: id,
    messages: messages.reverse(),
    before: earlier ? Buffer.from(JSON.stringify([1, id, ...earlier])).toString('base64url') : null,
  }
}
