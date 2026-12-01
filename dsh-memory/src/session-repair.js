/**
 * Durable repair for poisoned memory-context messages in old sessions.
 *
 * Detection reads the current model-visible surface through DSH's public
 * `sessionQuery.readSurface()` boundary. Repair appends standard
 * `user/message` surface replacements: the old event stays in the append-only
 * log, while replay/fork/resume derive the sanitized replacement.
 *
 * @module dsh-memory/session-repair
 */
import { hasLoneSurrogate, toWellFormed } from './text.js'

/** Only this producer's context messages are eligible for automatic repair. */
export const REPAIR_SOURCE_KIND = 'plugin:dsh-memory'

/** Bound the one-time surface scan and each atomic repair batch. */
export const REPAIR_MAX_SURFACE_EVENTS = 2_000
export const REPAIR_MAX_BATCH = 64
export const REPAIR_MAX_BATCHES = 32

/**
 * @param {unknown} value
 * @param {number} fallback
 */
function positiveInt(value, fallback) {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? Math.max(1, Math.floor(numeric)) : fallback
}

/**
 * Whether a user message has an unpaired surrogate in an explicit text block.
 * Unknown blocks and non-text fields are deliberately ignored.
 * @param {any} message
 * @returns {boolean}
 */
export function messageHasLoneSurrogate(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return false
  return message.content.some((block) => block !== null && typeof block === 'object'
    && block.type === 'text'
    && typeof block.text === 'string'
    && hasLoneSurrogate(block.text))
}

/**
 * Clone a message only when a text block needs repair. Identity, role, source,
 * unknown blocks, attachments, and every non-text field are preserved.
 * @param {any} message
 * @returns {{ message: any, changed: boolean }}
 */
export function sanitizeMessageText(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) {
    return { message, changed: false }
  }
  let changed = false
  const content = message.content.map((block) => {
    if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
      return block
    }
    const text = toWellFormed(block.text)
    if (text === block.text) return block
    changed = true
    return { ...block, text }
  })
  return changed ? { message: { ...message, content }, changed: true } : { message, changed: false }
}

/**
 * Select poisoned plugin-context events from a current-surface snapshot.
 * @param {readonly any[]} events
 * @returns {Array<{ seq: number, message: any }>}
 */
export function findPoisonedContextEvents(events) {
  if (!Array.isArray(events)) return []
  const found = []
  for (const event of events) {
    if (event?.type !== 'user/message' || !Number.isSafeInteger(event.seq) || event.seq < 0) continue
    const message = event.data
    if (message?.source?.kind !== REPAIR_SOURCE_KIND || message?.source?.form !== 'recall') continue
    if (!messageHasLoneSurrogate(message)) continue
    found.push({ seq: event.seq, message })
  }
  return found
}

/**
 * Append one atomic batch of surface replacements for poisoned context messages.
 * Does not mutate the snapshot or original messages; the only session write is
 * the append-only replacement batch.
 * @param {any} session
 * @param {readonly any[]} surfaceEvents
 * @param {{ maxSurfaceEvents?: number, maxBatch?: number }} [options]
 * @returns {{ ok: boolean, reason?: string, repaired: number, remaining: number, error?: unknown }}
 */
export function repairPoisonedContext(session, surfaceEvents, options = {}) {
  const maxSurfaceEvents = positiveInt(options.maxSurfaceEvents, REPAIR_MAX_SURFACE_EVENTS)
  const maxBatch = positiveInt(options.maxBatch, REPAIR_MAX_BATCH)
  if (!Array.isArray(surfaceEvents)) {
    return { ok: false, reason: 'invalid-surface', repaired: 0, remaining: 0 }
  }
  if (surfaceEvents.length > maxSurfaceEvents) {
    return { ok: false, reason: 'surface-too-large', repaired: 0, remaining: 0 }
  }
  const candidates = findPoisonedContextEvents(surfaceEvents)
  if (candidates.length === 0) return { ok: true, repaired: 0, remaining: 0 }
  if (typeof session?.append !== 'function') {
    return { ok: false, reason: 'append-unavailable', repaired: 0, remaining: candidates.length }
  }

  const nodes = session?.surface?.nodes
  const current = candidates.filter((candidate) => !Array.isArray(nodes) || nodes.includes(candidate.seq))
  const inputs = []
  for (const candidate of current) {
    if (inputs.length >= maxBatch) break
    const sanitized = sanitizeMessageText(candidate.message)
    if (!sanitized.changed) continue
    inputs.push([
      'user/message',
      sanitized.message,
      {
        surfaceOp: { op: 'replace', startSeq: candidate.seq, endSeq: candidate.seq },
        sourceEventSeqs: [candidate.seq],
      },
    ])
  }
  if (inputs.length === 0) {
    return current.length === 0
      ? { ok: true, repaired: 0, remaining: 0 }
      : { ok: false, reason: 'no-progress', repaired: 0, remaining: current.length }
  }

  let repaired = 0
  try {
    session.append(inputs)
    repaired = inputs.length
  } catch (error) {
    return { ok: false, reason: 'append-failed', repaired: 0, remaining: current.length, error }
  }
  const repairedSeqs = new Set(inputs.map((input) => input[2].surfaceOp.startSeq))
  const remaining = current.filter((candidate) => !repairedSeqs.has(candidate.seq)).length
  return { ok: true, repaired, remaining }
}

/**
 * Read the current surface and append replacement batches until no poisoned
 * context remains, the surface is clean, or a hard bound is reached.
 * @param {any} session
 * @param {(sessionId: string) => Promise<any>} readSurface
 * @param {{ signal?: AbortSignal, maxSurfaceEvents?: number, maxBatch?: number, maxBatches?: number }} [options]
 * @returns {Promise<{ ok: boolean, reason?: string, repaired: number, remaining: number, error?: unknown }>}
 */
export async function repairSessionSurface(session, readSurface, options = {}) {
  const maxSurfaceEvents = positiveInt(options.maxSurfaceEvents, REPAIR_MAX_SURFACE_EVENTS)
  const maxBatch = positiveInt(options.maxBatch, REPAIR_MAX_BATCH)
  const maxBatches = positiveInt(options.maxBatches, REPAIR_MAX_BATCHES)
  if (typeof readSurface !== 'function') {
    return { ok: false, reason: 'read-unavailable', repaired: 0, remaining: 0 }
  }
  let repaired = 0
  let remaining = 0
  for (let batch = 0; batch < maxBatches; batch += 1) {
    if (options.signal?.aborted === true) return { ok: false, reason: 'aborted', repaired, remaining }
    const snapshot = await readSurface(session.id)
    if (options.signal?.aborted === true) return { ok: false, reason: 'aborted', repaired, remaining }
    if (snapshot?.session?.id !== undefined && snapshot.session.id !== session.id) {
      return { ok: false, reason: 'session-mismatch', repaired, remaining }
    }
    const result = repairPoisonedContext(session, snapshot?.events, { maxSurfaceEvents, maxBatch })
    repaired += result.repaired
    remaining = result.remaining
    if (!result.ok) return { ...result, repaired }
    if (remaining === 0) return { ok: true, repaired, remaining: 0 }
    if (result.repaired === 0) return { ok: false, reason: 'no-progress', repaired, remaining }
  }
  return { ok: false, reason: 'batch-limit', repaired, remaining }
}
