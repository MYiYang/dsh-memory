/**
 * Unicode-safe text helpers.
 *
 * The plugin's historical limits are UTF-16 code-unit budgets because callers
 * account for `.length` directly. Keep that contract, but cut only at extended
 * grapheme boundaries so a clip never invents a lone surrogate or tears a flag,
 * ZWJ sequence, combining sequence, keycap, or skin-tone sequence.
 *
 * @module dsh-memory/text
 */

const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null

/** @param {number} code */
function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

/** @param {number} code */
function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * Replace unpaired UTF-16 surrogates with U+FFFD without touching valid pairs.
 * @param {string} text
 * @returns {string}
 */
function replaceLoneSurrogates(text) {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (isHighSurrogate(code)) {
      const next = text.charCodeAt(i + 1)
      if (isLowSurrogate(next)) {
        out += text[i] + text[i + 1]
        i += 1
      } else {
        out += '\ufffd'
      }
    } else if (isLowSurrogate(code)) {
      out += '\ufffd'
    } else {
      out += text[i]
    }
  }
  return out
}

/**
 * Whether a string contains an unpaired UTF-16 surrogate.
 * @param {unknown} value
 * @returns {boolean}
 */
export function hasLoneSurrogate(value) {
  const text = String(value ?? '')
  if (typeof text.isWellFormed === 'function') return !text.isWellFormed()
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (isHighSurrogate(code)) {
      if (!isLowSurrogate(text.charCodeAt(i + 1))) return true
      i += 1
    } else if (isLowSurrogate(code)) {
      return true
    }
  }
  return false
}

/**
 * Return a well-formed string, replacing only unpaired surrogates with U+FFFD.
 * @param {unknown} value
 * @returns {string}
 */
export function toWellFormed(value) {
  const text = String(value ?? '')
  if (typeof text.isWellFormed === 'function') return text.isWellFormed() ? text : text.toWellFormed()
  return replaceLoneSurrogates(text)
}

/**
 * Normalize a historical UTF-16 limit. NaN behaves like zero; Infinity keeps the
 * whole text, matching the old comparison/slice behavior.
 * @param {unknown} value
 * @returns {number}
 */
function normalizeLimit(value) {
  const numeric = Number(value)
  if (Number.isNaN(numeric)) return 0
  if (numeric === Infinity) return Infinity
  return Math.max(0, Math.floor(numeric))
}

/**
 * Clip the head of a value to a UTF-16 code-unit budget without splitting a
 * grapheme. The ellipsis is part of the budget. When the first grapheme cannot
 * fit, the result is the ellipsis alone.
 *
 * @param {unknown} value
 * @param {number} limit
 * @param {string} [ellipsis]
 * @returns {string}
 */
export function clipHead(value, limit, ellipsis = '…') {
  const text = toWellFormed(value)
  const max = normalizeLimit(limit)
  if (text.length <= max) return text
  const marker = toWellFormed(String(ellipsis ?? ''))
  const budget = Math.max(0, max - marker.length)
  if (budget === 0) return marker

  let out = ''
  if (graphemeSegmenter !== null) {
    for (const { segment } of graphemeSegmenter.segment(text)) {
      if (out.length + segment.length > budget) break
      out += segment
    }
  } else {
    // Very old runtimes: code-point iteration still preserves surrogate pairs,
    // though it cannot promise extended-grapheme integrity.
    for (const character of text) {
      if (out.length + character.length > budget) break
      out += character
    }
  }
  return out + marker
}

/**
 * Whether `index` is an extended-grapheme boundary in `text`.
 * @param {unknown} value
 * @param {number} index
 * @returns {boolean}
 */
export function isGraphemeBoundary(value, index) {
  const text = String(value ?? '')
  if (!Number.isInteger(index) || index < 0 || index > text.length) return false
  if (index === 0 || index === text.length) return true
  if (graphemeSegmenter === null) {
    return !(isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index)))
  }
  let offset = 0
  for (const { segment } of graphemeSegmenter.segment(text)) {
    offset += segment.length
    if (offset === index) return true
    if (offset > index) return false
  }
  return false
}
