import test from 'node:test'
import assert from 'node:assert/strict'
import { clipHead, hasLoneSurrogate, isGraphemeBoundary, toWellFormed } from '../src/text.js'

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function assertGraphemePrefix(original, clipped) {
  const marker = clipped.endsWith('…') ? '…' : ''
  const head = marker === '' ? clipped : clipped.slice(0, -marker.length)
  const originalSegments = [...segmenter.segment(original)].map((entry) => entry.segment)
  const headSegments = [...segmenter.segment(head)].map((entry) => entry.segment)
  assert.deepEqual(headSegments, originalSegments.slice(0, headSegments.length))
}

test('clipHead keeps the historical ASCII and UTF-16 budget semantics', () => {
  assert.equal(clipHead('abcdef', 10), 'abcdef')
  assert.equal(clipHead('abcdef', 4), 'abc…')
  assert.equal(clipHead('abcdef', 4, ''), 'abcd')
  assert.equal(clipHead('abc', 3), 'abc')
  assert.equal(clipHead('abc', 0), '…')
  assert.equal(clipHead('abc', 1), '…')
  assert.equal(clipHead('abc', Number.NaN), '…')
  assert.equal(clipHead('abc', Infinity), 'abc')
  assert.equal(clipHead('abcdef', 4, '🚀'), 'ab🚀')
  assert.equal(clipHead('abcdef', 4, '\uD83E'), 'abc\ufffd')
})

test('clipHead never splits a surrogate pair', () => {
  const text = 'x'.repeat(318) + '🥉' + ' tail'
  const out = clipHead(text, 320)
  assert.equal(out.length, 319)
  assert.equal(out, 'x'.repeat(318) + '…')
  assert.equal(out.isWellFormed(), true)
  assertGraphemePrefix(text, out)
})

test('clipHead keeps extended grapheme clusters whole', () => {
  const cases = [
    ['🇨🇳x', 3],
    ['👨‍👩‍👧‍👦x', 4],
    ['e\u0301x', 2],
    ['👍🏽x', 3],
    ['1️⃣x', 3],
    ['❤️x', 2],
  ]
  for (const [text, limit] of cases) {
    const out = clipHead(text, limit)
    assert.equal(out, '…', JSON.stringify(text))
    assert.equal(out.isWellFormed(), true)
    assertGraphemePrefix(text, out)
  }
  assert.equal(clipHead('🇨🇳xyz', 5), '🇨🇳…')
  assert.equal(clipHead('👨‍👩‍👧‍👦xy', 12), '👨‍👩‍👧‍👦…')
})

test('toWellFormed replaces only lone surrogates', () => {
  assert.equal(toWellFormed('A\uD83DB'), 'A\uFFFDB')
  assert.equal(toWellFormed('A\uDE00B'), 'A\uFFFDB')
  assert.equal(toWellFormed('A🥉B'), 'A🥉B')
  assert.equal(toWellFormed('e\u0301'), 'e\u0301')
  assert.equal(hasLoneSurrogate('A\uD83DB'), true)
  assert.equal(hasLoneSurrogate('A\uDE00B'), true)
  assert.equal(hasLoneSurrogate('A🥉B'), false)
  assert.equal(clipHead('A\uD83DB', 10), 'A\uFFFDB')
})

test('isGraphemeBoundary rejects cuts inside clusters', () => {
  assert.equal(isGraphemeBoundary('🇨🇳', 0), true)
  assert.equal(isGraphemeBoundary('🇨🇳', 2), false)
  assert.equal(isGraphemeBoundary('🇨🇳', 4), true)
  assert.equal(isGraphemeBoundary('🇨🇳', 1), false)
  assert.equal(isGraphemeBoundary('e\u0301', 1), false)
  assert.equal(isGraphemeBoundary('e\u0301', 2), true)
  assert.equal(isGraphemeBoundary('👨‍👩‍👧‍👦', 3), false)
  assert.equal(isGraphemeBoundary('abc', -1), false)
  assert.equal(isGraphemeBoundary('abc', 4), false)
})
