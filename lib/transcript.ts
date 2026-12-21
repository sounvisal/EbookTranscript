export type TranscriptSegment = {
  start: number
  end?: number
  text: string
  words?: Array<{ text: string; start: number; end: number }>
}

type TranscriptSegmentInput = {
  words?: unknown
  start?: unknown
  end?: unknown
  text?: unknown
  start_time?: unknown
  end_time?: unknown
  startTime?: unknown
  endTime?: unknown
  content?: unknown
  transcription?: unknown
}

type StructuredTranscriptPayload = {
  language?: unknown
  text?: unknown
  transcript?: unknown
  transcription?: unknown
  segments?: TranscriptSegmentInput[]
}

type ParsedStructuredTranscript = {
  language?: string
  text?: string
  segments: TranscriptSegment[]
}

const WORDS_PER_SECOND = 2.6
const MAX_WORDS_PER_SEGMENT = 34
const MIN_SEGMENT_SECONDS = 2.5
const TIMESTAMP_VALUE = '(?:\\d{1,2}:)?\\d{1,2}:\\d{2}(?:[.,]\\d{1,3})?'
const TIMESTAMP_LINE_PATTERN = new RegExp(
  `^\\s*(?:[\\[{(]\\s*)?(${TIMESTAMP_VALUE})(?:\\s*[\\]})])?\\s*(.*)$`
)
const BRACKETED_TIMESTAMP_PATTERN = new RegExp(
  `(^|\\n)\\s*[\\[{(]\\s*${TIMESTAMP_VALUE}\\s*[\\]})]\\s*`,
  'g'
)
const BARE_TIMESTAMP_PATTERN = new RegExp(
  `(^|\\n)\\s*${TIMESTAMP_VALUE}\\s+`,
  'g'
)

export function hasKhmerScript(text?: string | null): boolean {
  return Boolean(text && /[\u1780-\u17FF]/.test(text))
}

let khmerWordSegmenter: Intl.Segmenter | null | undefined

export function countTranscriptWords(text?: string | null): number {
  const trimmed = (text || '').trim()
  if (!trimmed) return 0

  if (hasKhmerScript(trimmed) && typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      if (khmerWordSegmenter === undefined) {
        khmerWordSegmenter = new Intl.Segmenter('km', { granularity: 'word' })
      }
      if (khmerWordSegmenter) {
        let count = 0
        for (const segment of khmerWordSegmenter.segment(trimmed)) {
          if (segment.isWordLike) count += 1
        }
        if (count > 0) return count
      }
    } catch {
      khmerWordSegmenter = null
    }
  }

  return trimmed.split(/\s+/).filter(Boolean).length
}

function countWords(text: string) {
  return countTranscriptWords(text)
}

export type KhmerReplacementRule = {
  from: string
  to: string
}

/**
 * Strictly unambiguous Khmer ASR non-word typos that never represent valid Khmer words in context.
 * Applied deterministically (0ms, zero hallucination risk).
 */
const SAFE_KHMER_ASR_CORRECTIONS: ReadonlyArray<KhmerReplacementRule> = [
  { from: 'ខ្យល់មូសុងអេសាន', to: 'ខ្យល់មូសុងឦសាន' },
  { from: 'ធ្លាប់ជាំនោះណា', to: 'ធ្លាប់ជានរណា' },
  { from: 'ទោះជារយ៉ាងណា', to: 'ទោះជាយ៉ាងណា' },
  { from: 'ក៏បើលឺឡើង', to: 'ក៏បន្លឺឡើង' },
  { from: 'សីទីម៉ែត្រ', to: 'សង់ទីម៉ែត្រ' },
  { from: 'មណ្ឌលគីរី', to: 'មណ្ឌលគិរី' },
  { from: 'ពេលប្រលឹម', to: 'ពេលព្រលឹម' },
  { from: 'មកជារាំង', to: 'មករារាំង' },
  { from: 'វែងអលាយ', to: 'វែងអន្លាយ' },
  { from: 'រតនគីរី', to: 'រតនគិរី' },
  { from: 'អបបរមា', to: 'អប្បបរមា' },
  { from: 'វាំពុង', to: 'វាកំពុង' }
]

/**
 * Deterministic Khmer Unicode & orthography sanitizer:
 * - Removes stray BOM / repeated invisible joiners
 * - Collapses impossible repeated Khmer coeng signs (្្) and doubled identical subscripts (e.g. ភ្ល្លែត -> ភ្លែត)
 * - Collapses impossible doubled Khmer dependent vowels/signs (e.g. ាា -> ា, ំំ -> ំ)
 * - Fixes strictly unambiguous Khmer ASR non-word typos and applies any user replacement rules
 */
export function applyKhmerReplacements(
  text: string,
  customReplacements?: ReadonlyArray<KhmerReplacementRule> | null
): string {
  if (!text || typeof text !== 'string') return text
  const rules = [
    ...SAFE_KHMER_ASR_CORRECTIONS,
    ...(customReplacements || [])
      .filter((r) => r && typeof r.from === 'string' && typeof r.to === 'string' && r.from.trim().length > 0)
      .map((r) => ({ from: r.from.trim(), to: r.to.trim() }))
  ].sort((a, b) => b.from.length - a.from.length)

  let out = text
  for (const rule of rules) {
    if (!rule.from || rule.from === rule.to) continue
    if (out.includes(rule.from)) {
      out = out.split(rule.from).join(rule.to)
    }
  }
  return out
}

