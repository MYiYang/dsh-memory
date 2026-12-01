import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { resolveConfig } from '../src/settings.js'
import {
  REPAIR_MAX_SURFACE_EVENTS,
  findPoisonedContextEvents,
  messageHasLoneSurrogate,
  repairPoisonedContext,
  repairSessionSurface,
  sanitizeMessageText,
} from '../src/session-repair.js'

function contextMessage(id, text) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:dsh-memory', form: 'recall' },
  }
}

function surfaceEvent(seq, message) {
  return { seq, type: 'user/message', surfaceOp: 'append', data: message }
}

test('repair defaults on and can be disabled explicitly', () => {
  assert.equal(resolveConfig({}).repairPoisonedContext, true)
  assert.equal(resolveConfig({ repairPoisonedContext: false }).repairPoisonedContext, false)
})

test('findPoisonedContextEvents only selects plugin-owned user text with lone surrogates', () => {
  const events = [
    surfaceEvent(0, contextMessage('bad', 'x\uD83E')),
    surfaceEvent(1, contextMessage('good', 'x🥉')),
    { seq: 2, type: 'user/message', surfaceOp: 'append', data: { ...contextMessage('human', 'x\uD83E'), source: { kind: 'user' } } },
    { seq: 3, type: 'assistant/message', surfaceOp: 'append', data: { message: contextMessage('assistant', 'x\uD83E') } },
    { seq: 4, type: 'tool/result', surfaceOp: 'append', data: { message: contextMessage('tool', 'x\uD83E') } },
    surfaceEvent(5, { id: 'unknown', role: 'user', content: [{ type: 'image', text: 'x\uD83E' }], source: { kind: 'plugin:dsh-memory' } }),
    { seq: 6, type: 'user/message', surfaceOp: 'append', data: { ...contextMessage('notice', 'x\uD83E'), source: { kind: 'plugin:dsh-memory', form: 'notice' } } },
  ]
  assert.deepEqual(findPoisonedContextEvents(events).map((entry) => entry.seq), [0])
  assert.equal(messageHasLoneSurrogate(contextMessage('bad', 'x\uD83E')), true)
  assert.equal(messageHasLoneSurrogate(contextMessage('good', 'x🥉')), false)
})

test('sanitizeMessageText preserves identity, source, unknown blocks, and the input', () => {
  const original = {
    ...contextMessage('m1', 'bad\ud83e'),
    content: [
      { type: 'text', text: 'bad\ud83e' },
      { type: 'text', text: 'good🥉' },
      { type: 'image', text: 'leave\ud83e', attachment: { id: 'a1' } },
    ],
  }
  const snapshot = structuredClone(original)
  const result = sanitizeMessageText(original)
  assert.equal(result.changed, true)
  assert.equal(result.message.id, original.id)
  assert.equal(result.message.role, original.role)
  assert.equal(result.message.source, original.source)
  assert.equal(result.message.content[0].text, 'bad\ufffd')
  assert.equal(result.message.content[1].text, 'good🥉')
  assert.equal(result.message.content[2], original.content[2])
  assert.deepEqual(original, snapshot)
})

test('repairPoisonedContext appends an atomic surface-replacement batch', () => {
  const appended = []
  const session = {
    surface: { nodes: [0, 1] },
    append(inputs) {
      appended.push(inputs)
      return inputs
    },
  }
  const events = [
    surfaceEvent(0, contextMessage('m1', 'bad\ud83e')),
    surfaceEvent(1, contextMessage('m2', 'bad\ude00')),
  ]
  const result = repairPoisonedContext(session, events)
  assert.deepEqual(result, { ok: true, repaired: 2, remaining: 0 })
  assert.equal(appended.length, 1)
  assert.equal(appended[0].length, 2)
  for (const [index, input] of appended[0].entries()) {
    assert.equal(input[0], 'user/message')
    assert.equal(input[1].id, `m${index + 1}`)
    assert.equal(input[1].content[0].text.isWellFormed(), true)
    assert.deepEqual(input[2], {
      surfaceOp: { op: 'replace', startSeq: index, endSeq: index },
      sourceEventSeqs: [index],
    })
  }
  assert.equal(events[0].data.content[0].text, 'bad\ud83e')
})

test('repairPoisonedContext writes nothing for normal or out-of-scope sessions', () => {
  let calls = 0
  const session = { surface: { nodes: [0] }, append() { calls += 1 } }
  const normal = [surfaceEvent(0, contextMessage('m1', 'good🥉'))]
  assert.deepEqual(repairPoisonedContext(session, normal), { ok: true, repaired: 0, remaining: 0 })
  const human = [{ seq: 0, type: 'user/message', data: { ...contextMessage('u1', 'bad\ud83e'), source: { kind: 'user' } } }]
  assert.deepEqual(repairPoisonedContext(session, human), { ok: true, repaired: 0, remaining: 0 })
  assert.equal(calls, 0)
})

test('repairPoisonedContext bounds scans and batches, and fails open', () => {
  let calls = 0
  const session = { surface: { nodes: [0, 1] }, append() { calls += 1 } }
  const events = [surfaceEvent(0, contextMessage('m1', 'bad\ud83e')), surfaceEvent(1, contextMessage('m2', 'bad\ude00'))]
  const tooLarge = repairPoisonedContext(session, events, { maxSurfaceEvents: 1 })
  assert.equal(tooLarge.ok, false)
  assert.equal(tooLarge.reason, 'surface-too-large')
  assert.equal(calls, 0)

  const one = repairPoisonedContext(session, events, { maxBatch: 1 })
  assert.deepEqual(one, { ok: true, repaired: 1, remaining: 1 })
  assert.equal(calls, 1)

  const failing = repairPoisonedContext({ surface: { nodes: [0] }, append() { throw new Error('no write') } }, [events[0]])
  assert.equal(failing.ok, false)
  assert.equal(failing.reason, 'append-failed')
  assert.equal(failing.repaired, 0)
  assert.equal(REPAIR_MAX_SURFACE_EVENTS > 0, true)
})

