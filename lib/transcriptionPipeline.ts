import { createHash } from 'node:crypto'
import { extractSpeechAudio, splitAudioIntoChunks } from '@/lib/audio'
import { prisma } from '@/lib/prisma'
import {
  deleteGeminiFile,
  GEMINI_FILE_STATE_ACTIVE,
  GEMINI_FILE_STATE_FAILED,
  getGeminiFile,
  streamGeminiTranscript,
  uploadGeminiFile,
  verifyKhmerSegmentsWithAudio
} from '@/lib/gemini'
import {
  checkTranscriptIncompleteness,
  cleanKhmerText,
  extractTimestampedSegments,
  getPlainTranscriptText,
  hasKhmerScript,
  mergeContinuationSegments,
  normalizeKhmerSpacing,
  normalizeTranscriptSegments,
  parseStructuredTranscriptText,
  parseTimestampToSeconds,
  type KhmerReplacementRule,
  type TranscriptSegment
} from '@/lib/transcript'
import { isUserAdmin } from '@/lib/auth'
import {
  getKhmerPreferences,
  mergeKhmerReplacements,
  mergeKhmerVocabulary,
  resolveKhmerPrefsScope,
  type AccuracyMode
} from '@/lib/khmerPreferences'
import { getConfiguredModels } from '@/lib/geminiConfig'
import { geminiKeyFingerprint, readUploadToken } from '@/lib/uploadSession'
import { MAX_INLINE_UPLOAD_BYTES } from '@/lib/uploadLimits'
import { assertTranscriptionEnabled, getOperationsSettings, SafeModeError } from '@/lib/operations'
import type { EngineProgressEvent } from '@/lib/transcriptionActivity'
import {
  getOptimalModelOrder,
  recordModelSuccess,
  recordModelFailure,
  getOptimalKeyOrder,
  recordKeySuccess,
  recordKeyFailure,
  getNextRoundRobinKeyIndex
} from '@/lib/fleet'

export const MODEL_NAME = getConfiguredModels()[0]
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

// Audio at or below this size is sent inline in the transcribe request.
// Video files or audio larger than 8MB always use the Files API (supports up to 2GB).
const INLINE_AUDIO_LIMIT_BYTES = 8 * 1024 * 1024

// Recordings longer than this are split into parallel chunks so long media
// finishes far faster than transcribing it in one sequential pass and ensures
// full verbatim transcription without model token truncation.
const CHUNK_THRESHOLD_SECONDS = 150
const CHUNK_DURATION_SECONDS = 120
const MAX_PARALLEL_CHUNKS = 3

export type TranscribeOptions = {
  customVocabulary?: string[]
  replacements?: KhmerReplacementRule[]
  speakerDiarization?: boolean
  languagePreference?: 'auto' | 'khmer' | 'english' | 'bilingual'
  accuracyMode?: AccuracyMode
  khmerVerifyPass?: boolean
  audioClarityFilter?: boolean
  highSensitivity?: boolean
}

export type TranscriptResultPayload = {
  text: string
  segments: TranscriptSegment[]
  language: string
  duration: number
  source: string
  model?: string
  keyIndex?: number
  latencyMs?: number
  cacheId?: string
}

type MediaInput = {
  buffer?: Buffer
  fileUri?: string
  mimeType: string
  displayName: string
  sourceName: string
  durationSeconds?: number
  keyIndex?: number
  options?: TranscribeOptions
}

type GeminiTranscriptPayload = {
  text?: unknown
  transcript?: unknown
  language?: unknown
  segments?: Array<{
    start?: unknown
    end?: unknown
    text?: unknown
  }>
}

const MIME_TYPE_BY_EXTENSION: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  webm: 'video/webm',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska'
}

function normalizeMimeType(value?: string | null) {
  return value?.split(';')[0]?.trim().toLowerCase() || ''
}

function isSupportedMimeType(mimeType: string) {
  return mimeType.startsWith('audio/') || mimeType.startsWith('video/')
}

function inferMimeTypeFromName(name: string) {
  const extension = name.split('.').pop()?.toLowerCase() || ''
  return MIME_TYPE_BY_EXTENSION[extension] || ''
}

function sanitizeFileName(value: string, fallback: string) {
  const sanitizedValue = value
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  return sanitizedValue || fallback
}

function parseDurationSeconds(durationText?: string) {
  if (!durationText) return 0

  const numericValue = Number.parseFloat(durationText.replace(/s$/i, ''))
  return Number.isFinite(numericValue) ? numericValue : 0
}

// Scans partial/streaming transcript JSON for the highest "end" timestamp seen
// so far. Combined with the total media duration this yields real progress.
function extractLatestEndSeconds(text: string) {
  let latest = 0
  const pattern = /"(?:end|end_time|endTime)"\s*:\s*(?:"([^"]+)"|([0-9.:]+))/g
  let match: RegExpExecArray | null

  while ((match = pattern.exec(text)) !== null) {
    const raw = match[1] || match[2]
    if (!raw) continue
    let value = 0
    if (raw.includes(':')) {
      const parsed = parseTimestampToSeconds(raw)
      if (parsed !== null) value = parsed
    } else {
      value = Number(raw)
    }
    if (Number.isFinite(value) && value > latest) {
      latest = value
    }
  }

  return latest
}

function parseGeminiTranscriptResponse(responseText: string) {
  const structured = parseStructuredTranscriptText(responseText)

  if (structured) {
    const segments = structured.segments.map((s) => ({ ...s, text: normalizeKhmerSpacing(s.text) }))
    const text = normalizeKhmerSpacing(structured.text || getPlainTranscriptText('', segments))
    const language = structured.language || 'auto'
    return { text, language, segments }
  }

  const segments = extractTimestampedSegments(responseText).map((s) => ({
    ...s,
    text: normalizeKhmerSpacing(s.text)
  }))

  return {
    text: normalizeKhmerSpacing(getPlainTranscriptText(responseText, segments)),
    language: 'auto',
    segments
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseWavDuration(buffer: Buffer): number {
  if (!buffer || buffer.length < 44) return 0
  try {
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return 0
    const byteRate = buffer.readUInt32LE(28)
    const dataSize = buffer.readUInt32LE(40)
    if (byteRate > 0 && dataSize > 0) {
      const sec = dataSize / byteRate
      return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 10) / 10 : 0
    }
  } catch {}
  return 0
}

class ExpiredUploadError extends Error {
  constructor() {
    super('Invalid or expired upload session. Please upload the file again.')
  }
}

async function getMediaInputFromRequest(req: Request, userId: string, keys: string[]): Promise<MediaInput> {
  const contentType = req.headers.get('content-type') || ''

  if (contentType.includes('application/json')) {
    const body = await req.json()
    if (body?.uploadToken) {
      const upload = readUploadToken(body.uploadToken, userId)
      if (!upload || upload.purpose !== 'transcription' || !isSupportedMimeType(upload.mimeType)) {
        throw new ExpiredUploadError()
      }
      const keyIndex = keys.findIndex((key) => geminiKeyFingerprint(key) === upload.keyFingerprint)
      if (keyIndex < 0) throw new ExpiredUploadError()

      return {
        fileUri: upload.fileName,
        mimeType: upload.mimeType,
        displayName: upload.displayName,
        sourceName: upload.displayName,
        durationSeconds: typeof body.duration === 'number' && Number.isFinite(body.duration) && body.duration > 0
          ? body.duration
          : 0,
        keyIndex,
        options: body.options
      }
    }

    if (body?.fileUri) throw new Error('Invalid upload session. Please upload the file again.')

    if (body?.url) {
      throw new Error('Link transcription is disabled. Please upload an audio or video file directly.')
    }

    throw new Error('No media file provided.')
  }

  const formData = await req.formData()
  const fileValue = formData.get('file')
  const file = fileValue instanceof File ? fileValue : null
  const urlValue = typeof formData.get('url') === 'string' ? String(formData.get('url')).trim() : ''

  if (urlValue) {
    throw new Error('Link transcription is disabled. Please upload an audio or video file directly.')
  }

  let options: TranscribeOptions | undefined
  const optionsRaw = formData.get('options')
  if (typeof optionsRaw === 'string' && optionsRaw.trim()) {
    try {
      options = JSON.parse(optionsRaw)
    } catch {}
  }

  const keyIndexHeader = req.headers.get('x-key-index')
  const keyIndexForm = formData.get('keyIndex')
  const parsedKeyIndex = keyIndexHeader !== null ? Number(keyIndexHeader) : (keyIndexForm !== null ? Number(keyIndexForm) : undefined)
  const keyIndex = typeof parsedKeyIndex === 'number' && Number.isFinite(parsedKeyIndex) ? parsedKeyIndex : undefined

  const durationHeader = req.headers.get('x-duration')
  const durationForm = formData.get('duration')
  const rawDuration = durationHeader !== null ? Number(durationHeader) : (durationForm !== null ? Number(durationForm) : undefined)
  const clientDuration = typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : undefined

  if (file && file.size > 0) {
    const fileName = 'name' in file && typeof file.name === 'string' ? file.name : 'uploaded-media'
    const mimeType = normalizeMimeType(file.type) || inferMimeTypeFromName(fileName)

    if (!isSupportedMimeType(mimeType)) {
      throw new Error('Only audio and video files are supported.')
    }

    if (file.size > MAX_INLINE_UPLOAD_BYTES) {
      throw new Error(`Local uploads are limited to ${Math.round(MAX_INLINE_UPLOAD_BYTES / 1024 / 1024)}MB.`)
    }

    const buffer = Buffer.from(await file.arrayBuffer())
    let durationSeconds = clientDuration
    if (!durationSeconds && (mimeType === 'audio/wav' || mimeType === 'audio/x-wav')) {
      durationSeconds = parseWavDuration(buffer)
    }

    return {
      buffer,
      mimeType,
      displayName: fileName,
      sourceName: fileName,
      durationSeconds: durationSeconds || 0,
      options,
      keyIndex
    }
  }

  throw new Error('Please select an audio or video file to transcribe.')
}

function isRateLimitError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /429|resource_exhausted|resource exhausted|rate limit|quota/i.test(message)
}

