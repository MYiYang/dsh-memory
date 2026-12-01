import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase, saveMemory, deriveTitle } from '../src/store.js'
import { clip as captureClip, firstLine, captureTurn } from '../src/capture.js'
import { clip as l0Clip, appendTurn, buildTranscript } from '../src/l0.js'
import { formatItem, formatCoreItem, renderStableBlock } from '../src/recall.js'
import { buildDedupePrompt, normalizeMemoryItem } from '../src/extract.js'
import { applyDecision } from '../src/l1.js'
import {
  applyPersonaPatch,
  buildGateState,
  buildPersonaCompressPrompt,
  buildPersonaPrompt,
  buildScenePrompt,
  runScenes,
  trimPersonaBody,
} from '../src/consolidate.js'
import { listScenes, sceneNavigation, upsertScene } from '../src/profile.js'
import { createLlmClient } from '../src/llm.js'
import { createHttpDecisionProvider } from '../src/decision.js'
import { parseTags, serializeRow } from '../src/data.js'
import { createBreaker } from '../src/sync/breaker.js'
import { createApiRoute } from '../src/api.js'
import { createSyncEngine } from '../src/sync/engine.js'

function assertWellFormed(value, label) {
  assert.equal(typeof value, 'string', label)
  assert.equal(value.isWellFormed(), true, label)
}

test('capture and L0 clipping keep surrogate pairs and graphemes whole', () => {
  const boundary = 'x'.repeat(79) + '🥉' + ' tail'
  assert.equal(captureClip(boundary, 80), 'x'.repeat(79) + '…')
  assert.equal(l0Clip(boundary, 80), 'x'.repeat(79) + '…')
  assert.equal(firstLine(boundary), 'x'.repeat(79))
  for (const value of [captureClip(boundary, 80), l0Clip(boundary, 80), firstLine(boundary)]) {
    assertWellFormed(value, 'capture/L0 clip')
  }

  const db = openDatabase(':memory:')
  const inserted = appendTurn(db, {
    sessionId: 's-unicode',
    turn: 1,
    userText: 'x'.repeat(11_999) + '🥉 tail',
    assistantText: 'x'.repeat(15_999) + '🥉 tail',
  })
  assert.equal(inserted.inserted, true)
  const row = db.prepare('SELECT user_text, assistant_text FROM l0_turns WHERE id = ?').get(inserted.id)
  assertWellFormed(row.user_text, 'L0 user_text')
  assertWellFormed(row.assistant_text, 'L0 assistant_text')
  const transcript = buildTranscript([row], { maxChars: 20_000, perTurn: 80 })
  assertWellFormed(transcript.text, 'L0 transcript')
  db.close()
})

test('captureTurn persists well-formed episode text and title', () => {
  const db = openDatabase(':memory:')
  const saved = captureTurn(db, {
    sessionId: 's-unicode',
    userText: 'x'.repeat(79) + '🥉 tail',
    assistantText: '正常回答'.repeat(40),
    title: 'x'.repeat(79) + '🥉 tail',
  })
  assert.ok(saved?.inserted)
  const row = db.prepare('SELECT text, title FROM memory WHERE id = ?').get(saved.id)
  assertWellFormed(row.text, 'episode text')
  assertWellFormed(row.title, 'episode title')
  assert.equal(row.title, 'x'.repeat(79) + '…')
  db.close()
})

test('derived and explicit memory titles are grapheme safe', () => {
  assert.equal(deriveTitle('x'.repeat(79) + '🥉 tail'), 'x'.repeat(79))
  const db = openDatabase(':memory:')
  const saved = saveMemory(db, { text: '正文', title: 'x'.repeat(199) + '🥉 tail' }, 1)
  const row = db.prepare('SELECT title FROM memory WHERE id = ?').get(saved.id)
  assert.equal(row.title, 'x'.repeat(199))
  assertWellFormed(row.title, 'explicit title')
  db.close()
})

test('recall formatters and stable injection are well formed at clip boundaries', () => {
  const dynamic = formatItem({ updated_at: 0, kind: 'fact', text: 'x'.repeat(319) + '🥉 tail' })
  const core = formatCoreItem({ pinned: 0, kind: 'instruction', text: 'x'.repeat(219) + '🥉 tail' })
  const stable = renderStableBlock({
    personas: [{ scope: 'project', version: 1, body: 'x'.repeat(298) + '🥉 tail' }],
    maxChars: 300,
  })
  assertWellFormed(dynamic, 'formatItem')
  assertWellFormed(core, 'formatCoreItem')
  assertWellFormed(stable, 'renderStableBlock')
})