export function cleanKhmerUnicode(text: string): string {
  if (!text || typeof text !== 'string') return text
  if (!/[\u1780-\u17FF]/.test(text)) return text

  let out = text
    // Strip BOM and collapse duplicate zero-width spaces
    .replace(/\uFEFF/g, '')
    .replace(/\u200B{2,}/g, '\u200B')
    // Collapse consecutive Khmer coeng signs (្្ -> ្)
    .replace(/\u17D2{2,}/g, '\u17D2')
    // Collapse impossible doubled identical Khmer coeng+consonant subscripts (e.g. ភ្ល្លែត -> ភ្លែត)
    .replace(/(\u17D2[\u1780-\u17A2])\1+/g, '$1')
    // Collapse impossible repeated identical dependent vowels (ាា, ិិ, ីី, etc.)
    .replace(/([\u17B6-\u17C5])\1+/g, '$1')
    // Collapse impossible repeated identical Khmer diacritic signs (ំំ, ះះ, ់់, ៉៉, ៊៊, ៌៌, ៍៍, ៏៏, ័័, ៑៑, ៝៝)
    .replace(/([\u17C6-\u17D1\u17DD])\1+/g, '$1')
    // Remove dangling coeng before whitespace or punctuation
    .replace(/\u17D2(?=\s|[។៕៖ៗ?!,.)\]”’"']|$)/g, '')

  return out
}

/**
 * Normalizes over-spaced Khmer script output (where AI inserts spaces between every Khmer word),
 * repairs invalid Khmer Unicode subscript/vowel sequences, and applies deterministic Khmer corrections.
 * Preserves natural phrase/clause breaks when text is already normally spaced,
 * preserves spaces around Latin letters, numbers, and after Khmer/English sentence punctuation.
 */
export function normalizeKhmerSpacing(
  text: string,
  customReplacements?: ReadonlyArray<KhmerReplacementRule> | null
): string {
  if (!text || typeof text !== 'string') return text
  const hasKhmer = /[\u1780-\u17FF]/.test(text)
  if (!hasKhmer && (!customReplacements || customReplacements.length === 0)) return text

  let prepared = hasKhmer ? cleanKhmerUnicode(text) : text
  prepared = applyKhmerReplacements(prepared, customReplacements)
  if (!hasKhmer) return prepared

  return prepared
    .split('\n')
    .map((line) => {
      // Remove spaces before Khmer & sentence punctuation (e.g. "ទេ ?" -> "ទេ?", "ឡើយ ។" -> "ឡើយ។")
      let out = line.replace(/[ \t]+([។៕៖ៗ?!,])/g, '$1')
      // Ensure a single space after Khmer sentence-ending punctuation if followed by another word/character
      out = out.replace(/([។៕])(?=[^\s\n។៕៖ៗ?!,.)\]”’"'])/g, '$1 ')
      // Detect word-by-word Khmer spacing (high frequency of spaces between Khmer letters)
      const khmerChars = (out.match(/[\u1780-\u17D3\u17DD]/g) || []).length
      const khmerSpaces = (out.match(/[\u1780-\u17D3\u17DD][ \t]+(?=[\u1780-\u17D3\u17DD])/g) || []).length
      if (khmerSpaces >= 3 && khmerChars / khmerSpaces < 11) {
        out = out.replace(/([\u1780-\u17D3\u17DD])[ \t]+(?=[\u1780-\u17D3\u17DD])/g, '$1')
      }
      return out
    })
    .join('\n')
}

export function cleanKhmerText(
  text: string,
  customReplacements?: ReadonlyArray<KhmerReplacementRule> | null
): string {
  return normalizeKhmerSpacing(text, customReplacements)
}

function stripJsonFence(value: string) {
  return value
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
}

function looksLikeJsonStructure(text: string) {
  const trimmed = stripJsonFence(text)
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return true
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return /"(?:segments|transcript|text|language|start|end)"\s*:/i.test(trimmed) || /^\s*\[\s*\{/s.test(trimmed)
  }
  return /"(?:segments|transcript|text|language|start|end)"\s*:/i.test(trimmed)
}

function getJsonObjectCandidates(value: string) {
  const cleanedValue = stripJsonFence(value)
  const candidates = [cleanedValue]
  const firstBrace = cleanedValue.indexOf('{')
  const lastBrace = cleanedValue.lastIndexOf('}')
  const firstBracket = cleanedValue.indexOf('[')
  const lastBracket = cleanedValue.lastIndexOf(']')

  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(cleanedValue.slice(firstBrace, lastBrace + 1))
  }

  if (firstBracket >= 0 && lastBracket > firstBracket) {
    candidates.push(cleanedValue.slice(firstBracket, lastBracket + 1))
  }

  return Array.from(new Set(candidates)).filter((candidate) => (
    (candidate.startsWith('{') && candidate.endsWith('}')) ||
    (candidate.startsWith('[') && candidate.endsWith(']'))
  ))
}

function cleanLooseJsonScalar(value: string) {
  return value.trim().replace(/^"|"$/g, '')
}

function decodeLooseJsonString(value: string) {
  try {
    return JSON.parse(`"${value}"`) as string
  } catch {
    return value
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\u(?![0-9a-fA-F]{4})[0-9a-fA-F]{0,3}/g, '')
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\\/g, '\\')
  }
}

function getPlainTextValue(payload: StructuredTranscriptPayload) {
  if (typeof payload.text === 'string') {
    return stripTimestampMarkers(payload.text)
  }

  if (typeof payload.transcript === 'string') {
    return stripTimestampMarkers(payload.transcript)
  }

  if (typeof payload.transcription === 'string') {
    return stripTimestampMarkers(payload.transcription)
  }

  return ''
}

function extractLooseTextFromBlock(block: string): string {
  // 1. Try standard JSON string match where closing quote is followed by comma, brace, or end
  const standardMatch = block.match(/"text"\s*:\s*"((?:\\.|[^"\\])*)"(?:\s*,\s*"|\s*\}|\s*$)/s)
  if (standardMatch) {
    return decodeLooseJsonString(standardMatch[1]).trim()
  }

  // 2. Handle unescaped internal quotes: match up to the end of the text property before next field or brace
  const keyMatch = block.match(/"text"\s*:\s*"([\s\S]*)"\s*(?:,\s*"[a-zA-Z_]+"|\s*\}\s*$|\s*$)/)
  if (keyMatch) {
    return decodeLooseJsonString(keyMatch[1]).trim()
  }

  // 3. Fallback: match any text content after "text": "
  const fallbackMatch = block.match(/"text"\s*:\s*"([\s\S]*)/)
  if (fallbackMatch) {
    const raw = fallbackMatch[1].replace(/"\s*\}\s*$/, '').replace(/"\s*,\s*"[a-zA-Z_]+".*$/, '')
    return decodeLooseJsonString(raw).trim()
  }

  return ''
}