// A model that this account/key can't use (e.g. "no longer available to new
// users", not found). We skip to the next model when this happens.
function isModelUnavailableError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /404|not found|no longer available|not available|does not exist|not supported|user location|failed_precondition|unexpected model name format|invalid argument|400\b/i.test(message)
}

function isServiceUnavailableError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /503|service unavailable|high demand|overloaded/i.test(message)
}

// Should we move on to the next model/key? True for rate limits, high demand 503s,
// and for models this key simply cannot use.
function shouldRotate(error: unknown) {
  return isRateLimitError(error) || isModelUnavailableError(error) || isServiceUnavailableError(error)
}

function isRetryableGeminiError(error: unknown) {
  // Rate-limit (429) errors are intentionally NOT retried here on the same model - they
  // bubble up immediately to model/key rotation in 0ms.
  if (isRateLimitError(error) || isModelUnavailableError(error)) {
    return false
  }
  const message = error instanceof Error ? error.message : String(error)
  // 503 high demand spikes on Google are usually momentary (<1s). Retrying once with 500ms backoff
  // absorbs transient glitches instantly before resorting to model failover.
  return /503|service unavailable|high demand|network error|timed out|socket hang up|econnreset|econnrefused|enotfound|eai_again|etimedout/i.test(message)
}

async function withGeminiRetry<T>(operation: () => Promise<T>, label: string) {
  const maxAttempts = 2
  let lastError: unknown

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      lastError = error

      if (attempt === maxAttempts || !isRetryableGeminiError(error)) {
        throw error
      }

      const backoffMs = attempt * 500
      console.warn(`Gemini ${label} transient network retry #${attempt} in ${backoffMs}ms...`, error)
      await sleep(backoffMs)
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`Gemini ${label} failed.`)
}

async function waitForUploadedFile(apiKey: string, fileName: string) {
  const maxAttempts = 35

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const mediaFile = await getGeminiFile(apiKey, fileName)
      if (mediaFile.state === GEMINI_FILE_STATE_ACTIVE) {
        return mediaFile
      }

      if (mediaFile.state === GEMINI_FILE_STATE_FAILED) {
        const remoteError = mediaFile.error?.message || 'Gemini failed to process the media file.'
        throw new Error(remoteError)
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      const isTransientPropagation = /permission to access the file|does not exist|403|404|not found/i.test(errMsg)
      // Newly finalized uploads on Google's Files API can take 1-3 seconds to synchronize permissions
      // across Google Cloud regional frontends. Allow brief propagation retry before aborting.
      if (isTransientPropagation && attempt <= 5) {
        console.warn(`[waitForUploadedFile] Initial propagation sync for ${fileName} (attempt ${attempt}/${maxAttempts}): ${errMsg.slice(0, 80)}. Retrying in 1.2s...`)
      } else if (!isTransientPropagation || attempt >= maxAttempts) {
        throw err
      }
    }

    const waitTime = attempt < 4 ? 1200 : 2000
    await sleep(waitTime)
  }

  throw new Error('Timed out while preparing media for transcription.')
}

const BASE_TRANSCRIPTION_PROMPT = [
  'You are an expert multilingual audio transcription AI specialized in automatic language detection (Khmer / ភាសាខ្មែរ, English, and bilingual speech) and noisy audio extraction.',
  'Listen carefully to the entire media from the very beginning (0:00) to the absolute end.',
  '1. CRITICAL OPENING (0:00 - 0:05) FIRST SENTENCE ACCURACY: You MUST begin transcribing from the absolute first fraction of a second (0:00.0). Social media and viral videos (TikTok, Snaptik, Reels, Shorts) frequently begin immediately with an opening spoken hook or fast introductory narration right from 0:00, often accompanied by loud intro music, sound effects, or beats. You MUST NOT skip, drop, or delay transcribing the opening words or first sentence. Transcribe all spoken words right from 0:00 verbatim as your first segment.',
  '2. AUTOMATIC LANGUAGE DETECTION: Automatically detect the spoken language. If the audio is in Khmer, set language to "Khmer". If in English, set language to "English". If bilingual mixed speech, set language to "Khmer / English".',
  '3. VERBATIM SPEECH ACCURACY & KHMER ORTHOGRAPHY: Transcribe every spoken word accurately in standard native script (Chuon Nath / standard modern Khmer orthography). Pay close attention to Khmer consonants, subscripts (ជើង), vowels, and phonetic homophones so words match the real spoken meaning (e.g. distinguish អ្នក vs នាក់, វាកំពុង vs វាំពុង, រារាំង vs ជារាំង, បន្លឺ vs បើលឺ, ឦសាន vs អេសាន, អប្បបរមា vs អបបរមា, ព្រលឹម vs ប្រលឹម, សង់ទីម៉ែត្រ vs សីទីម៉ែត្រ). Never produce invalid doubled subscripts. For Khmer speech, output natural Khmer script (អក្សរខ្មែរ) WITHOUT spaces between every individual word—join words continuously within phrases (e.g. "ធ្លាប់ឃើញវីដេអូទឹកសមុទ្រ" instead of "ធ្លាប់ ឃើញ វីដេអូ ទឹក សមុទ្រ"), using spaces only at natural clause/phrase breaks, after sentence punctuation (។), and around English words or numbers. Attach punctuation (។, ៗ, ?, !) directly with no space before it. For English speech, output English.',
  '4. HIGH-SENSITIVITY ACOUSTIC EXTRACTION: Listen with maximum sensitivity to all audio channels. Even if the voice is quiet, muffled, whispered, speaking fast, singing, chanting, talking over an intro, or partially masked by background music, sound effects, beats, or ambient noise, you MUST detect and transcribe all spoken words verbatim.',
  '5. COMPLETE RECORDING CONTINUITY & VIRAL VIDEO HOOKS: Transcribe the entire duration verbatim from start to finish without stopping. Viral social media videos frequently begin with a 1-sentence opening hook, followed by a dramatic sound effect, laugh track, musical break, or scene transition, after which the narration continues. You MUST NOT STOP after the opening hook sentence. Keep listening past all pauses, music stingers, and sound effects all the way to the absolute end of the media.',
  '6. COMPILATIONS, COUNTDOWNS & MULTI-SCENE CONTINUITY: For countdowns and list videos (e.g. "Number 10" or "Number 9" down to "Number 1"), you MUST transcribe every single entry all the way through the final #1 reveal and outro conclusion. Never stop early at an intermediate number like #2 or #3. There are often 5-15 second transition pauses, action clips, or music between list numbers; continue listening past any pauses and transcribe all speech to the absolute end of the media.',
  '7. MULTI-ITEM COMMENTARY & ANIMAL / MEME COMPILATIONS: Videos showcasing multiple examples, animals, people, or stories often pause for dramatic effect or laughter after each item setup (e.g., "they turn into..."). Never stop transcribing when one item pauses or ends mid-thought. Spoken narration continues for all subsequent items and punchlines throughout the full video. Continue transcribing every single item until the recording ends completely.',
  '8. CLEAN PARAGRAPH STRUCTURE: Organize the output text into clean, readable paragraphs separated by blank lines (\\n\\n). Group coherent sentences or thoughts together (every 2-4 sentences per paragraph) instead of outputting one long continuous unbroken wall of text.',
  '9. NUMERIC SECONDS TIMESTAMPS: Every start and end timestamp in "segments" must be a raw number in seconds (e.g. 0.0, 4.5, 38.2, 145.6). Do NOT use formatted colon strings like "2:30".',
  '10. QUOTATION MARKS: Inside transcript text strings, use single quotes (\'quote\') or properly escaped quotes (\\"quote\\") for spoken dialogue so that JSON formatting is strictly valid.',
  'Format strictly as valid JSON with raw UTF-8 Unicode characters directly (never \\uXXXX escape sequences) using this exact shape:',
  '{"language":"Khmer","text":"Full continuous transcript text here","segments":[{"start":0.0,"end":4.5,"text":"phrase"}]}',
  'Ensure "text" contains the complete continuous transcript, and "segments" contains all timestamped phrases.',
  'Only return empty segments if the audio is 100% complete dead silence or pure instrumental music with absolutely zero human vocal sounds or words.'
].join(' ')