test('repairPoisonedContext does not count stale candidates as remaining', () => {
  const appended = []
  const session = { surface: { nodes: [0] }, append(inputs) { appended.push(inputs) } }
  const events = [surfaceEvent(0, contextMessage('m1', 'bad\ud83e')), surfaceEvent(1, contextMessage('m2', 'bad\ude00'))]
  const result = repairPoisonedContext(session, events)
  assert.deepEqual(result, { ok: true, repaired: 1, remaining: 0 })
  assert.equal(appended.length, 1)
})

test('repairSessionSurface drains more than one batch before returning', async () => {
  let current = Array.from({ length: 100 }, (_, seq) => surfaceEvent(seq, contextMessage(`m${seq}`, 'bad\ud83e')))
  const appended = []
  const session = {
    id: 'session-many',
    surface: { nodes: current.map((event) => event.seq) },
    append(inputs) {
      appended.push(inputs)
      const repaired = new Set(inputs.map((input) => input[2].surfaceOp.startSeq))
      current = current.filter((event) => !repaired.has(event.seq))
      session.surface.nodes = current.map((event) => event.seq)
      return inputs
    },
  }
  const readSurface = async (id) => ({ session: { id }, events: current })
  const result = await repairSessionSurface(session, readSurface)
  assert.deepEqual(result, { ok: true, repaired: 100, remaining: 0 })
  assert.equal(appended.length, 2)
  assert.equal(current.length, 0)
  assert.ok(appended.flat().every((input) => input[1].content[0].text.isWellFormed()))
})

test('repairSessionSurface reports a hard batch limit instead of silently finishing', async () => {
  const events = Array.from({ length: 100 }, (_, seq) => surfaceEvent(seq, contextMessage(`m${seq}`, 'bad\ud83e')))
  const session = { id: 'session-limit', surface: { nodes: events.map((event) => event.seq) }, append() {} }
  const result = await repairSessionSurface(session, async () => ({ events }), { maxBatches: 1 })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'batch-limit')
  assert.equal(result.repaired, 64)
  assert.equal(result.remaining, 36)
})

function fakeCtx(sessionQuery) {
  const handlers = new Map()
  const tools = new Map()
  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    effect(factory) {
      const cleanup = factory()
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    get(name) {
      return name === 'sessionQuery' ? sessionQuery : undefined
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
  }
  return { ctx, handlers, tools }
}

test('pre-step skips surface reads when repair is disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-repair-off-'))
  let reads = 0
  const sessionQuery = { readSurface: async () => { reads += 1; return { events: [] } } }
  const session = {
    id: 'session-repair-off',
    header: { cwd: 'F:\\work\\demo' },
    events: [],
    seq: 0,
    surface: { nodes: [] },
    append() { throw new Error('must not append') },
  }
  const { ctx, handlers } = fakeCtx(sessionQuery)
  apply(ctx, {
    dbPath: ':memory:',
    settingsPath: join(dir, 'settings.json'),
    repairPoisonedContext: false,
    capture: false,
    injectGlobalFacts: false,
    layers: { l0: false, l1: false, l2: false, l3: false },
    core: { enabled: false },
    vector: { enabled: false },
    extraction: { enabled: false },
    scenes: { enabled: false },
    persona: { enabled: false },
    skills: { enabled: false },
    sync: { enabled: false },
  })
  const human = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }
  const decision = { kind: 'enter', messages: [human], startsRequestSeries: true }
  const result = await handlers.get('agent/pre-step')(
    { agent: { session }, messages: [human], turn: 1, step: 1, signal: new AbortController().signal },
    async () => decision,
  )
  assert.equal(reads, 0)
  assert.equal(result.startsRequestSeries, true)
  rmSync(dir, { recursive: true, force: true })
})

test('pre-step repairs old plugin context by default and preserves decision fields', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-repair-'))
  const poisoned = surfaceEvent(0, contextMessage('old-memory', 'bad\ud83e'))
  const appended = []
  const sessionQuery = { readSurface: async () => ({ events: [poisoned] }) }
  const session = {
    id: 'session-repair',
    header: { cwd: 'F:\\work\\demo' },
    events: [],
    seq: 1,
    surface: { nodes: [0] },
    append(inputs) {
      appended.push(inputs)
      return inputs
    },
  }
  const { ctx, handlers } = fakeCtx(sessionQuery)
  apply(ctx, {
    dbPath: ':memory:',
    settingsPath: join(dir, 'settings.json'),
    capture: false,
    injectGlobalFacts: false,
    layers: { l0: false, l1: false, l2: false, l3: false },
    core: { enabled: false },
    vector: { enabled: false },
    extraction: { enabled: false },
    scenes: { enabled: false },
    persona: { enabled: false },
    skills: { enabled: false },
    sync: { enabled: false },
  })
  const human = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }
  const decision = { kind: 'enter', messages: [human], startsRequestSeries: true }
  const preStep = handlers.get('agent/pre-step')
  const result = await preStep(
    { agent: { session }, messages: [human], turn: 1, step: 1, signal: new AbortController().signal },
    async () => decision,
  )
  assert.equal(appended.length, 1)
  assert.equal(appended[0][0][1].id, 'old-memory')
  assert.equal(appended[0][0][1].content[0].text, 'bad\ufffd')
  assert.equal(result.startsRequestSeries, true)
  assert.equal(result.messages[0], human)
  rmSync(dir, { recursive: true, force: true })
})