test('extraction and dedupe prompts clip on grapheme boundaries', () => {
  const item = normalizeMemoryItem({ kind: 'work_fact', priority: 60, text: 'x'.repeat(399) + '🥉 tail' })
  assert.equal(item.text, 'x'.repeat(399) + '…')
  assertWellFormed(item.text, 'normalizeMemoryItem')

  const prompt = buildDedupePrompt([
    {
      fact: { kind: 'work_fact', priority: 60, scene: null, text: '新事实' },
      candidates: [{ id: 1, kind: 'fact', text: 'x'.repeat(199) + '🥉 tail' }],
    },
  ])
  const json = prompt.user.split('<dedupe_input>')[1].split('</dedupe_input>')[0]
  const payload = JSON.parse(json)
  assert.equal(payload[0].candidates[0].text, 'x'.repeat(199))
  assertWellFormed(payload[0].candidates[0].text, 'dedupe candidate')
})

test('persona trimming and prompt builders do not manufacture lone surrogates', () => {
  const underLimit = trimPersonaBody('bad\ud83e', 10)
  assert.deepEqual(underLimit, { text: 'bad\ufffd', trimmed: false })
  assertWellFormed(underLimit.text, 'trimPersonaBody under limit')

  const sectionAware = trimPersonaBody('## A\nbad\ud83e\n## B\n' + 'x'.repeat(40), 20)
  assertWellFormed(sectionAware.text, 'trimPersonaBody section-aware')

  const trimmed = trimPersonaBody('x'.repeat(9) + '🥉 tail', 10)
  assert.equal(trimmed.text, 'x'.repeat(9) + '…')
  assertWellFormed(trimmed.text, 'trimPersonaBody')

  const facts = [{ kind: 'fact', text: 'x'.repeat(239) + '🥉 tail', scope: 'project', scene: '场景' }]
  const outputs = [
    buildScenePrompt('场景', facts, {}).user,
    buildPersonaPrompt(facts, {}, 1200, 'project').user,
    buildGateState({ body: 'x'.repeat(899) + '🥉 tail' }, [{ name: '场景', summary: 'x'.repeat(159) + '🥉 tail', body: '正文' }]),
    buildPersonaCompressPrompt('x'.repeat(3_999) + '🥉 tail', 4_000).user,
  ]
  for (const output of outputs) assertWellFormed(output, 'persona prompt')
})

test('applyPersonaPatch rejects invalid Unicode and grapheme-splitting edits', () => {
  const invalid = applyPersonaPatch('A🥉B', [{ old: '\uD83E', new: 'X' }])
  assert.equal(invalid.hit, 0)
  assert.equal(invalid.text, 'A🥉B')
  assert.equal(invalid.misses[0].reason, 'invalid-unicode')

  const split = applyPersonaPatch('e\u0301x', [{ old: 'e', new: 'E' }])
  assert.equal(split.hit, 0)
  assert.equal(split.text, 'e\u0301x')
  assert.equal(split.misses[0].reason, 'split-grapheme')

  const invalidNew = applyPersonaPatch('abc', [{ old: 'b', new: '\uD83E' }])
  assert.equal(invalidNew.hit, 0)
  assert.equal(invalidNew.text, 'abc')
  assert.equal(invalidNew.misses[0].reason, 'invalid-unicode')

  const flag = applyPersonaPatch('🇨🇳x', [{ old: '🇨', new: 'X' }])
  assert.equal(flag.hit, 0)
  assert.equal(flag.text, '🇨🇳x')
  assert.equal(flag.misses[0].reason, 'split-grapheme')

  const zwj = applyPersonaPatch('👨‍👩‍👧‍👦x', [{ old: '👨', new: 'X' }])
  assert.equal(zwj.hit, 0)
  assert.equal(zwj.text, '👨‍👩‍👧‍👦x')
  assert.equal(zwj.misses[0].reason, 'split-grapheme')
})