function buildTranscriptionPrompt(options?: TranscribeOptions): string {
  if (!options) return BASE_TRANSCRIPTION_PROMPT

  const customVocab = options.customVocabulary?.map((v) => v.trim()).filter(Boolean) || []
  const diarization = Boolean(options.speakerDiarization)
  const langPref = options.languagePreference || 'auto'

  let langInstruction = '2. AUTOMATIC LANGUAGE DETECTION: Automatically detect the spoken language. If the audio is in Khmer, set language to "Khmer". If in English, set language to "English". If bilingual mixed speech, set language to "Khmer / English".'
  if (langPref === 'khmer') {
    langInstruction = '2. LANGUAGE REQUIREMENT: The spoken audio is in Khmer (ភាសាខ្មែរ). Transcribe strictly in natural Khmer script (អក្សរខ្មែរ) without spaces between every individual word—join words continuously within phrases and use spaces only at clause breaks or after ។. Set language to "Khmer".'
  } else if (langPref === 'english') {
    langInstruction = '2. LANGUAGE REQUIREMENT: The spoken audio is in English. Transcribe strictly in English with proper punctuation, grammar, and capitalization. Set language to "English".'
  } else if (langPref === 'bilingual') {
    langInstruction = '2. LANGUAGE REQUIREMENT: The spoken audio contains bilingual Khmer and English mixed speech (code-switching). Transcribe Khmer portions in Khmer script (អក្សរខ្មែរ) and English speech/loanwords in English script. Set language to "Khmer / English".'
  }

  const promptParts = [
    'You are an expert multilingual audio transcription AI specialized in automatic language detection (Khmer / ភាសាខ្មែរ, English, and bilingual speech) and noisy audio extraction.',
    'Listen carefully to the entire media from the very beginning (0:00) to the absolute end.',
    '1. CRITICAL OPENING (0:00 - 0:05) FIRST SENTENCE ACCURACY: You MUST begin transcribing from the absolute first fraction of a second (0:00.0). Social media and viral videos (TikTok, Snaptik, Reels, Shorts) frequently begin immediately with an opening spoken hook or fast introductory narration right from 0:00, often accompanied by loud intro music, sound effects, or beats. You MUST NOT skip, drop, or delay transcribing the opening words or first sentence. Transcribe all spoken words right from 0:00 verbatim as your first segment.',
    langInstruction,
    '3. VERBATIM SPEECH ACCURACY & KHMER ORTHOGRAPHY: Transcribe every spoken word accurately in standard native script (Chuon Nath / standard modern Khmer orthography). Pay close attention to Khmer consonants, subscripts (ជើង), vowels, and phonetic homophones so words match the real spoken meaning (e.g. distinguish អ្នក vs នាក់, វាកំពុង vs វាំពុង, រារាំង vs ជារាំង, បន្លឺ vs បើលឺ, ឦសាន vs អេសាន, អប្បបរមា vs អបបរមា, ព្រលឹម vs ប្រលឹម, សង់ទីម៉ែត្រ vs សីទីម៉ែត្រ). Never produce invalid doubled subscripts. For Khmer speech, output natural Khmer script (អក្សរខ្មែរ) WITHOUT spaces between every individual word—join words continuously within phrases (e.g. "ធ្លាប់ឃើញវីដេអូទឹកសមុទ្រ" instead of "ធ្លាប់ ឃើញ វីដេអូ ទឹក សមុទ្រ"), using spaces only at natural clause/phrase breaks, after sentence punctuation (។), and around English words or numbers. Attach punctuation (។, ៗ, ?, !) directly with no space before it. For English speech, output English.',
    '4. HIGH-SENSITIVITY ACOUSTIC EXTRACTION: Listen with maximum sensitivity to all audio channels. Even if the voice is quiet, muffled, whispered, speaking fast, singing, chanting, talking over an intro, or partially masked by background music, sound effects, beats, or ambient noise, you MUST detect and transcribe all spoken words verbatim.',
    '5. COMPLETE RECORDING CONTINUITY & VIRAL VIDEO HOOKS: Transcribe the entire duration verbatim from start to finish without stopping. Viral social media videos frequently begin with a 1-sentence opening hook, followed by a dramatic sound effect, laugh track, musical break, or scene transition, after which the narration continues. You MUST NOT STOP after the opening hook sentence. Keep listening past all pauses, music stingers, and sound effects all the way to the absolute end of the media.',
    '6. COMPILATIONS, COUNTDOWNS & MULTI-SCENE CONTINUITY: For countdowns and list videos (e.g. "Number 10" or "Number 9" down to "Number 1"), you MUST transcribe every single entry all the way through the final #1 reveal and outro conclusion. Never stop early at an intermediate number like #2 or #3. There are often 5-15 second transition pauses, action clips, or music between list numbers; continue listening past any pauses and transcribe all speech to the absolute end of the media.',
    '7. MULTI-ITEM COMMENTARY & ANIMAL / MEME COMPILATIONS: Videos showcasing multiple examples, animals, people, or stories often pause for dramatic effect or laughter after each item setup (e.g., "they turn into..."). Never stop transcribing when one item pauses or ends mid-thought. Spoken narration continues for all subsequent items and punchlines throughout the full video. Continue transcribing every single item until the recording ends completely.',
    '8. CLEAN PARAGRAPH STRUCTURE: Organize the output text into clean, readable paragraphs separated by blank lines (\\n\\n). Group coherent sentences or thoughts together (every 2-4 sentences per paragraph) instead of outputting one long continuous unbroken wall of text.',
    '9. NUMERIC SECONDS TIMESTAMPS: Every start and end timestamp in "segments" must be a raw number in seconds (e.g. 0.0, 4.5, 38.2, 145.6). Do NOT use formatted colon strings like "2:30".'
  ]

  if (diarization) {
    promptParts.push(
      '10. SPEAKER DIARIZATION: Identify and differentiate distinct speakers across the audio. Prefix each speaker turn or dialogue with speaker labels (e.g., "Speaker 1: ...", "Speaker 2: ..."). Maintain consistent speaker tags across consecutive segments.'
    )
  }

  if (customVocab.length > 0) {
    promptParts.push(
      `11. DOMAIN VOCABULARY & KEYWORD HINTS: Pay special attention to the following specific proper nouns, technical terms, and keywords: ${customVocab.map((v) => `"${v}"`).join(', ')}. Whenever words sounding like or referring to these terms are spoken, transcribe them with these exact spellings.`
    )
  }

  if (options.highSensitivity) {
    promptParts.push(
      '12. MAXIMUM AUDIO SENSITIVITY ACTIVE: The recording contains quiet dialogue, whispering, lyrics, or speech over background music/beats. Boost vocal channel detection and transcribe all audible utterances verbatim without omitting any words.'
    )
  }

  promptParts.push(
    '12. QUOTATION MARKS: Inside transcript text strings, use single quotes (\'quote\') or properly escaped quotes (\\"quote\\") for spoken dialogue so that JSON formatting is strictly valid.',
    'Format strictly as valid JSON with raw UTF-8 Unicode characters directly (never \\uXXXX escape sequences) using this exact shape:',
    '{"language":"Khmer","text":"Full continuous transcript text here","segments":[{"start":0.0,"end":4.5,"text":"phrase"}]}',
    'Ensure "text" contains the complete continuous transcript, and "segments" contains all timestamped phrases.',
    'Only return empty segments if the audio is 100% complete dead silence or pure instrumental music with absolutely zero human vocal sounds or words.'
  )

  return promptParts.join(' ')
}