function parseLooseStructuredTranscript(value: string): StructuredTranscriptPayload | null {
  const languageMatch = value.match(/"language"\s*:\s*"([^"]+)"/i)
  const segments: TranscriptSegmentInput[] = []

  // 1. Try matching complete object blocks { ... }
  const objectBlockPattern = /\{([^{}]+)\}/g
  let match: RegExpExecArray | null

  while ((match = objectBlockPattern.exec(value)) !== null) {
    const block = match[1]
    const text = extractLooseTextFromBlock(block)
    if (!text) continue

    const startMatch = block.match(/"(?:start|start_time|startTime)"\s*:\s*("([^"]+)"|([0-9.:]+))/i)
    const endMatch = block.match(/"(?:end|end_time|endTime)"\s*:\s*("([^"]+)"|([0-9.:]+))/i)

    const rawStart = startMatch ? (startMatch[2] ?? startMatch[3]) : 0
    const rawEnd = endMatch ? (endMatch[2] ?? endMatch[3]) : undefined

    segments.push({
      start: cleanLooseJsonScalar(String(rawStart)),
      end: rawEnd !== undefined ? cleanLooseJsonScalar(String(rawEnd)) : undefined,
      text
    })
  }

  // 2. If no object blocks matched, try unclosed segment
  if (segments.length === 0) {
    const unclosedPattern = /\{\s*(?:[^{}]*?"text"\s*:\s*"([\s\S]*?)"[^{}]*?)/gi
    while ((match = unclosedPattern.exec(value)) !== null) {
      const block = match[0]
      const text = extractLooseTextFromBlock(block)
      if (!text) continue

      const startMatch = block.match(/"(?:start|start_time|startTime)"\s*:\s*("([^"]+)"|([0-9.:]+))/i)
      const endMatch = block.match(/"(?:end|end_time|endTime)"\s*:\s*("([^"]+)"|([0-9.:]+))/i)

      segments.push({
        start: startMatch ? cleanLooseJsonScalar(startMatch[2] ?? startMatch[3]) : 0,
        end: endMatch ? cleanLooseJsonScalar(endMatch[2] ?? endMatch[3]) : undefined,
        text
      })
    }
  }

  // 3. If still empty, check for standalone "text" or "transcript" string field
  let topLevelText = ''
  if (segments.length === 0) {
    const topLevelTextMatch =
      value.match(/"(?:text|transcript)"\s*:\s*"([\s\S]*?)"\s*(?:,\s*"(?:segments|language|duration)"|\s*\}\s*$)/i) ||
      value.match(/"(?:text|transcript)"\s*:\s*"((?:\\.|[^"\\])*)"/i) ||
      value.match(/"(?:text|transcript)"\s*:\s*"([\s\S]*)$/i)
    if (topLevelTextMatch) {
      topLevelText = decodeLooseJsonString(topLevelTextMatch[1]).trim()
    }
  }

  if (!segments.length && !topLevelText) {
    return null
  }

  return {
    language: languageMatch?.[1] || 'auto',
    segments,
    text: topLevelText || undefined
  }
}

function toFiniteSeconds(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, value)
  }

  if (typeof value !== 'string') {
    return null
  }

  const parsedTimestamp = parseTimestampToSeconds(value)
  if (parsedTimestamp !== null) {
    return parsedTimestamp
  }

  const parsedDotTimestamp = parseDotSeparatedTimestampToSeconds(value)
  if (parsedDotTimestamp !== null) {
    return parsedDotTimestamp
  }

  const parsedNumber = Number.parseFloat(value)
  return Number.isFinite(parsedNumber) ? Math.max(0, parsedNumber) : null
}

function withSegmentEnds(segments: TranscriptSegment[]) {
  return segments.map((segment, index) => {
    const nextSegment = segments[index + 1]
    const estimatedDuration = Math.max(MIN_SEGMENT_SECONDS, countWords(segment.text) / WORDS_PER_SECOND)
    const nextStart = nextSegment?.start
    const end =
      typeof segment.end === 'number' && segment.end > segment.start
        ? segment.end
        : typeof nextStart === 'number' && nextStart > segment.start
          ? nextStart
          : segment.start + estimatedDuration

    return { ...segment, end }
  })
}

function splitLongText(text: string) {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)

  const chunks: string[] = []

  paragraphs.forEach((paragraph) => {
    const sentences = paragraph.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [paragraph]
    let currentChunk = ''
    let currentWordCount = 0

    sentences.forEach((sentence) => {
      const trimmedSentence = sentence.trim()
      if (!trimmedSentence) return

      const sentenceWordCount = countWords(trimmedSentence)
      if (currentChunk && currentWordCount + sentenceWordCount > MAX_WORDS_PER_SEGMENT) {
        chunks.push(currentChunk)
        currentChunk = trimmedSentence
        currentWordCount = sentenceWordCount
        return
      }

      currentChunk = currentChunk ? `${currentChunk} ${trimmedSentence}` : trimmedSentence
      currentWordCount += sentenceWordCount
    })

    if (currentChunk) {
      chunks.push(currentChunk)
    }
  })

  return chunks
}

export function parseTimestampToSeconds(value: string) {
  const normalizedValue = value.trim().replace(',', '.')
  if (!/^(?:(?:\d{1,2}:)?\d{1,2}:)?\d{1,2}(?:\.\d+)?$/.test(normalizedValue) || !normalizedValue.includes(':')) {
    return null
  }

  const parts = normalizedValue.split(':')
  const secondsPart = Number.parseFloat(parts.pop() || '0')
  const minutes = Number.parseInt(parts.pop() || '0', 10)
  const hours = Number.parseInt(parts.pop() || '0', 10)

  if (![secondsPart, minutes, hours].every(Number.isFinite)) {
    return null
  }

  return Math.max(0, hours * 3600 + minutes * 60 + secondsPart)
}

function parseDotSeparatedTimestampToSeconds(value: string) {
  const match = value.trim().match(/^(\d{1,3})\.(\d{1,2})\.(\d{1,3})$/)
  if (!match) {
    return null
  }

  const minutes = Number.parseInt(match[1], 10)
  const seconds = Number.parseInt(match[2], 10)
  const fraction = Number.parseFloat(`0.${match[3]}`)

  if (![minutes, seconds, fraction].every(Number.isFinite) || seconds >= 60) {
    return null
  }

  return Math.max(0, minutes * 60 + seconds + fraction)
}