test('scene navigation clips summaries without splitting emoji', () => {
  const db = new DatabaseSync(':memory:')
  migrate(db)
  upsertScene(db, { scope: 'project', project: 'p', name: '场景', summary: 'x'.repeat(79) + '🥉 tail', now: 1 })
  const lines = sceneNavigation(db, { project: 'p', now: 1 })
  assert.equal(lines.length, 1)
  assertWellFormed(lines[0], 'sceneNavigation')
  assert.ok(lines[0].endsWith('x'.repeat(79)))
  db.close()
})

test('runScenes sanitizes model scene bodies before persistence', async () => {
  const db = openDatabase(':memory:')
  applyDecision(db, { op: 'store', kind: 'work_fact', text: '事实', priority: 60, scene: '场景' }, { project: 'p', now: 1 })
  const llm = {
    available: true,
    async complete() {
      return { ok: true, text: JSON.stringify({ summary: '摘要', body: 'bad\ud83e' }), usage: null }
    },
  }
  await runScenes(db, llm, { minFacts: 1 }, { project: 'p', now: 2 })
  const scene = listScenes(db, { project: 'p', now: 2 })[0]
  assert.equal(scene.body, 'bad\ufffd')
  assertWellFormed(scene.body, 'scene body')
  db.close()
})

test('legacy JSON-wrapped tags and breaker errors are sanitized on read', () => {
  const tags = parseTags(JSON.stringify(['bad\ud83e', 'ok🥉']))
  assert.deepEqual(tags, ['bad\ufffd', 'ok🥉'])
  const row = serializeRow({ id: 1, tags: JSON.stringify(['bad\ud83e']) })
  assertWellFormed(row.tags[0], 'serialized tag')
  const breaker = createBreaker({ load: () => ({ lastError: 'bad\ud83e' }) })
  assertWellFormed(breaker.snapshot().lastError, 'breaker lastError')
})

test('API JSON output replaces lone surrogates without touching valid text', async () => {
  const route = createApiRoute({ methods: { echo: () => ({ text: 'bad\ud83e', valid: '🥉' }) } })
  const req = {
    method: 'POST',
    url: '/memory/api/echo',
    async *[Symbol.asyncIterator]() { yield Buffer.from('{}') },
  }
  let status
  let body
  const res = {
    writeHead(code) { status = code },
    end(value) { body = value },
  }
  await route.handler(req, res)
  const payload = JSON.parse(body)
  assert.equal(status, 200)
  assert.equal(payload.value.text, 'bad\ufffd')
  assert.equal(payload.value.valid, '🥉')
})

test('sync status sanitizes legacy JSON-wrapped last_error messages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-unicode-sync-'))
  const dbPath = join(dir, 'memory.db')
  const db = openDatabase(dbPath)
  db.prepare("INSERT OR REPLACE INTO sync_state(key, value) VALUES ('last_error', ?)").run(JSON.stringify({ at: 1, phase: 'push', kind: 'network', message: 'bad\ud83e' }))
  const engine = createSyncEngine({
    db,
    config: {
      dbPath,
      sync: {
        enabled: false,
        mode: 'manual',
        remote: 'local',
        local: { dir: join(dir, 'remote') },
        s3: { endpoint: '', bucket: '', region: 'us-east-1', pathStyle: true, prefix: 'v1' },
      },
    },
  })
  assert.equal(engine.status().error.message, 'bad\ufffd')
  engine.stop()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('plugin LLM and HTTP decision boundaries sanitize lone surrogates', async () => {
  let captured
  const llmService = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const llmCtx = { get: (name) => name === 'llm' ? llmService : undefined }
  const llm = createLlmClient(llmCtx, { provider: 'p', model: 'm' })
  await llm.complete({ system: 's\uD83E', user: 'u\uD83E' })
  assertWellFormed(captured.system, 'llm system')
  assertWellFormed(captured.messages[0].content[0].text, 'llm user')

  let body
  const decision = createHttpDecisionProvider(
    { endpoint: 'https://example.test/decide', apiKey: 'k', model: 'm' },
    {
      fetcher: async (_url, init) => {
        body = JSON.parse(init.body)
        return { ok: true, text: async () => JSON.stringify({ answers: { q: { choice: 'A' } } }) }
      },
    },
  )
  await decision.askChoices('state\uD83E', [{ id: 'q', instructions: 'inst\uD83E', criteria: { A: 'desc\uD83E' } }])
  assertWellFormed(body.state, 'decision state')
  assertWellFormed(body.questions.q.instructions, 'decision instructions')
  assertWellFormed(body.questions.q.criteria.A, 'decision criteria')
})