const TRANSCRIPTION_PROMPT = BASE_TRANSCRIPTION_PROMPT

export type ProgressEvent =
  | { type: 'status'; phase: 'uploading' | 'processing'; duration?: number; message?: string }
  | EngineProgressEvent
  | { type: 'result' } & TranscriptResultPayload
  | { type: 'error'; error: string; code?: 'UPLOAD_EXPIRED' }

export function classifyTranscriptionError(error: unknown) {
  if (error instanceof SafeModeError) return { message: error.message, status: 503 }
  if (error instanceof ExpiredUploadError) return { message: error.message, status: 400, code: 'UPLOAD_EXPIRED' as const }
  const message = error instanceof Error ? error.message : 'Failed to transcribe media.'
  let status = 500

  if (/no file|no media|valid media url|http and https|supported|limited|upload session|link must point|unable to fetch|unable to extract|timed out|not allowed|resolves to a web page|returned .* not an audio or video file/i.test(message)) {
    status = 400
  } else if (/429|resource_exhausted|resource exhausted|rate limit|quota/i.test(message)) {
    return {
      message: 'Rate limit reached on the free Gemini tier. Wait a minute and try again, or transcribe fewer files at once.',
      status: 429
    }
  } else if (/503|service unavailable|high demand/i.test(message)) {
    status = 503
  }

  return { message, status }
}

// Self-Healing Fleet Model Order:
// Dynamically orders models so that fast, healthy models are prioritized.
// Quarantines models experiencing 503 high demand or 429 rate limits until their cooldown passes.
async function getGeminiModels(durationSeconds?: number, preferAccuracy = false): Promise<string[]> {
  const { model } = await getOperationsSettings()
  return model === 'auto' ? getOptimalModelOrder(durationSeconds, { preferAccuracy }) : [model]
}

function buildMockResult(): TranscriptResultPayload {
  const mockSegments = [
    {
      start: 0,
      end: 5.2,
      text: 'This is a mock transcription returned from the API route because an authentic Google Gemini API Key was not detected.'
    },
    {
      start: 5.2,
      end: 12.5,
      text: 'Add your actual GEMINI_API_KEY to your .env file to enable structural analysis and exact transcription of your audio or video input.'
    }
  ]
  return {
    text: mockSegments.map((segment) => segment.text).join('\n\n'),
    segments: normalizeTranscriptSegments(mockSegments),
    language: 'english',
    duration: 12.5,
    source: 'api'
  }
}

// Looks up a previously transcribed result for identical audio. Returns null on
// any error so a cache problem never blocks a transcription.
async function readTranscriptCache(userId: string, audioHash: string) {
  try {
    const cached = await prisma.transcriptCache.findFirst({
      where: { userId, audioHash, createdAt: { gt: new Date(Date.now() - CACHE_TTL_MS) } }
    })
    if (!cached) return null

    let segments: ReturnType<typeof normalizeTranscriptSegments> = []
    if (cached.segments) {
      try {
        segments = normalizeTranscriptSegments(JSON.parse(cached.segments))
      } catch {
        segments = []
      }
    }

    // Never serve a cached transcript if it is incomplete or cut off
    const cachedIncompleteness = checkTranscriptIncompleteness(cached.text, segments, cached.duration || 0)
    if (cachedIncompleteness.isIncomplete) {
      console.warn(`[TranscriptCache] Ignoring cached incomplete transcript: ${cachedIncompleteness.reason}`)
      return null
    }

    return {
      cacheId: cached.id,
      text: cached.text,
      segments,
      language: cached.language || 'auto',
      duration: cached.duration || 0
    }
  } catch (error) {
    console.warn('Transcript cache lookup failed:', error)
    return null
  }
}

async function writeTranscriptCache(userId: string, audioHash: string, result: TranscriptResultPayload) {
  // Never write incomplete or prematurely cut-off transcripts to cache!
  const incompleteness = checkTranscriptIncompleteness(result.text, result.segments, result.duration)
  if (incompleteness.isIncomplete) {
    console.warn(`[TranscriptCache] Skipping cache for incomplete transcript: ${incompleteness.reason}`)
    return
  }

  try {
    await prisma.transcriptCache.deleteMany({
      where: { createdAt: { lte: new Date(Date.now() - CACHE_TTL_MS) } }
    })
    const cached = await prisma.transcriptCache.upsert({
      where: { userId_audioHash: { userId, audioHash } },
      select: { id: true },
      update: {
        text: result.text,
        segments: JSON.stringify(result.segments),
        language: result.language,
        duration: result.duration
      },
      create: {
        userId,
        audioHash,
        text: result.text,
        segments: JSON.stringify(result.segments),
        language: result.language,
        duration: result.duration
      }
    })
    return cached.id
  } catch (error) {
    console.warn('Unable to store transcript in cache:', error)
  }
}

// Runs tasks with a bounded number in flight at once, preserving result order.
async function mapWithConcurrency<TInput, TResult>(
  items: TInput[],
  limit: number,
  worker: (item: TInput, index: number) => Promise<TResult>
): Promise<TResult[]> {
  const results = new Array<TResult>(items.length)
  let cursor = 0

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= items.length) break
      results[index] = await worker(items[index], index)
    }
  })

  await Promise.all(runners)
  return results
}