export function stripTimestampMarkers(text: string) {
  return text
    .replace(BRACKETED_TIMESTAMP_PATTERN, '$1')
    .replace(BARE_TIMESTAMP_PATTERN, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function extractTimestampedSegments(text: string) {
  const lines = text.split(/\r?\n/)
  const segments: TranscriptSegment[] = []
  let currentSegment: TranscriptSegment | null = null

  for (const line of lines) {
    const match = line.match(TIMESTAMP_LINE_PATTERN)
    const timestampSeconds = match ? parseTimestampToSeconds(match[1]) : null

    if (timestampSeconds !== null) {
      if (currentSegment && currentSegment.text.trim()) {
        segments.push({ ...currentSegment, text: stripTimestampMarkers(currentSegment.text) })
      }

      currentSegment = {
        start: timestampSeconds,
        text: stripTimestampMarkers(match?.[2] || '')
      }
      continue
    }

    if (currentSegment) {
      currentSegment.text = currentSegment.text
        ? `${currentSegment.text}\n${line.trim()}`
        : line.trim()
    }
  }

  if (currentSegment && currentSegment.text.trim()) {
    segments.push({ ...currentSegment, text: stripTimestampMarkers(currentSegment.text) })
  }

  return withSegmentEnds(segments.filter((segment) => segment.text.trim()))
}

export function normalizeTranscriptSegments(inputSegments?: TranscriptSegmentInput[] | null) {
  if (!inputSegments?.length) {
    return []
  }

  const segments = inputSegments
    .map((segment) => {
      if (!segment || typeof segment !== 'object') return null
      const rawStart = segment.start ?? segment.start_time ?? segment.startTime
      const rawEnd = segment.end ?? segment.end_time ?? segment.endTime
      const rawText = segment.text ?? segment.content ?? segment.transcription
      const start = toFiniteSeconds(rawStart)
      const end = toFiniteSeconds(rawEnd)
      const text = typeof rawText === 'string' ? stripTimestampMarkers(rawText) : ''

      if (start === null || !text.trim()) {
        return null
      }

      return {
        start,
        ...(end !== null ? { end } : {}),
        text: text.trim(),
        ...(Array.isArray(segment.words) ? { words: segment.words.flatMap((word) => {
          if (!word || typeof word.text !== 'string') return []
          const wordStart = toFiniteSeconds(word.start)
          const wordEnd = toFiniteSeconds(word.end)
          return wordStart !== null && wordEnd !== null && wordEnd > wordStart
            ? [{ text: word.text, start: wordStart, end: wordEnd }] : []
        }) } : {})
      }
    })
    .filter((segment): segment is TranscriptSegment => Boolean(segment))

  return withSegmentEnds(segments)
}

export function parseStructuredTranscriptText(text: string): ParsedStructuredTranscript | null {
  const cleanedValue = stripJsonFence(text)
  const candidates = getJsonObjectCandidates(text)

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (Array.isArray(parsed)) {
        const segments = normalizeTranscriptSegments(parsed)
        if (segments.length) {
          return {
            language: 'auto',
            text: segments.map((segment) => segment.text).join('\n\n'),
            segments
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        const payload = parsed as StructuredTranscriptPayload
        const segments = normalizeTranscriptSegments(Array.isArray(payload.segments) ? payload.segments : [])
        const plainText = getPlainTextValue(payload)
        const textFromSegments = segments.map((segment) => segment.text).join('\n\n')
        const language = typeof payload.language === 'string' && payload.language.trim()
          ? payload.language.trim()
          : undefined

        // Always choose the complete full text from segments if segments are present and longer
        const fullText = (segments.length > 0 && textFromSegments.length >= (plainText?.length || 0))
          ? textFromSegments
          : (plainText || textFromSegments)

        if (segments.length || fullText) {
          return {
            language,
            text: fullText,
            segments
          }
        }
      }
    } catch {
      // Try a looser parser below for model output that looks like JSON but is not valid JSON.
    }
  }

  const loosePayload = parseLooseStructuredTranscript(cleanedValue)
  if (!loosePayload) {
    return null
  }

  const segments = normalizeTranscriptSegments(loosePayload.segments)
  if (!segments.length && !loosePayload.text) {
    return null
  }

  const textFromSegments = segments.map((segment) => segment.text).join('\n\n')
  const plainText = (typeof loosePayload.text === 'string' && loosePayload.text) ? loosePayload.text : ''
  const fullText = (segments.length > 0 && textFromSegments.length >= plainText.length)
    ? textFromSegments
    : (plainText || textFromSegments)

  return {
    language: typeof loosePayload.language === 'string' ? loosePayload.language : undefined,
    text: fullText,
    segments
  }
}

/**
 * Formats transcript segments into a clean, well-punctuated, readable article with natural paragraphs.
 * Removes chopped line breaks, fixes punctuation spacing, and groups sentences naturally.
 */
export function formatCleanArticle(textOrSegments: string | TranscriptSegmentInput[] | null): string {
  if (!textOrSegments) return ''

  let segments: TranscriptSegment[] = []
  if (Array.isArray(textOrSegments)) {
    segments = normalizeTranscriptSegments(textOrSegments)
  } else if (typeof textOrSegments === 'string') {
    const structured = parseStructuredTranscriptText(textOrSegments)
    if (structured?.segments?.length) {
      segments = structured.segments
    } else {
      const extracted = extractTimestampedSegments(textOrSegments)
      if (extracted.length) {
        segments = extracted
      } else {
        return formatRawTextAsArticle(textOrSegments)
      }
    }
  }

  if (!segments.length) return ''

  const paragraphs: string[] = []
  let currentParagraphText = ''
  let wordCountInParagraph = 0
  let isNewSentence = true

  for (let i = 0; i < segments.length; i++) {
    let piece = (segments[i].text || '').trim()
    if (!piece) continue

    // Clean stray timestamps, leading bullets, and duplicate spaces
    piece = piece.replace(/^[\s•*-]+/, '').replace(/\s+/g, ' ').trim()

    // Capitalize if it's the start of a new sentence in Latin scripts
    if (isNewSentence && /^[a-z]/.test(piece)) {
      piece = piece.charAt(0).toUpperCase() + piece.slice(1)
    }

    if (!currentParagraphText) {
      currentParagraphText = piece
    } else {
      const lastChar = currentParagraphText.slice(-1)
      const nextChar = piece.charAt(0)

      if (/[.!?។。]/.test(lastChar)) {
        currentParagraphText += ' ' + piece
      } else if (/[,:;]/.test(lastChar) || /[,:;]/.test(nextChar)) {
        currentParagraphText += ' ' + piece
      } else {
        currentParagraphText += ' ' + piece
      }
    }

    wordCountInParagraph += countWords(piece)

    // Check if current piece ends with sentence punctuation
    const endsWithPunct = /[.!?។。]["')\]]?$/.test(piece)
    isNewSentence = endsWithPunct

    const nextSegment = segments[i + 1]
    const timeGap = nextSegment ? (nextSegment.start - (segments[i].end || segments[i].start)) : 0

    // Form a new paragraph if sentence ended and paragraph has sufficient length, or long pause
    if (
      (endsWithPunct && wordCountInParagraph >= 35) ||
      timeGap >= 3.0 ||
      wordCountInParagraph >= 70
    ) {
      let finalPara = currentParagraphText.trim()
      if (finalPara) {
        if (/[,;:\-]+$/.test(finalPara)) {
          finalPara = finalPara.replace(/[,;:\-]+$/, '.')
        } else if (!/[.!?។。…"')\]]$/.test(finalPara) && !/[\u1780-\u17FF\u4E00-\u9FFF]/.test(finalPara.slice(-5))) {
          finalPara += '.'
        }
      }
      paragraphs.push(finalPara)
      currentParagraphText = ''
      wordCountInParagraph = 0
      isNewSentence = true
    }
  }

  if (currentParagraphText.trim()) {
    let finalPara = currentParagraphText.trim()
    if (finalPara) {
      if (/[,;:\-]+$/.test(finalPara)) {
        finalPara = finalPara.replace(/[,;:\-]+$/, '.')
      } else if (!/[.!?។。…"')\]]$/.test(finalPara) && !/[\u1780-\u17FF\u4E00-\u9FFF]/.test(finalPara.slice(-5))) {
        finalPara += '.'
      }
    }
    paragraphs.push(finalPara)
  }

  return paragraphs.join('\n\n')
}

function formatRawTextAsArticle(raw: string): string {
  const cleaned = stripTimestampMarkers(raw)
    .replace(/```(?:json)?[\s\S]*?```/g, '')
    .trim()

  if (!cleaned || looksLikeJsonStructure(cleaned)) return ''

  const blocks = cleaned.split(/\n{2,}/)
  return blocks
    .map((b) => b.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n')
}

export function getPlainTranscriptText(text: string, segments?: TranscriptSegmentInput[] | null) {
  const normalizedSegments = normalizeTranscriptSegments(segments)
  if (normalizedSegments.length) {
    return formatCleanArticle(normalizedSegments)
  }

  const structuredTranscript = parseStructuredTranscriptText(text)
  if (structuredTranscript?.segments.length) {
    return formatCleanArticle(structuredTranscript.segments)
  }

  if (structuredTranscript?.text) {
    return formatCleanArticle(structuredTranscript.text)
  }

  // If the text looks like a JSON structure/fragment but yielded no speech text,
  // do not return the raw JSON syntax. Return empty string.
  if (looksLikeJsonStructure(text)) {
    return ''
  }

  return formatCleanArticle(text)
}

export function buildDisplaySegments(text: string, segments?: TranscriptSegmentInput[] | null, duration?: number | null) {
  const normalizedSegments = normalizeTranscriptSegments(segments)
  if (normalizedSegments.length) {
    return normalizedSegments
  }

  const structuredTranscript = parseStructuredTranscriptText(text)
  if (structuredTranscript?.segments.length) {
    return structuredTranscript.segments
  }

  const timestampedSegments = extractTimestampedSegments(text)
  if (timestampedSegments.length) {
    return timestampedSegments
  }

  // If text looks like raw JSON with no valid segments, do not create display segments from JSON syntax
  if (looksLikeJsonStructure(text)) {
    const plainText = getPlainTranscriptText(text)
    if (!plainText.trim()) {
      return []
    }
    const chunks = splitLongText(plainText)
    if (!chunks.length) return []
    const totalWords = Math.max(1, chunks.reduce((sum, chunk) => sum + countWords(chunk), 0))
    const estimatedTotalDuration =
      typeof duration === 'number' && Number.isFinite(duration) && duration > 0
        ? duration
        : Math.max(chunks.length * MIN_SEGMENT_SECONDS, totalWords / WORDS_PER_SECOND)

    let currentStart = 0
    const displaySegments = chunks.map((chunk) => {
      const segmentDuration = Math.max(
        MIN_SEGMENT_SECONDS,
        estimatedTotalDuration * (countWords(chunk) / totalWords)
      )
      const segment = {
        start: currentStart,
        end: currentStart + segmentDuration,
        text: chunk
      }
      currentStart += segmentDuration
      return segment
    })

    return withSegmentEnds(displaySegments)
  }

  const cleanText = stripTimestampMarkers(text)
  const chunks = splitLongText(cleanText)
  if (!chunks.length) {
    return []
  }

  const totalWords = Math.max(1, chunks.reduce((sum, chunk) => sum + countWords(chunk), 0))
  const estimatedTotalDuration =
    typeof duration === 'number' && Number.isFinite(duration) && duration > 0
      ? duration
      : Math.max(chunks.length * MIN_SEGMENT_SECONDS, totalWords / WORDS_PER_SECOND)

  let currentStart = 0
  const displaySegments = chunks.map((chunk) => {
    const segmentDuration = Math.max(
      MIN_SEGMENT_SECONDS,
      estimatedTotalDuration * (countWords(chunk) / totalWords)
    )
    const segment = {
      start: currentStart,
      end: currentStart + segmentDuration,
      text: chunk
    }
    currentStart += segmentDuration
    return segment
  })

  return withSegmentEnds(displaySegments)
}

/** Keep timing in the existing text column; plain-text consumers still use getPlainTranscriptText. */
export function serializeTranscriptForStorage(text: string, segments?: TranscriptSegment[] | null) {
  const cleanText = getPlainTranscriptText(text)
  const normalized = normalizeTranscriptSegments(segments)
  const segmentText = getPlainTranscriptText(normalized.map(segment => segment.text).join('\n\n'))
  const compact = (value: string) => value.replace(/\s+/gu, '')
  if (!normalized.length || compact(segmentText) !== compact(cleanText)) return cleanText
  return JSON.stringify({ text: cleanText, segments: normalized })
}

export function formatTimestamp(seconds: number) {
  const safeSeconds = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(safeSeconds / 3600)
  const minutes = Math.floor((safeSeconds % 3600) / 60)
  const remainingSeconds = safeSeconds % 60

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`
  }

  return `${minutes}:${String(remainingSeconds).padStart(2, '0')}`
}

export function formatSrtTimestamp(seconds: number) {
  const safeSeconds = Math.max(0, seconds)
  const hours = Math.floor(safeSeconds / 3600)
  const minutes = Math.floor((safeSeconds % 3600) / 60)
  const wholeSeconds = Math.floor(safeSeconds % 60)
  const milliseconds = Math.round((safeSeconds - Math.floor(safeSeconds)) * 1000)

  return [
    String(hours).padStart(2, '0'),
    String(minutes).padStart(2, '0'),
    String(wholeSeconds).padStart(2, '0')
  ].join(':') + `,${String(milliseconds).padStart(3, '0')}`
}

export function formatVttTimestamp(seconds: number) {
  return formatSrtTimestamp(seconds).replace(',', '.')
}

export type IncompletenessReport = {
  isIncomplete: boolean
  reason?: string
  coverageRatio?: number
  remainingSeconds?: number
  wordCount?: number
  maxSegmentEnd?: number
  isCountdownCutoff?: boolean
  isCliffhanger?: boolean
  isStartCutoff?: boolean
  isInternalGap?: boolean
  startOffset?: number
  gapStart?: number
  gapEnd?: number
}

/**
 * Validates whether a transcript is complete or was truncated/cut-off prematurely.
 * Detects:
 * - Countdown / sequential list truncation (e.g. #9 down to #2, missing final #1 / conclusion)
 * - Cliffhanger / mid-thought trailing punctuation (..., -, comma) or trailing conjunctions/prepositions
 * - Duration & coverage gaps (e.g. >18s missing on >=120s media, or severe <50% coverage)
 * - Abnormally low word count hooks (e.g. 1 introductory hook sentence on long media)
 */
export function checkTranscriptIncompleteness(
  text: string,
  segments?: TranscriptSegment[] | null,
  totalDuration: number = 0
): IncompletenessReport {
  if (!text || !text.trim()) {
    return { isIncomplete: true, reason: 'Empty transcript text' }
  }

  const cleanText = text.trim()
  if (cleanText === '[No spoken dialogue detected in media]') {
    return { isIncomplete: false }
  }

  const words = cleanText.split(/\s+/).filter(Boolean)
  const wordCount = countTranscriptWords(cleanText)

  const maxSegmentEnd = segments && segments.length > 0
    ? segments.reduce((max, s) => {
        const end = typeof s.end === 'number' && Number.isFinite(s.end) ? s.end : (typeof s.start === 'number' && Number.isFinite(s.start) ? s.start : 0)
        return Math.max(max, end)
      }, 0)
    : Math.max(1, Math.round(wordCount / 2.5))

  const coverageRatio = totalDuration > 0 ? (maxSegmentEnd / totalDuration) : 1
  const remainingSeconds = totalDuration > 0 ? Math.max(0, totalDuration - maxSegmentEnd) : 0

  // 1. Countdown / List Incompleteness Check (English & Khmer):
  // Detects if speech has a countdown (e.g. "Number 9", "Number 8" ... "Number 2" or "លេខ ៩" ... "លេខ ២")
  // but stops before reaching "Number 1" / "Number one" / "#1" / "លេខ ១" / "Top spot".
  const hasCountdownStart =
    /\b(?:number|no\.?|#)\s*(?:10|ten|9|nine|8|eight|7|seven|6|six|5|five|4|four|3|three|2|two)\b/i.test(cleanText) ||
    /(?:លេខ|ចំណាត់ថ្នាក់(?:លេខ)?)\s*(?:១០|៩|៨|៧|៦|៥|៤|៣|២|10|9|8|7|6|5|4|3|2)/.test(cleanText)

  const hasCountdownEnd =
    /\b(?:number|no\.?|#)\s*(?:1|one)\b/i.test(cleanText) ||
    /\b(?:top spot|first place|finally|grand prize|#\s*1)\b/i.test(cleanText) ||
    /(?:លេខ|ចំណាត់ថ្នាក់(?:លេខ)?)\s*(?:១|1)/.test(cleanText) ||
    /(?:កំពូល|ជ័យលាភី|ចុងក្រោយ|ចំណាត់ថ្នាក់កំពូល)/.test(cleanText)

  if (hasCountdownStart && !hasCountdownEnd && (totalDuration >= 25 || remainingSeconds > 8)) {
    return {
      isIncomplete: true,
      reason: `Countdown cut off before Number 1 (detected countdown entries but missing final #1 item; ~${Math.round(remainingSeconds)}s uncaptured)`,
      coverageRatio,
      remainingSeconds,
      wordCount,
      maxSegmentEnd,
      isCountdownCutoff: true
    }
  }

  // 2. Opening Hook / Delayed Start Check:
  // Detects if speech doesn't begin until >= 3.8s (e.g. model skipped opening hook over intro music/sound effects),
  // or begins with a dependent pronoun/conjunction ("Behind him...", "And then...", "So when...").
  const firstSegment = segments && segments.length > 0 ? segments[0] : null
  const firstSegmentStart = firstSegment
    ? (typeof firstSegment.start === 'number' && Number.isFinite(firstSegment.start) ? firstSegment.start : 0)
    : 0

  const beginsWithDependentPhrase =
    /^(?:behind\s+(?:him|her|them|it)|and\s+(?:then|so|if|when|these|those)|but\s+|so\s+(?:he|she|they|it|we)|then\s+|while\s+|because\s+|which\s+|where\s+|who\s+|whom\s+)\b/i.test(cleanText) ||
    /^(?:និង|ប៉ុន្តែ|ដូច្នេះ|បន្ទាប់មក|ខណៈ|ព្រោះ|ដែល)\b/.test(cleanText)

  const isLateStart =
    (firstSegmentStart >= 3.8 && (totalDuration >= 12 || beginsWithDependentPhrase)) ||
    (firstSegmentStart >= 2.2 && beginsWithDependentPhrase)

  if (isLateStart) {
    return {
      isIncomplete: true,
      reason: `Opening speech skipped: speech begins late at ${Math.round(firstSegmentStart * 10) / 10}s (0:00 - ${Math.round(firstSegmentStart)}s uncaptured)${beginsWithDependentPhrase ? ' with dependent clause' : ''}`,
      coverageRatio,
      remainingSeconds,
      wordCount,
      maxSegmentEnd,
      isStartCutoff: true,
      startOffset: firstSegmentStart
    }
  }

  // 3. Internal Gap / Dropped Dialogue Check:
  // Detects if a large gap (>= 7s) occurs inside the audio followed by an isolated 1-3 word fragment (e.g. 12s gap then "speeds.")
  if (segments && segments.length >= 2) {
    for (let i = 0; i < segments.length - 1; i++) {
      const segA = segments[i]
      const segB = segments[i + 1]
      const endA = typeof segA.end === 'number' && Number.isFinite(segA.end) ? segA.end : segA.start
      const startB = typeof segB.start === 'number' && Number.isFinite(segB.start) ? segB.start : 0
      const gap = startB - endA

      const wordsB = segB.text.trim().split(/\s+/).filter(Boolean)
      if (gap >= 6.5 && wordsB.length <= 3) {
        return {
          isIncomplete: true,
          reason: `Internal speech dropped: large ${Math.round(gap)}s gap (${Math.round(endA)}s - ${Math.round(startB)}s) followed by truncated fragment ("${segB.text.trim()}")`,
          coverageRatio: totalDuration > 0 ? endA / totalDuration : 1,
          remainingSeconds: totalDuration > 0 ? Math.max(0, totalDuration - endA) : 0,
          wordCount,
          maxSegmentEnd: endA, // Ignore trailing fragment so it doesn't give a false 100% coverage
          isInternalGap: true,
          gapStart: endA,
          gapEnd: startB
        }
      }
    }
  }

  // 4. Isolated Trailing Fragment Check:
  // Detects if transcript ends on an isolated 1-2 word fragment (e.g. "Speeds." or "Now, each.") after a substantial gap
  if (segments && segments.length >= 2) {
    const lastSeg = segments[segments.length - 1]
    const prevSeg = segments[segments.length - 2]
    const lastSegWords = lastSeg.text.trim().split(/\s+/).filter(Boolean)
    const prevEnd = typeof prevSeg.end === 'number' && Number.isFinite(prevSeg.end) ? prevSeg.end : prevSeg.start
    const lastStart = typeof lastSeg.start === 'number' && Number.isFinite(lastSeg.start) ? lastSeg.start : 0

    if (lastSegWords.length <= 2 && (lastStart - prevEnd) >= 4.0) {
      return {
        isIncomplete: true,
        reason: `Ending truncated: isolated trailing fragment ("${lastSeg.text.trim()}") after ${Math.round(lastStart - prevEnd)}s gap`,
        coverageRatio: totalDuration > 0 ? prevEnd / totalDuration : 1,
        remainingSeconds: totalDuration > 0 ? Math.max(0, totalDuration - prevEnd) : 0,
        wordCount,
        maxSegmentEnd: prevEnd,
        isCliffhanger: true
      }
    }
  }

  // 5. Dangling Mid-Sentence Cliffhanger Check:
  // IMPORTANT: Detects mid-sentence cuts with cliffhangers (..., comma, dash) or dangling grammar words
  // Viral TikTok videos may intentionally end with "..." for engagement, so we need context:
  // - Check if ending looks incomplete (punctuation/grammar cliffhanger)
  // - Only flag if there's EITHER:
  //   a) Substantial remaining audio (>3s) with poor coverage (<85%), OR
  //   b) Unknown duration (can't verify if intentional), OR  
  //   c) Very short remaining time (<1s) but CLEAR mid-sentence cut (no terminator + dangling word)

  const hasSentenceTerminator = /[.!?។៕]["')\]]?\s*$/.test(cleanText) && !/\.{2,}\s*$/.test(cleanText) && !/…\s*$/.test(cleanText)
  const endsWithPunctuationCliffhanger = /[,\-—–:]\s*$/s.test(cleanText) || /\.{2,}\s*$/s.test(cleanText) || /…\s*$/s.test(cleanText)

  // Strict dangling determiners/conjunctions that cannot end a complete sentence even with punctuation.
  // Common spoken endings like "do it with.", "where it is.", "made of." are valid when punctuated,
  // and are still caught by endsWithUnpunctuatedDanglingWord below when cut off without terminal punctuation.
  const endsWithStrictParticle = /\b(?:the|a|an|and|or|but|during|their|my|your|its|our)\s*[.!?]?$/i.test(cleanText)

  // Dangling words when NO valid sentence terminator (speech cut mid-thought before punctuation)
  const endsWithUnpunctuatedDanglingWord = !hasSentenceTerminator && (
    /\b(?:the|a|an|and|or|but|that|with|in|to|when|which|where|why|how|what|because|after|before|during|while|into|onto|of|for|at|by|from|as|so|than|about|like|such|each|every|all|some|any|no|other|another|both|this|these|those|who|whom|whose|if|whether|though|although|even|also|now|then|just|only|still|yet|can|could|will|would|shall|should|may|might|must|have|has|had|do|does|did|be|been|being|is|are|was|were|turn|turns|become|becomes|their|my|his|her|its|our|your|oriented|pointing|located|situated|designed|intended|meant|supposed|expected|going|coming|moving)\s*$/i.test(cleanText) ||
    /(?:និង|ឬ|ដែល|ជាមួយ|ក្នុង|ទៅ|ពេល|ព្រោះ|បន្ទាប់ពី|មុន|អំឡុង|ខណៈ|ចូល|នៃ|សម្រាប់|នៅ|ដោយ|ពី|ដូច|ដូចជា|គឺ|ជា|នីមួយៗ|រាល់|គ្រប់|ទាំងអស់|ទាំងនេះ|ទាំងនោះ|នេះ|នោះ|អ្នកណា|ឯណា|កាលណា|ហេតុអ្វី|យ៉ាងណា|បើ|ប្រសិន|ទោះ|អាច|នឹង|ត្រូវ|មាន|បាន|ធ្វើ)\s*$/.test(cleanText)
  )

  // Flag cliffhangers if ending looks incomplete AND meets one of these conditions:
  const hasCliffhangerEnd = endsWithPunctuationCliffhanger || endsWithStrictParticle || endsWithUnpunctuatedDanglingWord
  const isCliffhangerIncomplete =
    hasCliffhangerEnd &&
    (
      totalDuration === 0 ||  // Unknown duration - can't verify if intentional
      remainingSeconds > 1.5 ||  // >1.5s missing - likely incomplete
      (totalDuration >= 15 && coverageRatio < 0.85 && remainingSeconds > 0.5)  // Poor coverage on known duration
    )

  if (isCliffhangerIncomplete) {
    const lastWords = words.slice(-4).join(' ')
    return {
      isIncomplete: true,
      reason: `Sentence cut off mid-thought at ending ("...${lastWords}")${totalDuration > 0 ? ` with ~${Math.round(remainingSeconds)}s remaining (${(coverageRatio * 100).toFixed(0)}% coverage)` : ''}`,
      coverageRatio,
      remainingSeconds,
      wordCount,
      maxSegmentEnd,
      isCliffhanger: true
    }
  }

  const hasTimestampSegments = Boolean(segments && segments.length > 0)

  // 3. Duration & Audio Coverage Check:
  // RELAXED THRESHOLDS: TikTok/viral videos often have long music outros, intros, or dead space.
  // When timestamped segments are absent (plain-text Telegram path), maxSegmentEnd is only a rough
  // word-rate estimate, so only flag severe cut-offs (avoid discarding slow-paced Khmer speech).
  if (totalDuration >= 20) {
    const severeThreshold = hasTimestampSegments ? 0.40 : 0.22
    if (coverageRatio < severeThreshold) {
      return {
        isIncomplete: true,
        reason: `Severe cut-off: captured only ${(coverageRatio * 100).toFixed(0)}% of duration (${Math.round(maxSegmentEnd)}s / ${Math.round(totalDuration)}s)`,
        coverageRatio,
        remainingSeconds,
        wordCount,
        maxSegmentEnd
      }
    }

    if (hasTimestampSegments) {
      // Long media (>= 120s): more than 25 seconds missing at the end and < 85% coverage (RELAXED from 18s/92%)
      if (totalDuration >= 120 && remainingSeconds > 25 && coverageRatio < 0.85) {
        return {
          isIncomplete: true,
          reason: `Missing ending speech (~${Math.round(remainingSeconds)}s uncaptured at end of ${Math.round(totalDuration)}s video, coverage ${(coverageRatio * 100).toFixed(0)}%)`,
          coverageRatio,
          remainingSeconds,
          wordCount,
          maxSegmentEnd
        }
      }

      // Medium-long media (60s - 120s): more than 20 seconds missing at the end and < 75% coverage (RELAXED from 14s/85%)
      if (totalDuration >= 60 && totalDuration < 120 && remainingSeconds > 20 && coverageRatio < 0.75) {
        return {
          isIncomplete: true,
          reason: `Premature stop: ~${Math.round(remainingSeconds)}s uncaptured at end of ${Math.round(totalDuration)}s media`,
          coverageRatio,
          remainingSeconds,
          wordCount,
          maxSegmentEnd
        }
      }

      // Short-medium media (25s - 60s): more than 15 seconds missing at the end and < 70% coverage (RELAXED from 10s/80%)
      if (totalDuration >= 25 && totalDuration < 60 && remainingSeconds > 15 && coverageRatio < 0.70) {
        return {
          isIncomplete: true,
          reason: `Premature stop: ~${Math.round(remainingSeconds)}s uncaptured at end of ${Math.round(totalDuration)}s media`,
          coverageRatio,
          remainingSeconds,
          wordCount,
          maxSegmentEnd
        }
      }
    }

    // Abnormally low word count with deficient coverage (e.g. stopped on opening hook)
    // RELAXED: Only flag if word count is EXTREMELY low AND coverage is terrible
    if (coverageRatio < 0.50 && ((totalDuration >= 25 && wordCount < 12) || (totalDuration >= 60 && wordCount < 20))) {
      return {
        isIncomplete: true,
        reason: `Abnormally low word count and coverage (${wordCount} words, ${(coverageRatio * 100).toFixed(0)}% coverage for ${Math.round(totalDuration)}s audio)`,
        coverageRatio,
        remainingSeconds,
        wordCount,
        maxSegmentEnd
      }
    }
  }

  return {
    isIncomplete: false,
    coverageRatio,
    remainingSeconds,
    wordCount,
    maxSegmentEnd
  }
}

/**
 * Intelligently merges continuation segments onto existing segments,
 * deduplicating any word overlap resulting from a cliffhanger context rewind.
 */
export function mergeContinuationSegments(
  existing: TranscriptSegment[],
  incoming: TranscriptSegment[],
  isCliffhanger: boolean = false
): TranscriptSegment[] {
  if (!incoming || incoming.length === 0) return existing
  if (!existing || existing.length === 0) return [...incoming]

  const lastExisting = existing[existing.length - 1]
  const firstIncoming = incoming[0]

  const existingWords = lastExisting.text.trim().split(/\s+/).filter(Boolean)
  const incomingWords = firstIncoming.text.trim().split(/\s+/).filter(Boolean)

  const normalizeWord = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

  // Find longest suffix of existingWords matching prefix of incomingWords (up to 8 words)
  let maxOverlap = 0
  const maxCheck = Math.min(8, existingWords.length, incomingWords.length)
  for (let k = 1; k <= maxCheck; k++) {
    const existingSuffix = existingWords.slice(-k).map(normalizeWord).join(' ')
    const incomingPrefix = incomingWords.slice(0, k).map(normalizeWord).join(' ')
    if (existingSuffix && incomingPrefix && existingSuffix === incomingPrefix) {
      maxOverlap = k
    }
  }

  const result = [...existing]

  if (maxOverlap > 0) {
    // If incoming first segment is entirely subsumed by the overlap
    if (maxOverlap >= incomingWords.length) {
      const remainingIncoming = incoming.slice(1)
      return remainingIncoming.length > 0
        ? mergeContinuationSegments(result, remainingIncoming, isCliffhanger)
        : result
    }

    // If existing last segment was entirely the overlap (e.g. ended with a tiny dangling fragment like "Now, each")
    if (maxOverlap >= existingWords.length && isCliffhanger) {
      result[result.length - 1] = {
        start: lastExisting.start,
        end: firstIncoming.end ?? Math.max(lastExisting.end || 0, firstIncoming.start + 3),
        text: firstIncoming.text.trim()
      }
      result.push(...incoming.slice(1))
      return result
    }

    // Otherwise, strip the overlapping words from the start of firstIncoming.text
    result[result.length - 1] = {
      ...lastExisting,
      text: lastExisting.text.replace(/\s*[.…\-—–]+\s*$/, '').trim()
    }

    const strippedIncomingWords = incomingWords.slice(maxOverlap)
    const newFirstSegment: TranscriptSegment = {
      start: Math.max(lastExisting.end || lastExisting.start, firstIncoming.start),
      ...(firstIncoming.end ? { end: firstIncoming.end } : {}),
      text: strippedIncomingWords.join(' ')
    }

    result.push(newFirstSegment, ...incoming.slice(1))
    return result
  }

  // If no word overlap found, but isCliffhanger and lastExisting ended with ellipsis/dangling dashes, clean them up
  if (isCliffhanger && /\s*[.…\-—–]+\s*$/.test(lastExisting.text)) {
    result[result.length - 1] = {
      ...lastExisting,
      text: lastExisting.text.replace(/\s*[.…\-—–]+\s*$/, '').trim()
    }
  }

  result.push(...incoming)
  return result
}

