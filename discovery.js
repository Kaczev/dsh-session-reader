import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { ARCHIVE_PREFIX, matchSession, normalizeQuery, PAGE_BYTES } from './transcript.js'

const PAGE_SIZE = 8
const SCAN_MS = 4000
const CURSOR_LIMIT = 32

// A full-text hit is a hint, not a readable excerpt. The optional index misses
// some substrings (notably Chinese), and its cursor expires on any new event.
async function candidates(service, query, current, signal) {
  const sessions = await service.listSessions(signal)
  const rank = new Map()
  if (query) {
    try {
      const page = await service.searchSessions({ query }, { signal })
      for (const { header } of page.items) rank.set(header.id, rank.size)
    } catch (error) {
      signal.throwIfAborted()
      if (!['SESSION_QUERY_SEARCH_DISABLED', 'SESSION_QUERY_INDEX_FAILED', 'SESSION_QUERY_INVALID_QUERY'].includes(error.code)) throw error
    }
  }
  const priority = h => rank.get(h.id) ?? rank.size
  const derived = h => Number(!!(h.parentSession || h.origin))
  return sessions.filter(s => s.header.id !== current && s.formatStatus !== 'migration-required')
    .map(s => s.header)
    .sort((a, b) => derived(a) - derived(b) || priority(a) - priority(b))
}

async function lookup(service, id, query, signal) {
  const snapshot = await service.observeSession(id, { signal, projectionMode: 'none' })
  try {
    signal.throwIfAborted()
    return matchSession(snapshot, query)
  } finally {
    snapshot[Symbol.dispose]()
  }
}

function label(text, limit) {
  if (!text) return ''
  return (text.length > limit ? text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '') + '…' : text).replace(/\s+/gu, ' ').trim()
}

export function createFinder(service) {
  // Keep only the candidate order and query, never transcripts or leases.
  const pages = new Map()
  return async function find(args, { agent, signal }) {
    const current = agent?.id
    signal.throwIfAborted()
    let query = normalizeQuery(args.query)
    let headers, position = 0
    if (args.cursor !== undefined && args.cursor !== '') {
      const page = pages.get(args.cursor)
      if (!page || page.current !== current || query) throw new Error('Invalid or expired cursor. Restart the search or pass a returned cursor alone.')
      headers = page.headers
      query = page.query
      position = page.position
    } else {
      headers = await candidates(service, query, current, signal)
    }

    const sessions = []
    let skipped = 0, bytes = 0
    const deadline = performance.now() + SCAN_MS
    while (position < headers.length && sessions.length < PAGE_SIZE) {
      signal.throwIfAborted()
      const { id, createdAt, cwd } = headers[position++]
      const item = { session_id: id, created_at: createdAt, cwd: label(cwd, 512) }
      if (query) {
        try {
          item.matches = await lookup(service, id, query, signal)
        } catch (error) {
          signal.throwIfAborted()
          if (!['SESSION_QUERY_SESSION_NOT_FOUND', 'SESSION_QUERY_CORRUPT_SESSION', 'SESSION_QUERY_PERSISTENCE_FAILED'].includes(error.code)) throw error
          skipped++
        }
      }
      if (!query || item.matches) {
        // Reserve space for the escaped title, labels and cursor.
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1200
        if (bytes > PAGE_BYTES) {
          position--
          break
        }
        sessions.push(item)
      }
      if (performance.now() >= deadline) break
    }
    if (sessions.length) {
      const titles = await service.readTitleSnapshots(sessions.map(s => s.session_id), signal)
      const byId = new Map(titles.filter(t => t.status === 'fulfilled').map(t => [t.sessionId, t.value.title?.title]))
      for (const item of sessions) item.title = label(byId.get(item.session_id), 160)
    }
    signal.throwIfAborted()
    let cursor = null
    if (position < headers.length) {
      cursor = randomBytes(9).toString('base64url')
      if (pages.size >= CURSOR_LIMIT) pages.delete(pages.keys().next().value)
      pages.set(cursor, { current, headers, query, position })
    }
    return { sessions, skipped, cursor }
  }
}

export function renderSessions({ sessions, skipped, cursor }) {
  const lines = [ARCHIVE_PREFIX.trimEnd()]
  for (const { session_id, title, created_at, cwd, matches } of sessions) {
    lines.push([session_id, new Date(created_at).toISOString(), title, cwd].filter(Boolean).join(' · '))
    for (const match of matches ?? []) lines.push(`#${match.seq} ${match.source}: ${match.text}`)
  }
  if (!sessions.length) lines.push(cursor ? 'No matches on this page.' : 'No matching sessions.')
  if (skipped) lines.push(`Unavailable sessions skipped: ${skipped}.`)
  if (cursor) lines.push(`Continue · cursor: ${cursor}`)
  return lines.join('\n')
}