// Uploads the audio once with ONE API key, then tries each model in turn on that
// key, rotating to the next model when one is rate-limited / out of quota (no
// re-upload needed to switch models). Cleans up the uploaded file when done.
// Throws on failure so the caller can rotate to another key.
async function transcribeWithKey(
  apiKey: string,
  audioInput: { buffer?: Buffer; fileUri?: string; mimeType: string; displayName: string; durationSeconds?: number; keepUploadedFile?: boolean },
  sourceName: string,
  models: string[],
  emit: (event: ProgressEvent) => void,
  promptText: string = TRANSCRIPTION_PROMPT,
  keyIndex: number = 0,
  options?: TranscribeOptions
): Promise<TranscriptResultPayload> {
  let serverUploadedFileName = ''

  try {
    let mediaMimeType = audioInput.mimeType
    let fileUri = audioInput.fileUri
    let metadataDuration = 0

    if (fileUri) {
      const match = fileUri.match(/files\/[a-z0-9_-]+/i)
      const fileName = match ? match[0] : fileUri
      // Note: serverUploadedFileName is intentionally NOT set here.
      // This file was pre-uploaded by the client browser directly to Gemini Files API.
      // Deleting it inside finally on transient error would destroy the file and cause
      // permanent 403 "file may not exist" errors on retries!

      emit({ type: 'status', phase: 'processing' })
      const uploadedFile = await waitForUploadedFile(apiKey, fileName)
      mediaMimeType = uploadedFile.mimeType || mediaMimeType
      fileUri = uploadedFile.uri
      metadataDuration = parseDurationSeconds(uploadedFile.videoMetadata?.videoDuration)
    } else if (audioInput.buffer) {
      // Fast path: small audio goes inline in the request — no upload, no polling.
      // Video files and media over 8MB always use the Files API.
      const useInline =
        audioInput.buffer.byteLength <= INLINE_AUDIO_LIMIT_BYTES &&
        !audioInput.mimeType.startsWith('video/')

      if (!useInline) {
        emit({ type: 'status', phase: 'uploading' })

        const uploadResult = await withGeminiRetry(
          () =>
            uploadGeminiFile(apiKey, {
              buffer: audioInput.buffer!,
              mimeType: audioInput.mimeType,
              displayName: audioInput.displayName
            }),
          'upload'
        )
        serverUploadedFileName = uploadResult.file.name

        const uploadedFile = await waitForUploadedFile(apiKey, serverUploadedFileName)
        mediaMimeType = uploadedFile.mimeType
        fileUri = uploadedFile.uri
        metadataDuration = parseDurationSeconds(uploadedFile.videoMetadata?.videoDuration)
      }
    }

    let totalDuration = audioInput.durationSeconds || metadataDuration

    // Fallback: if duration is still 0 and we have a WAV buffer, parse directly from WAV header
    if (totalDuration <= 0 && audioInput.buffer && (mediaMimeType === 'audio/wav' || mediaMimeType === 'audio/x-wav')) {
      const wavDur = parseWavDuration(audioInput.buffer)
      if (wavDur > 0) {
        totalDuration = wavDur
      }
    }

    // If total duration is unknown, probe duration quickly
    if (totalDuration <= 0 && (fileUri || audioInput.buffer)) {
      for (const probeModel of models) {
        try {
          const probeRes = await streamGeminiTranscript(apiKey, {
            modelName: probeModel,
            prompt: 'What is the total duration of this audio file in seconds? Return strictly JSON: {"duration": 123.4}',
            mimeType: mediaMimeType,
            ...(fileUri ? { fileUri } : { inlineData: audioInput.buffer })
          })
          const match = probeRes.match(/"duration"\s*:\s*([0-9.]+)/i)
          if (match) {
            const val = Number(match[1])
            if (Number.isFinite(val) && val > 0) {
              totalDuration = val
              break
            }
          }
        } catch (probeErr) {
          console.warn(`Duration probe skipped for model ${probeModel}:`, probeErr)
        }
      }
    }

    emit({ type: 'status', phase: 'processing', duration: totalDuration })

    // For long media (>= 90s), re-order models using duration-aware fleet order so long-context models lead
    const preferAccuracy =
      options?.accuracyMode !== 'fast' ||
      options?.languagePreference === 'khmer' ||
      options?.languagePreference === 'bilingual'
    const activeModels = totalDuration >= 90 ? await getGeminiModels(totalDuration, preferAccuracy) : models

    let lastProgress = 0
    let lastError: unknown

    for (let modelIndex = 0; modelIndex < activeModels.length; modelIndex += 1) {
      const modelName = activeModels[modelIndex]
      const modelCallStart = Date.now()
      const roundedDuration = Math.round(totalDuration)
      const effectivePrompt = totalDuration > 0
        ? `${promptText} CRITICAL FULL-DURATION REQUIREMENT: Total recording duration is exactly ${roundedDuration} seconds. START FROM 0:00.0: Transcribe the very first words spoken at the beginning (0:00 - 0:05); do not skip opening words spoken over intro music or sound effects. Spoken dialogue occurs across the full recording. Viral social media clips (TikTok, Facebook, Reels) frequently feature dramatic mid-video sound effects (crashes, laughter, music stingers) and action pauses between scenes. You MUST continue listening past any mid-video sound effects or pauses all the way to ${roundedDuration}s. For compilations and countdowns (e.g., Number 10 down to Number 1), you MUST transcribe all entries completely all the way through the final #1 item and conclusion. Dialogue resumes after scene transitions. You MUST transcribe all spoken dialogue from 0.0s all the way to ${roundedDuration}s without stopping. Do NOT stop after introductory phrases, sound effects, or musical pauses.`
        : `${promptText} CRITICAL FULL-DURATION REQUIREMENT: START FROM 0:00.0: Transcribe the very first words spoken at the beginning (0:00 - 0:05). Listen attentively to the absolute end of the recording without stopping prematurely. Multi-part commentary, meme compilations, and social media videos often have pauses, laugh tracks, or sound effects between items. Spoken dialogue continues after pauses. You MUST transcribe all spoken dialogue all the way to the end of the recording without stopping.`

      try {
        const responseText = await withGeminiRetry(
          () =>
            streamGeminiTranscript(apiKey, {
              modelName,
              prompt: effectivePrompt,
              mimeType: mediaMimeType,
              ...(fileUri ? { fileUri } : { inlineData: audioInput.buffer }),
              onText: (accumulated) => {
                if (totalDuration <= 0) return
                const latestEnd = extractLatestEndSeconds(accumulated)
                const percent = Math.min(99, Math.round((latestEnd / totalDuration) * 100))
                if (percent > lastProgress) {
                  lastProgress = percent
                  emit({ type: 'progress', progress: percent })
                }
              }
            }),
          `transcription generation (${modelName})`
        )

        const parsedTranscript = parseGeminiTranscriptResponse(responseText)

        // Accumulate segments across initial pass and any necessary continuation passes
        let accumulatedSegments = [...(parsedTranscript.segments || [])]
        let currentMaxEnd = accumulatedSegments.reduce((max, s) => {
          const end = typeof s.end === 'number' && Number.isFinite(s.end) ? s.end : (typeof s.start === 'number' && Number.isFinite(s.start) ? s.start : 0)
          return Math.max(max, end)
        }, 0)

        // AUTOMATIC OPENING HOOK RECOVERY:
        // If the first segment starts late (start >= 3.5s) or begins with a dependent clause,
        // retrieve the missing opening hook/sentence spoken over intro music or sound effects.
        if (
          accumulatedSegments.length > 0 &&
          (accumulatedSegments[0].start >= 3.5 ||
            checkTranscriptIncompleteness(accumulatedSegments.map((s) => s.text).join(' '), accumulatedSegments, totalDuration).isStartCutoff)
        ) {
          const firstStart = Math.max(0, accumulatedSegments[0].start)
          const firstSnippet = accumulatedSegments[0].text.slice(0, 50).trim()
          emit({
            type: 'status',
            phase: 'processing',
            message: `Recovering opening speech (0:00 - ${Math.round(firstStart)}s)...`
          })

          const openPrompt = [
            `CRITICAL OPENING RETRIEVAL: You are transcribing the very beginning of this media recording from 0:00.0 to ${Math.round(firstStart + 1.0)}s.`,
            `The speech from ${Math.round(firstStart * 10) / 10}s onward is already transcribed starting with: "${firstSnippet}".`,
            `Listen with high acoustic sensitivity from 0:00.0 to ${Math.round(firstStart + 1.0)}s. Even if spoken over intro music, sound effects, or beats, transcribe all opening speech spoken before "${firstSnippet}".`,
            'Format strictly as valid JSON with raw UTF-8 Unicode characters directly (never \\uXXXX escape sequences) using this exact shape:',
            `{"language":"${parsedTranscript.language || 'auto'}","text":"Opening transcript words here","segments":[{"start":0.0,"end":${Math.round(firstStart * 10) / 10},"text":"phrase"}]}`,
            `End timestamps must not exceed ${Math.round((firstStart + 1.0) * 10) / 10}s.`
          ].join(' ')

          try {
            const openResponseText = await withGeminiRetry(
              () =>
                streamGeminiTranscript(apiKey, {
                  modelName,
                  prompt: openPrompt,
                  mimeType: mediaMimeType,
                  ...(fileUri ? { fileUri } : { inlineData: audioInput.buffer })
                }),
              `opening retrieval (${modelName})`
            )
            const openParsed = parseGeminiTranscriptResponse(openResponseText)
            const openSegments = (openParsed.segments || []).filter((s) => (s.end || s.start) <= firstStart + 0.5)
            if (openSegments.length > 0) {
              accumulatedSegments = [...openSegments, ...accumulatedSegments]
            } else if (openParsed.text && openParsed.text.trim()) {
              accumulatedSegments = [
                { start: 0.0, end: firstStart, text: openParsed.text.trim() },
                ...accumulatedSegments
              ]
            }
          } catch (openErr) {
            console.warn('Opening hook retrieval failed:', openErr)
          }
        }

        // AUTOMATIC CONTINUATION LOOP:
        // If the media has known duration (>= 15s) and speech stopped early, OR transcript ended mid-thought / cliffhanger / internal gap,
        // automatically issue continuation requests from the last detected timestamp to capture all remaining speech.
        let continuationPass = 0
        const MAX_CONTINUATION_PASSES = 3
        let consecutiveEmptyPasses = 0

        while (
          continuationPass < MAX_CONTINUATION_PASSES &&
          currentMaxEnd > 0 &&
          checkTranscriptIncompleteness(
            accumulatedSegments.map((s) => s.text).join(' '),
            accumulatedSegments,
            totalDuration
          ).isIncomplete
        ) {
          continuationPass++
          const currentIncompleteness = checkTranscriptIncompleteness(
            accumulatedSegments.map((s) => s.text).join(' '),
            accumulatedSegments,
            totalDuration
          )

          // Handle internal gap: drop isolated trailing fragment after the gap and rewind to gapStart
          if (currentIncompleteness.isInternalGap && typeof currentIncompleteness.gapStart === 'number') {
            const gapStart = currentIncompleteness.gapStart
            accumulatedSegments = accumulatedSegments.filter((s) => s.start < gapStart + 0.5)
            currentMaxEnd = gapStart
          }

          // If cliffhanger cut-off, rewind startOffset by 2 seconds so model hears the context of the cut sentence
          const isCliffhanger = Boolean(currentIncompleteness.isCliffhanger)
          const rewindSeconds = isCliffhanger ? 2.0 : 0
          const startOffset = Math.max(0, Math.floor(Math.max(0, currentMaxEnd - rewindSeconds)))
          const lastWords = accumulatedSegments.slice(-2).map((s) => s.text).join(' ').slice(-100).trim()
          const durationText = totalDuration > 0 ? `(total duration: ${Math.round(totalDuration)} seconds)` : '(full recording duration)'
          const targetEndText = totalDuration > 0 ? `${Math.round(totalDuration)}s` : 'the absolute end of the recording'

          emit({
            type: 'status',
            phase: 'processing',
            message: `Scanning audio continuation (${Math.round(currentMaxEnd)}s${totalDuration > 0 ? ` / ${Math.round(totalDuration)}s` : ''})...`
          })

          const isCountdownInProgress =
            /\b(?:number|no\.?|#)\s*(?:10|ten|9|nine|8|eight|7|seven|6|six|5|five|4|four|3|three|2|two)\b/i.test(accumulatedSegments.map((s) => s.text).join(' ')) ||
            /(?:លេខ|ចំណាត់ថ្នាក់(?:លេខ)?)\s*(?:១០|៩|៨|៧|៦|៥|៤|៣|២|10|9|8|7|6|5|4|3|2)/.test(accumulatedSegments.map((s) => s.text).join(' '))

          const contPrompt = [
            `CRITICAL RECORDING CONTINUATION: You are continuing the verbatim transcription of this media recording ${durationText}.`,
            isCliffhanger
              ? `The narrator was cut off mid-thought around ${Math.round(currentMaxEnd)}s ("...${lastWords}"). Rewound to ${startOffset}s for context: listen from ${startOffset}s, complete the interrupted sentence, and transcribe all remaining speech until ${targetEndText}.`
              : `Speech from 0:00 up to ${startOffset} seconds has already been transcribed.`,
            lastWords ? `The transcribed speech up to this point ended around ${startOffset}s with: "...${lastWords}".` : '',
            isCountdownInProgress ? `A countdown list is in progress! The final reveal (#1 / Number One / លេខ ១) and concluding dialogue occur between ${startOffset}s and ${targetEndText}. Transcribe all remaining entries and conclusion without stopping.` : '',
            `Listen carefully to all audio from ${startOffset}s to ${targetEndText} and transcribe any remaining spoken dialogue verbatim into the native script.`,
            'Format strictly as valid JSON with raw UTF-8 Unicode characters directly (never \\uXXXX escape sequences) using this exact shape:',
            `{"language":"${parsedTranscript.language || 'auto'}","text":"Remaining continuous transcript text here","segments":[{"start":${startOffset},"end":${startOffset + 5},"text":"phrase"}]}`,
            `Start timestamps must continue from ${startOffset}s.`
          ].filter(Boolean).join(' ')

          let rawContSegments: TranscriptSegment[] = []
          let contParsedText = ''

          try {
            const contResponseText = await withGeminiRetry(
              () =>
                streamGeminiTranscript(apiKey, {
                  modelName,
                  prompt: contPrompt,
                  mimeType: mediaMimeType,
                  ...(fileUri ? { fileUri } : { inlineData: audioInput.buffer }),
                  onText: (accumulated) => {
                    if (totalDuration <= 0) return
                    const latestEnd = extractLatestEndSeconds(accumulated)
                    const effectiveEnd = Math.max(currentMaxEnd, latestEnd)
                    const percent = Math.min(99, Math.round((effectiveEnd / totalDuration) * 100))
                    if (percent > lastProgress) {
                      lastProgress = percent
                      emit({ type: 'progress', progress: percent })
                    }
                  }
                }),
              `transcription continuation pass ${continuationPass} (${modelName})`
            )

            const contParsed = parseGeminiTranscriptResponse(contResponseText)
            rawContSegments = (contParsed.segments || []) as TranscriptSegment[]
            contParsedText = contParsed.text || ''
          } catch (contErr) {
            console.warn(`Continuation pass ${continuationPass} failed on ${modelName}:`, contErr)
          }

          // Detect if model emitted relative timestamps (starting near 0 instead of startOffset)
          const minStart = rawContSegments.length > 0 ? Math.min(...rawContSegments.map((s) => s.start)) : 0
          if (startOffset > 5 && rawContSegments.length > 0 && minStart < (startOffset / 2)) {
            rawContSegments = rawContSegments.map((s) => ({
              ...s,
              start: Math.round((s.start + startOffset) * 10) / 10,
              ...(typeof s.end === 'number' ? { end: Math.round((s.end + startOffset) * 10) / 10 } : {})
            }))
          }

          const newSegments = rawContSegments.filter((s) => {
            const segEnd = typeof s.end === 'number' && Number.isFinite(s.end) ? s.end : s.start
            return segEnd > currentMaxEnd - 1 || s.start >= startOffset
          })

          if (newSegments.length > 0) {
            accumulatedSegments = mergeContinuationSegments(accumulatedSegments, newSegments, isCliffhanger)
            const newMaxEnd = accumulatedSegments.reduce((max, s) => {
              const end = typeof s.end === 'number' && Number.isFinite(s.end) ? s.end : s.start
              return Math.max(max, end)
            }, currentMaxEnd)

            if (newMaxEnd <= currentMaxEnd) {
              break
            }
            currentMaxEnd = newMaxEnd
            consecutiveEmptyPasses = 0
          } else if (contParsedText && contParsedText.trim()) {
            const newText = contParsedText.trim()
            accumulatedSegments.push({
              start: startOffset,
              end: totalDuration > 0 ? totalDuration : startOffset + 5,
              text: newText
            })
            currentMaxEnd = totalDuration > 0 ? totalDuration : startOffset + 5
            break
          } else {
            consecutiveEmptyPasses++
            // AUDIO GAP-JUMPING:
            // Viral videos frequently have a 3-6 second pause, laugh track, or meme sound effect between items.
            // If Gemini returned no segments immediately after the sound effect, jump 5 seconds forward once to check for subsequent scenes.
            if (consecutiveEmptyPasses <= 1 && totalDuration > 0 && currentMaxEnd + 8 < totalDuration) {
              currentMaxEnd += 5
              continue
            }
            // No additional speech detected in remainder of audio; naturally concluded
            break
          }
        }

        emit({ type: 'progress', progress: 100 })

        const maxSegmentEnd = currentMaxEnd
        let finalSegments: TranscriptSegment[] = normalizeTranscriptSegments(accumulatedSegments).map((seg) => ({
          ...seg,
          text: cleanKhmerText(seg.text, options?.replacements)
        }))
        const textFromSegments = finalSegments.map((s) => s.text).join('\n\n')
        let finalText = cleanKhmerText(textFromSegments || parsedTranscript.text || '', options?.replacements)

        const shouldVerifyKhmer =
          preferAccuracy &&
          options?.khmerVerifyPass !== false &&
          hasKhmerScript(finalText) &&
          finalText.trim().length >= 20 &&
          (Boolean(fileUri) || Boolean(audioInput.buffer))

        if (shouldVerifyKhmer) {
          emit({
            type: 'status',
            phase: 'processing',
            message: 'Re-listening to verify Khmer words & spelling...'
          })
          try {
            const preferredVerifyModel = modelName.includes('lite')
              ? (activeModels.find((m) => !m.includes('lite')) || modelName)
              : modelName
            const verified = await verifyKhmerSegmentsWithAudio(apiKey, {
              segments: finalSegments,
              text: finalText,
              mimeType: mediaMimeType,
              inlineData: fileUri ? null : (audioInput.buffer || null),
              fileUri: fileUri || null,
              modelName: preferredVerifyModel,
              customVocabulary: options?.customVocabulary,
              replacements: options?.replacements,
              timeoutMs: 32_000
            })
            if (verified) {
              finalText = verified.text
              finalSegments = verified.segments
            }
          } catch (verifyErr) {
            console.warn('[Pipeline] Audio-grounded Khmer verification skipped:', verifyErr instanceof Error ? verifyErr.message : verifyErr)
          }
        }

        const wordCount = finalText ? finalText.split(/\s+/).filter(Boolean).length : 0
        const estimatedFromWords = wordCount > 0 ? Math.max(1, Math.round(wordCount / 2.3)) : 0

        const finalDuration = totalDuration > 0
          ? totalDuration
          : (maxSegmentEnd > 0 ? Math.round(maxSegmentEnd * 10) / 10 : estimatedFromWords)

        // DETECT TRUNCATED / PREMATURE CUT-OFF TRANSCRIPT:
        // Use comprehensive multi-check detection engine: countdowns, cliffhangers, duration coverage & word density
        const incompleteness = checkTranscriptIncompleteness(finalText, finalSegments, totalDuration)

        if (incompleteness.isIncomplete && modelIndex < activeModels.length - 1) {
          const nextModel = activeModels[modelIndex + 1]
          console.warn(
            `Model "${modelName}" produced incomplete transcript (${incompleteness.reason}). Auto-failing over to "${nextModel}"...`
          )
          recordModelFailure({
            model: modelName,
            error: new Error(`Incomplete transcript: ${incompleteness.reason}`),
            failoverModel: nextModel,
            skipTelegramAlert: true
          })
          const targetDurationMsg = totalDuration > 0
            ? `all the way to ${Math.round(totalDuration)}s`
            : 'all the way to the absolute end of the recording'
          promptText = `${promptText} CRITICAL FULL DURATION COMPLETION: The previous model attempt stopped prematurely (${incompleteness.reason}). You MUST listen ${targetDurationMsg} and capture the complete dialogue, every animal/example/item in the compilation, every countdown item down to Number 1, and the conclusion.`
          continue
        }

        if (!finalText && (!finalSegments || finalSegments.length === 0)) {
          if (modelIndex < activeModels.length - 1) {
            console.warn(`Model "${modelName}" detected no spoken dialogue; trying next fallback model (${activeModels[modelIndex + 1]}) with acoustic sensitivity override...`)
            promptText = `${promptText} ACOUSTIC SENSITIVITY OVERRIDE: Human speech, dialogue, lyrics, or voiceover is present in this media. Isolate voice from background music, instruments, beats, or ambient noise, and transcribe all spoken words verbatim into the native script.`
            continue
          }

          finalText = '[No spoken dialogue detected in media]'
          const emptySegments = [
            {
              start: 0,
              end: finalDuration > 0 ? finalDuration : 5,
              text: '[No spoken dialogue detected in media]'
            }
          ]

          const latencyMs = Date.now() - modelCallStart
          recordModelSuccess(modelName, latencyMs)

          if (audioInput.fileUri && !audioInput.keepUploadedFile) {
            const match = audioInput.fileUri.match(/files\/[a-z0-9_-]+/i)
            if (match) {
              deleteGeminiFile(apiKey, match[0]).catch(() => {})
            }
          }

          return {
            text: finalText,
            segments: emptySegments,
            language: parsedTranscript.language || 'auto',
            duration: finalDuration,
            source: sourceName || modelName,
            model: modelName,
            keyIndex,
            latencyMs
          }
        }

        const latencyMs = Date.now() - modelCallStart
        recordModelSuccess(modelName, latencyMs)

        // Asynchronously clean up pre-uploaded client file after successful transcription
        if (audioInput.fileUri && !audioInput.keepUploadedFile) {
          const match = audioInput.fileUri.match(/files\/[a-z0-9_-]+/i)
          if (match) {
            deleteGeminiFile(apiKey, match[0]).catch(() => {})
          }
        }

        return {
          text: finalText,
          segments: finalSegments,
          language: parsedTranscript.language || 'auto',
          duration: finalDuration,
          source: sourceName || modelName,
          model: modelName,
          keyIndex,
          latencyMs
        }
      } catch (error) {
        lastError = error
        const latencyMs = Date.now() - modelCallStart
        const nextModel = modelIndex < activeModels.length - 1 ? activeModels[modelIndex + 1] : undefined
        recordModelFailure({
          model: modelName,
          error,
          latencyMs,
          keyIndex,
          failoverModel: nextModel
        })

        if (shouldRotate(error) && modelIndex < activeModels.length - 1) {
          // If this key hit 429 rate limit or quota exhaustion on this model,
          // continue to next model on the same key because Google quotas are scoped per-model
          // (e.g. gemini-2.5-flash-lite and gemini-2.5-flash have independent quotas).
          if (isRateLimitError(error)) {
            console.warn(`Key #${keyIndex + 1} hit 429 on model "${modelName}". Trying next model "${nextModel}" on this key...`)
            continue
          }

          console.warn(`Model "${modelName}" unavailable or high demand (503) on Key #${keyIndex + 1}; failover immediately to "${nextModel}"...`)
          continue
        }
        throw error
      }
    }

    throw lastError instanceof Error ? lastError : new Error('All models failed.')
  } finally {
    if (serverUploadedFileName) {
      try {
        await deleteGeminiFile(apiKey, serverUploadedFileName)
      } catch (cleanupError) {
        console.warn('Unable to delete uploaded Gemini file:', cleanupError)
      }
    }
  }
}

export async function transcribeUploadedMedia(
  media: Required<Pick<MediaInput, 'fileUri' | 'mimeType' | 'displayName' | 'sourceName' | 'keyIndex'>> & MediaInput,
  keys: string[],
  emit: (event: ProgressEvent) => void,
  keepUploadedFile = false
) {
  const assignedKey = keys[media.keyIndex]
  const preferAccuracy =
    media.options?.accuracyMode !== 'fast' ||
    media.options?.languagePreference === 'khmer' ||
    media.options?.languagePreference === 'bilingual'
  try {
    const result = await transcribeWithKey(
      assignedKey,
      { ...media, keepUploadedFile },
      media.sourceName,
      await getGeminiModels(media.durationSeconds, preferAccuracy),
      emit,
      buildTranscriptionPrompt(media.options),
      media.keyIndex,
      media.options
    )
    recordKeySuccess(media.keyIndex, result.latencyMs)
    return result
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (!/permission to access the file|does not exist|403\b/i.test(message) && !isServiceUnavailableError(err)) {
      recordKeyFailure(media.keyIndex, err)
    }
    if (isRateLimitError(err)) {
      throw new Error('Google API rate limit reached. Please wait a minute and try again.')
    }
    throw err
  }
}

// Runs the full pipeline: reads the media once, then tries each API key in turn,
// rotating to the next key when one is rate-limited. Emits real progress events.
export async function runTranscriptionPipeline(
  req: Request,
  userId: string,
  keys: string[],
  emit: (event: ProgressEvent) => void
): Promise<TranscriptResultPayload> {
  await assertTranscriptionEnabled()
  if (!keys.length) {
    // No API key configured: return a mock transcript with staged progress.
    emit({ type: 'status', phase: 'processing', duration: 12.5 })
    for (const progress of [25, 55, 85]) {
      await sleep(400)
      emit({ type: 'progress', progress })
    }
    await sleep(300)
    emit({ type: 'progress', progress: 100 })
    return buildMockResult()
  }

  // A JSON request references media that is already uploaded or fetched by the server.
  if (!(req.headers.get('content-type') || '').includes('application/json')) {
    emit({ type: 'status', phase: 'uploading' })
  }
  const mediaInput = await getMediaInputFromRequest(req, userId, keys)

  // Merge user's saved Khmer preferences & glossary with per-request options
  let mergedOptions: TranscribeOptions = { ...(mediaInput.options || {}) }
  try {
    const userRow = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, role: true }
    })
    const isAdmin = Boolean(userRow && isUserAdmin(userRow.email, userRow.role))
    const savedPrefs = await getKhmerPreferences(resolveKhmerPrefsScope({ userId, isAdmin }))
    mergedOptions = {
      ...mergedOptions,
      accuracyMode: mergedOptions.accuracyMode ?? savedPrefs.accuracyMode,
      khmerVerifyPass: mergedOptions.khmerVerifyPass ?? savedPrefs.khmerVerifyPass,
      audioClarityFilter: mergedOptions.audioClarityFilter ?? savedPrefs.audioClarityFilter,
      customVocabulary: mergeKhmerVocabulary(savedPrefs.customVocabulary, mergedOptions.customVocabulary),
      replacements: mergeKhmerReplacements(savedPrefs.replacements, mergedOptions.replacements)
    }
  } catch {
    // Non-fatal: continue with request options
  }

  const preferAccuracy =
    mergedOptions.accuracyMode !== 'fast' ||
    mergedOptions.languagePreference === 'khmer' ||
    mergedOptions.languagePreference === 'bilingual'
  const models = await getGeminiModels(mediaInput.durationSeconds, preferAccuracy)
  const promptText = buildTranscriptionPrompt(mergedOptions)

  if (mediaInput.fileUri && mediaInput.keyIndex !== undefined) {
    return transcribeUploadedMedia(
      { ...mediaInput, options: mergedOptions, fileUri: mediaInput.fileUri, keyIndex: mediaInput.keyIndex },
      keys,
      emit
    )
  }

  const audioInput = await extractSpeechAudio({
    buffer: mediaInput.buffer!,
    mimeType: mediaInput.mimeType,
    displayName: mediaInput.displayName,
    enhanceSpeechClarity: Boolean(
      (mergedOptions.accuracyMode !== 'fast' && mergedOptions.audioClarityFilter !== false) ||
      mergedOptions.highSensitivity
    )
  })

  // The prompt & accuracy/glossary settings are included so changes invalidate stale cached results.
  const cacheVariantKey = JSON.stringify({
    accuracyMode: mergedOptions.accuracyMode || 'accurate',
    khmerVerifyPass: mergedOptions.khmerVerifyPass !== false,
    replacements: mergedOptions.replacements || []
  })
  const audioHash = createHash('sha256').update(audioInput.buffer).update(promptText).update(cacheVariantKey).digest('hex')
  const cached = await readTranscriptCache(userId, audioHash)
  if (cached) {
    emit({ type: 'progress', progress: 100 })
    return {
      cacheId: cached.cacheId,
      text: cached.text,
      segments: cached.segments,
      language: cached.language,
      duration: cached.duration || audioInput.durationSeconds,
      source: mediaInput.sourceName || 'cache'
    }
  }

  const runAcrossKeys = async (
    audio: { buffer: Buffer; mimeType: string; displayName: string; durationSeconds: number },
    onEvent: (event: ProgressEvent) => void,
    overrideKeyIndex?: number
  ) => {
    const preferred = typeof overrideKeyIndex === 'number' && overrideKeyIndex >= 0
      ? overrideKeyIndex
      : mediaInput.keyIndex

    const orderedKeys = getOptimalKeyOrder(preferred, keys)
    let lastError: unknown

    for (let k = 0; k < orderedKeys.length; k += 1) {
      const { key: currentKey, index } = orderedKeys[k]
      try {
        const result = await transcribeWithKey(
          currentKey,
          audio,
          mediaInput.sourceName,
          models,
          onEvent,
          promptText,
          index,
          mergedOptions
        )
        recordKeySuccess(index, result.latencyMs)
        return result
      } catch (error) {
        lastError = error
        if (!isServiceUnavailableError(error)) {
          recordKeyFailure(index, error)
        }
        // Rotate immediately to next fleet key when a key is exhausted or rate-limited
        if (shouldRotate(error) && k < orderedKeys.length - 1) {
          console.warn(`Gemini key #${index + 1} exhausted; rotating immediately to next fleet key...`)
          continue
        }
        throw error
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Failed to transcribe media.')
  }

  // Long recordings: split into chunks and transcribe them in parallel, then
  // stitch the segments back together with their timestamps offset.
  const shouldChunk =
    audioInput.durationSeconds > CHUNK_THRESHOLD_SECONDS ||
    (audioInput.durationSeconds <= 0 && audioInput.buffer.byteLength > 600 * 1024)

  if (shouldChunk) {
    const chunks = await splitAudioIntoChunks(
      { buffer: audioInput.buffer, displayName: audioInput.displayName },
      CHUNK_DURATION_SECONDS
    )

    if (chunks.length > 1) {
      emit({ type: 'status', phase: 'processing', duration: audioInput.durationSeconds || chunks.length * CHUNK_DURATION_SECONDS })
      emit({ type: 'progress', progress: 0, sections: { completed: 0, total: chunks.length } })

      const baseKeyIndex = typeof mediaInput.keyIndex === 'number' && mediaInput.keyIndex >= 0
        ? mediaInput.keyIndex
        : getNextRoundRobinKeyIndex(keys.length)

      let completed = 0
      const totalMediaDuration = audioInput.durationSeconds || (chunks.length * CHUNK_DURATION_SECONDS)
      const partials = await mapWithConcurrency(chunks, MAX_PARALLEL_CHUNKS, async (chunk, chunkIndex) => {
        // Distribute chunks across distinct keys in the fleet so parallel requests do not compete on one key
        const chunkKeyIndex = (baseKeyIndex + chunkIndex) % keys.length
        const chunkDuration = Math.min(
          CHUNK_DURATION_SECONDS,
          Math.max(1, totalMediaDuration - chunk.startOffsetSeconds)
        )
        const result = await runAcrossKeys(
          {
            buffer: chunk.buffer,
            mimeType: chunk.mimeType,
            displayName: chunk.displayName,
            durationSeconds: chunkDuration
          },
          // Suppress per-chunk status noise; report overall chunk progress instead.
          () => {},
          chunkKeyIndex
        )
        completed += 1
        emit({
          type: 'progress',
          progress: Math.min(99, Math.round((completed / chunks.length) * 100)),
          sections: { completed, total: chunks.length }
        })
        return { chunk, result }
      })

      const mergedSegments = partials.flatMap(({ chunk, result }) =>
        result.segments.map((segment) => ({
          ...segment,
          start: segment.start + chunk.startOffsetSeconds,
          ...(typeof segment.end === 'number' ? { end: segment.end + chunk.startOffsetSeconds } : {})
        }))
      )
      const normalized = normalizeTranscriptSegments(mergedSegments)
      const mergedText = getPlainTranscriptText(
        partials.map(({ result }) => result.text).join('\n\n'),
        normalized
      )

      const maxSegmentEnd = normalized.reduce((max, s) => Math.max(max, typeof s.end === 'number' ? s.end : s.start), 0)
      const finalDuration = audioInput.durationSeconds > 0 ? audioInput.durationSeconds : maxSegmentEnd

      const finalResult: TranscriptResultPayload = {
        text: mergedText,
        segments: normalized,
        language: partials.find(({ result }) => result.language !== 'auto')?.result.language || 'auto',
        duration: finalDuration,
        source: mediaInput.sourceName || MODEL_NAME,
        model: partials[0]?.result?.model || MODEL_NAME,
        keyIndex: partials[0]?.result?.keyIndex ?? 0,
        latencyMs: partials.reduce((sum, p) => sum + (p.result?.latencyMs || 0), 0)
      }

      emit({ type: 'progress', progress: 100 })
      finalResult.cacheId = await writeTranscriptCache(userId, audioHash, finalResult)
      return finalResult
    }
  }

  const result = await runAcrossKeys(audioInput, emit)
  result.cacheId = await writeTranscriptCache(userId, audioHash, result)
  return result
}

