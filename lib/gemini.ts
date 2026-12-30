import { cleanGeminiModelName, DEFAULT_GEMINI_MODELS, getConfiguredKeys, getConfiguredModels } from './geminiConfig'
import { getOperationsSettings, SafeModeError } from './operations'
import { randomBytes } from 'node:crypto'
import {
  checkTranscriptIncompleteness,
  cleanKhmerText,
  countTranscriptWords,
  hasKhmerScript,
  normalizeKhmerSpacing,
  parseStructuredTranscriptText,
  type KhmerReplacementRule,
  type TranscriptSegment
} from './transcript'

function getGeminiApiHost(): string {
  const raw = process.env.GEMINI_API_HOST || 'generativelanguage.googleapis.com'
  return raw
    .trim()
    .replace(/^https?:\/\//i, '') // Remove https:// or http://
    .replace(/\/.*$/, '')         // Remove any trailing path or slash
    .replace(/["'\r\n]/g, '')     // Remove quotes or stray newlines
    || 'generativelanguage.googleapis.com'
}

const GEMINI_API_VERSION = 'v1beta'
const GEMINI_API_CLIENT = 'transcript-route/1.0'
const DEFAULT_TIMEOUT_MS = 180000
const UPLOAD_TIMEOUT_MS = getPositiveIntegerEnv('GEMINI_UPLOAD_TIMEOUT_MS', 600000)
const GENERATION_TIMEOUT_MS = getPositiveIntegerEnv('GEMINI_GENERATION_TIMEOUT_MS', 900000)

export const GEMINI_FILE_STATE_ACTIVE = 'ACTIVE'
export const GEMINI_FILE_STATE_FAILED = 'FAILED'

export type GeminiFile = {
  name: string
  displayName?: string
  mimeType: string
  uri: string
  state?: string
  error?: {
    message?: string
  }
  videoMetadata?: {
    videoDuration?: string
  }
}

type GeminiRequestOptions = {
  method?: 'GET' | 'POST' | 'DELETE'
  headers?: Record<string, string>
  body?: Buffer | string
  timeoutMs?: number
}

type GeminiErrorResponse = {
  error?: {
    message?: string
    details?: unknown
  }
}

type GeminiUploadResponse = {
  file: GeminiFile
}

type GeminiGenerateContentResponse = {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string
      }>
    }
    finishReason?: string
  }>
  promptFeedback?: {
    blockReason?: string
  }
}

function getPositiveIntegerEnv(name: string, fallback: number) {
  const value = Number.parseInt(process.env[name] || '', 10)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function parseGeminiErrorMessage(responseText: string) {
  if (!responseText) return ''
  try {
    const parsed = JSON.parse(responseText) as GeminiErrorResponse
    if (parsed.error?.message) {
      return parsed.error.message
    }
  } catch {}
  return responseText.trim()
}

async function geminiRequest<T>(
  apiKey: string,
  path: string,
  { method = 'GET', headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS }: GeminiRequestOptions = {}
): Promise<T> {
  const host = getGeminiApiHost()
  const cleanKey = (apiKey || '').trim().replace(/["'\r\n]/g, '')
  const cleanPath = path.startsWith('/') ? path : `/${path}`

  const hosts = host !== 'generativelanguage.googleapis.com'
    ? [host, 'generativelanguage.googleapis.com']
    : [host]

  let lastError: unknown

  for (const targetHost of hosts) {
    const url = `https://${targetHost}${cleanPath}`
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const res = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          'x-goog-api-client': GEMINI_API_CLIENT,
          'x-goog-api-key': cleanKey,
          ...headers
        },
        body: (body as BodyInit) || undefined,
        signal: controller.signal
      })

      const responseText = await res.text()
      if (!res.ok) {
        const errorMessage = parseGeminiErrorMessage(responseText)
        if (targetHost !== 'generativelanguage.googleapis.com' && targetHost !== hosts[hosts.length - 1]) {
          console.warn(`Host ${targetHost} failed (${res.status}: ${errorMessage.slice(0, 80)}); trying Google direct...`)
          continue
        }

        throw new Error(
          errorMessage
            ? `Gemini API request failed (${res.status} ${res.statusText}): ${errorMessage}`
            : `Gemini API request failed (${res.status} ${res.statusText}).`
        )
      }

      if (!responseText) return undefined as T
      return JSON.parse(responseText) as T
    } catch (err) {
      lastError = err
      if (targetHost !== hosts[hosts.length - 1]) {
        console.warn(`Request on ${targetHost} failed; falling back to direct Google...`, err)
        continue
      }
      throw err
    } finally {
      clearTimeout(timeoutId)
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Gemini API request failed.')
}

function parseFileId(fileId: string) {
  const stripped = fileId.startsWith('files/') ? fileId.slice('files/'.length) : fileId
  return stripped.replace(/[^a-zA-Z0-9_-]/g, '')
}

export async function uploadGeminiFile(apiKey: string, file: { buffer: Buffer; mimeType: string; displayName: string; timeoutMs?: number }) {
  const boundary = randomBytes(16).toString('hex')
  const metadata = JSON.stringify({
    file: {
      mimeType: file.mimeType,
      displayName: file.displayName
    }
  })
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${file.mimeType}\r\n\r\n`,
    'utf8'
  )
  const closingBoundary = Buffer.from(`\r\n--${boundary}--`, 'utf8')
  const body = Buffer.concat([preamble, file.buffer, closingBoundary])

  return geminiRequest<GeminiUploadResponse>(apiKey, `/upload/${GEMINI_API_VERSION}/files`, {
    method: 'POST',
    headers: {
      'Content-Type': `multipart/related; boundary=${boundary}`,
      'X-Goog-Upload-Protocol': 'multipart'
    },
    body,
    timeoutMs: file.timeoutMs ?? UPLOAD_TIMEOUT_MS
  })
}

export async function getGeminiFile(apiKey: string, fileId: string) {
  return geminiRequest<GeminiFile>(apiKey, `/${GEMINI_API_VERSION}/files/${parseFileId(fileId)}`)
}

export async function deleteGeminiFile(apiKey: string, fileId: string) {
  return geminiRequest<void>(apiKey, `/${GEMINI_API_VERSION}/files/${parseFileId(fileId)}`, {
    method: 'DELETE'
  })
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitForGeminiFile(apiKey: string, fileName: string, input?: { attempts?: number; intervalMs?: number }) {
  const attempts = input?.attempts || 35
  const intervalMs = input?.intervalMs || 1500

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const mediaFile = await getGeminiFile(apiKey, fileName)
      if (mediaFile.state === GEMINI_FILE_STATE_ACTIVE) {
        return mediaFile
      }

      if (mediaFile.state === GEMINI_FILE_STATE_FAILED) {
        const remoteError = mediaFile.error?.message || 'Gemini failed to process the uploaded file.'
        throw new Error(remoteError)
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      const isTransientPropagation = /permission to access the file|does not exist|403|404|not found/i.test(errMsg)
      if (isTransientPropagation && attempt <= 5) {
        console.warn(`[GeminiFile] Initial propagation sync for ${fileName} (attempt ${attempt}/${attempts}): ${errMsg.slice(0, 80)}. Waiting...`)
      } else if (!isTransientPropagation || attempt >= attempts) {
        throw err
      }
    }

    const waitTime = attempt < 4 ? 1000 : intervalMs
    await sleep(waitTime)
  }

  throw new Error('Timed out while preparing file for analysis.')
}

function extractTextFromGenerateContentResponse(response: GeminiGenerateContentResponse) {
  const text = response.candidates
    ?.flatMap((candidate) => candidate.content?.parts || [])
    .map((part) => part.text || '')
    .join('')
    .trim()

  if (text) return text

  if (response.promptFeedback?.blockReason) {
    throw new Error(`Gemini blocked the transcription request: ${response.promptFeedback.blockReason}.`)
  }

  throw new Error('Gemini returned no transcript text.')
}

const PERMISSIVE_SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'BLOCK_NONE' }
]

export function buildGeminiGenerationConfig(modelName: string, responseMimeType?: string) {
  const cleanModel = cleanGeminiModelName(modelName) || DEFAULT_GEMINI_MODELS[0]
  const config: Record<string, any> = {
    maxOutputTokens: 65536,
    temperature: 0
  }

  if (responseMimeType) {
    config.responseMimeType = responseMimeType
  }

  // Disable expensive reasoning tokens for models with thinking budgets (e.g. Gemini 2.5 Flash / 3.6 Flash).
  // Audio transcription is an acoustic task and does NOT require chain-of-thought mathematical reasoning.
  // Setting thinkingBudget: 0 cuts out 50-80 seconds of artificial thinking delay!
  // Note: Only non-lite Flash models support thinkingConfig; Flash-Lite models do not.
  const lower = cleanModel.toLowerCase()
  if (
    !lower.includes('lite') &&
    (lower.includes('2.5-flash') || lower.includes('2.0-flash') || lower.includes('flash-latest'))
  ) {
    config.thinkingConfig = { thinkingBudget: 0 }
  }

  return config
}

export async function generateGeminiTranscript(apiKey: string, input: { modelName: string; prompt: string; fileUri: string; mimeType: string; timeoutMs?: number }) {
  const cleanModel = cleanGeminiModelName(input.modelName) || DEFAULT_GEMINI_MODELS[0]
  const response = await geminiRequest<GeminiGenerateContentResponse>(
    apiKey,
    `/${GEMINI_API_VERSION}/models/${cleanModel}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: input.prompt },
              {
                fileData: {
                  mimeType: input.mimeType,
                  fileUri: input.fileUri
                }
              }
            ]
          }
        ],
        safetySettings: PERMISSIVE_SAFETY_SETTINGS,
        generationConfig: buildGeminiGenerationConfig(cleanModel)
      }),
      timeoutMs: input.timeoutMs ?? GENERATION_TIMEOUT_MS
    }
  )

  return extractTextFromGenerateContentResponse(response)
}

/**
 * Streams a transcription from Gemini using the Server-Sent Events variant of
 * streamGenerateContent with modern fetch.
 */
export async function streamGeminiTranscript(
  apiKey: string,
  input: {
    modelName: string
    prompt: string
    fileUri?: string
    inlineData?: Buffer
    mimeType: string
    onText?: (accumulatedText: string) => void
  }
): Promise<string> {
  if (!input.fileUri && !input.inlineData) {
    throw new Error('Either fileUri or inlineData must be provided.')
  }

  const mediaPart = input.inlineData
    ? { inlineData: { mimeType: input.mimeType, data: input.inlineData.toString('base64') } }
    : { fileData: { mimeType: input.mimeType, fileUri: input.fileUri as string } }

  const cleanModel = cleanGeminiModelName(input.modelName) || DEFAULT_GEMINI_MODELS[0]
  const body = JSON.stringify({
    contents: [
      {
        parts: [{ text: input.prompt }, mediaPart]
      }
    ],
    safetySettings: PERMISSIVE_SAFETY_SETTINGS,
    generationConfig: buildGeminiGenerationConfig(cleanModel, 'application/json')
  })

  const host = getGeminiApiHost()
  const cleanKey = (apiKey || '').trim().replace(/["'\r\n]/g, '')
  const hosts = host !== 'generativelanguage.googleapis.com'
    ? [host, 'generativelanguage.googleapis.com']
    : [host]

  let lastError: unknown

  for (const targetHost of hosts) {
    const url = `https://${targetHost}/${GEMINI_API_VERSION}/models/${cleanModel}:streamGenerateContent?alt=sse`
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), GENERATION_TIMEOUT_MS)

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-client': GEMINI_API_CLIENT,
          'x-goog-api-key': cleanKey
        },
        body,
        signal: controller.signal
      })

      if (!res.ok) {
        const responseText = await res.text().catch(() => '')
        const errorMessage = parseGeminiErrorMessage(responseText)
        if (targetHost !== 'generativelanguage.googleapis.com' && targetHost !== hosts[hosts.length - 1]) {
          console.warn(`Host ${targetHost} stream failed (${res.status}: ${errorMessage.slice(0, 80)}); trying Google direct...`)
          continue
        }
        throw new Error(
          errorMessage
            ? `Gemini API request failed (${res.status} ${res.statusText}): ${errorMessage}`
            : `Gemini API request failed (${res.status} ${res.statusText}).`
        )
      }

      if (!res.body) {
        throw new Error('Gemini returned an empty response body.')
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let accumulatedText = ''
      let lastBlockReason: string | undefined

      const processLine = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed || !trimmed.startsWith('data:')) return
        const jsonStr = trimmed.slice(5).trim()
        if (!jsonStr) return

        try {
          const chunk = JSON.parse(jsonStr) as GeminiGenerateContentResponse
          if (chunk.promptFeedback?.blockReason) {
            lastBlockReason = chunk.promptFeedback.blockReason
          }
          const textParts = chunk.candidates
            ?.flatMap((c) => c.content?.parts || [])
            .map((p) => p.text || '')
            .join('')

          if (textParts) {
            accumulatedText += textParts
            input.onText?.(accumulatedText)
          }
        } catch {
          // Ignore partial JSON or parse errors in individual SSE lines
        }
      }

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        let newlineIndex: number
        while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
          processLine(buffer.slice(0, newlineIndex))
          buffer = buffer.slice(newlineIndex + 1)
        }
      }

      if (buffer.trim()) {
        processLine(buffer)
      }

      const trimmedResult = accumulatedText.trim()
      if (trimmedResult) {
        return trimmedResult
      }

      if (lastBlockReason) {
        throw new Error(`Gemini blocked the transcription request: ${lastBlockReason}.`)
      }

      // Return clean empty structure if media contained no discernable speech/text
      return JSON.stringify({ language: 'auto', segments: [] })
    } catch (err) {
      lastError = err
      if (targetHost !== hosts[hosts.length - 1]) {
        console.warn(`Stream on ${targetHost} exception; falling back to direct Google...`, err)
        continue
      }
      throw err
    } finally {
      clearTimeout(timeoutId)
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Gemini streaming request failed.')
}

export async function generateGeminiText(apiKey: string, input: { modelName: string; prompt: string }) {
  const cleanModel = cleanGeminiModelName(input.modelName) || DEFAULT_GEMINI_MODELS[0]
  const response = await geminiRequest<GeminiGenerateContentResponse>(
    apiKey,
    `/${GEMINI_API_VERSION}/models/${cleanModel}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: input.prompt }
            ]
          }
        ],
        generationConfig: {
          maxOutputTokens: 8192
        }
      }),
      timeoutMs: GENERATION_TIMEOUT_MS
    }
  )

  return extractTextFromGenerateContentResponse(response)
}

export async function generateGeminiFileAnalysis(apiKey: string, input: { modelName: string; prompt: string; fileUri: string; mimeType: string }) {
  return generateGeminiTranscript(apiKey, input)
}

let bufferTranscribeKeyCounter = 0

/**
 * Transcribes an in-memory audio or video buffer using Gemini.
 * Supports inline transmission for files <= 8MB, and automatic
 * File API upload & cleanup for larger files up to 20MB.
 * Features automated multi-key fleet rotation & dynamic model failover.
 */
export async function transcribeAudioBufferWithGemini(
  buffer: Buffer,
  mimeType: string,
  displayName: string = 'telegram-audio',
  options?: {
    preferredKeyIndex?: number
    durationSeconds?: number
    maxTotalMs?: number
    accuracyMode?: 'fast' | 'accurate'
    khmerVerifyPass?: boolean
    languagePreference?: 'auto' | 'khmer' | 'english' | 'bilingual'
    speakerDiarization?: boolean
    customVocabulary?: string[]
    replacements?: KhmerReplacementRule[]
  }
): Promise<{ text: string; language: string; model: string; keyIndex: number }> {
  const keys = getConfiguredKeys()

  if (keys.length === 0) {
    throw new Error('No Gemini API keys configured in environment.')
  }

  const operations = await getOperationsSettings()
  if (operations.safeMode) throw new SafeModeError()

  // Dynamically load fleet health router to prevent circular dependencies
  const {
    getOptimalKeyOrder,
    recordKeySuccess,
    recordKeyFailure,
    getOptimalModelOrder,
    recordModelSuccess,
    recordModelFailure
  } = await import('./fleet')

  // Calculate starting key: respect preferredKeyIndex if provided (e.g. from unique update_id or message_id in batch uploads),
  // otherwise fallback to global round-robin counter to distribute traffic uniformly across all available keys.
  const preferredIdx = typeof options?.preferredKeyIndex === 'number'
    ? options.preferredKeyIndex
    : Math.abs(bufferTranscribeKeyCounter++) % keys.length

  const preferAccuracy = options?.accuracyMode !== 'fast'
  const orderedKeys = getOptimalKeyOrder(preferredIdx, keys)
  const models = operations.model === 'auto'
    ? getOptimalModelOrder(options?.durationSeconds, { preferAccuracy })
    : [operations.model, ...getConfiguredModels().filter((m) => m !== operations.model)]

  const vocabTerms = (options?.customVocabulary || []).map((v) => v.trim()).filter(Boolean)
  const langPref = options?.languagePreference || 'auto'
  let langInstruction = '1. AUTOMATIC LANGUAGE DETECTION: Detect the spoken language. If the audio is in Khmer, set language to "Khmer". If in English, set language to "English". If bilingual mixed speech, set language to "Khmer / English".'
  if (langPref === 'khmer') {
    langInstruction = '1. LANGUAGE REQUIREMENT: The spoken audio is in Khmer (ភាសាខ្មែរ). Transcribe strictly in natural standard Khmer script (អក្សរខ្មែរ) and set language to "Khmer".'
  } else if (langPref === 'english') {
    langInstruction = '1. LANGUAGE REQUIREMENT: The spoken audio is in English. Transcribe strictly in English with natural punctuation and capitalization, and set language to "English".'
  } else if (langPref === 'bilingual') {
    langInstruction = '1. LANGUAGE REQUIREMENT: The spoken audio is bilingual Khmer and English mixed speech. Transcribe Khmer portions in standard Khmer script and English portions/loanwords in English. Set language to "Khmer / English".'
  }

  const promptParts = [
    'You are an expert native Cambodian (Khmer / ភាសាខ្មែរ) and English audio transcription AI specialized in high-accuracy verbatim speech recognition and noisy audio extraction.',
    'Listen carefully to the entire audio from the very beginning to the absolute end.',
    langInstruction,
    '2. VERBATIM KHMER ACCURACY & STANDARD ORTHOGRAPHY: Transcribe every spoken word accurately in standard modern Khmer script (អក្សរខ្មែរ, Chuon Nath orthography). Pay close attention to Khmer consonants, subscripts (ជើង), vowels, and phonetic homophones so words match the real spoken meaning (e.g. distinguish អ្នក vs នាក់, វាកំពុង vs វាំពុង, រារាំង vs ជារាំង, បន្លឺ vs បើលឺ, ឦសាន vs អេសាន, អប្បបរមា vs អបបរមា, ព្រលឹម vs ប្រលឹម, សង់ទីម៉ែត្រ vs សីទីម៉ែត្រ). Never produce invalid doubled subscripts. Do NOT put spaces between every individual Khmer word—join words continuously within phrases (e.g. "ធ្លាប់ឃើញវីដេអូទឹកសមុទ្រ"), using spaces only at natural clause/phrase pauses, after sentence punctuation (។), and around English words or numbers. Attach punctuation (។, ៗ, ?, !) directly with no space before it.',
    '3. HIGH-SENSITIVITY: Transcribe verbatim even with background music, sound effects, noise, quiet speech, singing, or fast speaking.',
    '4. COMPLETE RECORDING CONTINUITY & COMPILATIONS: Transcribe the entire duration verbatim from start to finish without stopping. For compilations or countdowns (e.g. "Number 10" down to "Number 1" or Khmer countdowns), you MUST transcribe all entries completely all the way through the final #1 item and conclusion without stopping at intermediate pauses.',
    '5. CLEAN PARAGRAPH STRUCTURE: Organize the spoken narrative into clean, well-spaced paragraphs separated by blank lines (\\n\\n). Group coherent sentences or thoughts together (every 2-4 sentences per paragraph) instead of outputting one single unbroken wall of text. For storytelling, dialogue, or news commentary, begin a new paragraph whenever the topic, scene, or speaker shifts.'
  ]
  if (options?.speakerDiarization) {
    promptParts.push(
      '6. SPEAKER DIARIZATION: Differentiate distinct speakers across the recording. Prefix each speaker turn with consistent labels (e.g. "Speaker 1: ...", "Speaker 2: ..."). Start a new paragraph when the speaker changes.'
    )
  }
  if (vocabTerms.length > 0) {
    promptParts.push(
      `7. CUSTOM GLOSSARY & DOMAIN TERMS: Pay special attention to these exact spellings when heard in speech: ${vocabTerms.map((v) => `"${v}"`).join(', ')}.`
    )
  }
  promptParts.push(
    'Format strictly as valid JSON with raw UTF-8 Unicode characters directly (never \\uXXXX escape sequences) using this exact shape:',
    '{"language":"Khmer","text":"First paragraph of transcript.\\n\\nSecond paragraph of transcript."}',
    'Only return empty text if the audio is 100% complete dead silence or pure instrumental music with zero human words.'
  )
  const prompt = promptParts.join(' ')

  const maxTotalMs = Math.max(20_000, options?.maxTotalMs ?? 180_000)
  const deadlineAt = Date.now() + maxTotalMs
  let lastError: Error | null = null
  let bestIncompleteResult: { text: string; language: string; model: string; keyIndex: number; wordCount: number; latencyMs: number } | null = null
  const degradedModelsForCall = new Set<string>()
  const INLINE_LIMIT_BYTES = 10 * 1024 * 1024 // 10 MB raw (~13.3 MB base64, safely under Gemini's 20 MB inline payload cap)
  const useInline = buffer.length <= INLINE_LIMIT_BYTES
  const inlineBase64 = useInline ? buffer.toString('base64') : null
  const host = getGeminiApiHost()
  const inlineHosts = host !== 'generativelanguage.googleapis.com'
    ? [host, 'generativelanguage.googleapis.com']
    : [host]

  const finalizeKhmerResult = async (candidate: {
    text: string
    language: string
    model: string
    keyIndex: number
    cleanKey: string
    uploadedFile: GeminiFile | null
  }) => {
    let finalText = cleanKhmerText(candidate.text, options?.replacements)
    const shouldVerify =
      preferAccuracy &&
      options?.khmerVerifyPass !== false &&
      hasKhmerScript(finalText) &&
      finalText.trim().length >= 20 &&
      deadlineAt - Date.now() > 22_000

    if (shouldVerify) {
      try {
        const verifyModels = [
          ...(candidate.model.includes('lite') ? models.filter((m) => !m.includes('lite') && !degradedModelsForCall.has(m)) : []),
          candidate.model,
          ...models.filter((m) => !degradedModelsForCall.has(m))
        ]
        const uniqueVerifyModels = [...new Set(verifyModels)].slice(0, 2)
        const verified = await verifyKhmerTranscriptWithAudio(candidate.cleanKey, {
          draftText: finalText,
          mimeType: candidate.uploadedFile?.mimeType || mimeType,
          inlineBase64: useInline ? inlineBase64 : null,
          fileUri: candidate.uploadedFile?.uri || null,
          models: uniqueVerifyModels,
          customVocabulary: vocabTerms,
          replacements: options?.replacements,
          timeoutMs: Math.min(30_000, Math.max(10_000, deadlineAt - Date.now() - 4_000))
        })
        if (verified) {
          finalText = verified
        }
      } catch (verifyErr) {
        console.warn('[Gemini Transcribe] Audio-grounded Khmer verification skipped:', verifyErr instanceof Error ? verifyErr.message : verifyErr)
      }
    }

    return {
      text: finalText,
      language: candidate.language,
      model: candidate.model,
      keyIndex: candidate.keyIndex
    }
  }

  for (const { index: keyIdx, key: apiKey } of orderedKeys) {
    if (Date.now() >= deadlineAt - 5_000) {
      break
    }

    const runnableModels = models.filter((m) => !degradedModelsForCall.has(m))
    if (runnableModels.length === 0) {
      break
    }

    const cleanKey = apiKey.trim().replace(/["'\r\n]/g, '')
    let uploadedFile: GeminiFile | null = null

    try {
      // Upload large media ONCE per key and reuse across all fallback models on that key
      if (!useInline) {
        const uploadBudgetMs = Math.min(UPLOAD_TIMEOUT_MS, Math.max(15_000, deadlineAt - Date.now() - 15_000))
        const uploadRes = await uploadGeminiFile(cleanKey, { buffer, mimeType, displayName, timeoutMs: uploadBudgetMs })
        uploadedFile = uploadRes.file
        if (uploadedFile.state && uploadedFile.state !== GEMINI_FILE_STATE_ACTIVE) {
          const maxPollAttempts = Math.max(3, Math.min(20, Math.floor((deadlineAt - Date.now() - 15_000) / 1500)))
          uploadedFile = await waitForGeminiFile(cleanKey, uploadedFile.name, { attempts: maxPollAttempts })
        }
      }

      for (let mIdx = 0; mIdx < runnableModels.length; mIdx += 1) {
        const modelName = runnableModels[mIdx]
        if (degradedModelsForCall.has(modelName)) continue

        const modelRemainingMs = deadlineAt - Date.now()
        if (modelRemainingMs <= 5_000) {
          break
        }

        const t0 = Date.now()
        try {
          let rawResponseText = ''

          if (useInline && inlineBase64 !== null) {
            const payloadBody = JSON.stringify({
              contents: [
                {
                  parts: [
                    { text: prompt },
                    {
                      inlineData: {
                        mimeType,
                        data: inlineBase64
                      }
                    }
                  ]
                }
              ],
              safetySettings: PERMISSIVE_SAFETY_SETTINGS,
              generationConfig: buildGeminiGenerationConfig(modelName, 'application/json')
            })

            let inlineErr: unknown = null
            for (const targetHost of inlineHosts) {
              const hostRemainingMs = deadlineAt - Date.now()
              if (hostRemainingMs <= 4_000) {
                inlineErr = inlineErr || new Error('Transcription deadline exceeded.')
                break
              }
              const isLastHost = targetHost === inlineHosts[inlineHosts.length - 1]
              const perHostCapMs = !isLastHost ? 25_000 : 45_000
              const attemptTimeoutMs = Math.min(perHostCapMs, Math.max(5_000, hostRemainingMs - 1_000))

              try {
                const url = `https://${targetHost}/${GEMINI_API_VERSION}/models/${modelName}:generateContent`
                const res = await fetch(url, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-client': GEMINI_API_CLIENT,
                    'x-goog-api-key': cleanKey
                  },
                  body: payloadBody,
                  signal: AbortSignal.timeout(attemptTimeoutMs)
                })

                const data = await res.json().catch(() => ({}))
                if (!res.ok) {
                  const errMsg = data.error?.message || `Gemini HTTP ${res.status}`
                  const isProxyGatewayError =
                    !isLastHost &&
                    (!data.error?.message || res.status === 502 || res.status === 504 || res.status >= 520)
                  const apiErr = Object.assign(new Error(errMsg), { isDirectApiError: !isProxyGatewayError })
                  throw apiErr
                }
                rawResponseText = extractTextFromGenerateContentResponse(data)
                inlineErr = null
                break
              } catch (err) {
                inlineErr = err
                const isDirectApiError = Boolean((err as { isDirectApiError?: boolean })?.isDirectApiError)
                if (isLastHost || isDirectApiError) throw err
              }
            }
            if (inlineErr) throw inlineErr
          } else if (uploadedFile) {
            const genTimeoutMs = Math.min(60_000, Math.max(10_000, deadlineAt - Date.now() - 2_000))
            rawResponseText = await generateGeminiTranscript(cleanKey, {
              modelName,
              prompt,
              fileUri: uploadedFile.uri,
              mimeType: uploadedFile.mimeType || mimeType,
              timeoutMs: genTimeoutMs
            })
          }

          const structured = parseStructuredTranscriptText(rawResponseText)
          let text = structured?.text || ''
          const language = structured?.language || 'auto'

          if (!text && !/^\s*(?:```(?:json)?\s*)?\{\s*"(?:language|text|transcript)"/i.test(rawResponseText)) {
            text = rawResponseText.trim()
          }

          text = cleanKhmerText(text, options?.replacements)

          const latencyMs = Date.now() - t0
          // Validate transcript completeness with real duration, and NEVER discard a valid non-empty transcript
          const incompleteness = checkTranscriptIncompleteness(text, null, options?.durationSeconds || 0)
          const hasNextModel = runnableModels.slice(mIdx + 1).some((m) => !degradedModelsForCall.has(m))
          if (incompleteness.isIncomplete && text.trim()) {
            const wc = countTranscriptWords(text)
            if (!bestIncompleteResult || wc > bestIncompleteResult.wordCount) {
              bestIncompleteResult = { text, language, model: modelName, keyIndex: keyIdx, wordCount: wc, latencyMs }
            }
            if (hasNextModel && deadlineAt - Date.now() > 20_000) {
              console.warn(`[Gemini Transcribe] Model ${modelName} returned potentially incomplete transcript (${incompleteness.reason}); trying fallback model...`)
              continue
            }
          }

          recordKeySuccess(keyIdx, latencyMs)
          recordModelSuccess(modelName, latencyMs)

          return await finalizeKhmerResult({
            text,
            language,
            model: modelName,
            keyIndex: keyIdx,
            cleanKey,
            uploadedFile
          })
        } catch (err) {
          const latencyMs = Date.now() - t0
          lastError = err instanceof Error ? err : new Error(String(err))
          recordModelFailure({ model: modelName, error: lastError, latencyMs, skipTelegramAlert: true })
          console.warn(`[Gemini Transcribe] Failover from ${modelName} on Key #${keyIdx + 1}:`, lastError.message)
          const is429 = /429|resource_exhausted|rate limit|quota/i.test(lastError.message)
          const isInvalidKey = /api_key_invalid|invalid api key|api key not found/i.test(lastError.message)
          const is503OrTimeout =
            /503|service unavailable|high demand|overloaded|timeout|aborted/i.test(lastError.message) ||
            lastError.name === 'TimeoutError' ||
            lastError.name === 'AbortError'

          if ((is429 || isInvalidKey) && keys.length > 1) {
            recordKeyFailure(keyIdx, lastError)
            console.warn(`[Gemini Transcribe] Key #${keyIdx + 1} hit ${is429 ? '429 rate limit' : 'invalid key'}. Rotating immediately to next fleet key.`)
            break
          }

          if (is503OrTimeout) {
            // Model is currently overloaded or stalled across Google — do not repeat this model on subsequent keys in this call.
            degradedModelsForCall.add(modelName)
          }
        }
      }

      // If we already captured a valid transcript on this key (even if flagged potentially incomplete),
      // return it immediately rather than looping through remaining keys.
      if (bestIncompleteResult) {
        recordKeySuccess(bestIncompleteResult.keyIndex, bestIncompleteResult.latencyMs)
        recordModelSuccess(bestIncompleteResult.model, bestIncompleteResult.latencyMs)
        return await finalizeKhmerResult({
          text: bestIncompleteResult.text,
          language: bestIncompleteResult.language,
          model: bestIncompleteResult.model,
          keyIndex: bestIncompleteResult.keyIndex,
          cleanKey,
          uploadedFile
        })
      }
    } catch (uploadErr) {
      lastError = uploadErr instanceof Error ? uploadErr : new Error(String(uploadErr))
      recordKeyFailure(keyIdx, lastError)
      console.warn(`[Gemini Transcribe] Upload failed on Key #${keyIdx + 1}:`, lastError.message)
    } finally {
      if (uploadedFile) {
        deleteGeminiFile(cleanKey, uploadedFile.name).catch(() => {})
      }
    }
  }

  if (bestIncompleteResult) {
    recordKeySuccess(bestIncompleteResult.keyIndex, bestIncompleteResult.latencyMs)
    recordModelSuccess(bestIncompleteResult.model, bestIncompleteResult.latencyMs)
    return {
      text: cleanKhmerText(bestIncompleteResult.text, options?.replacements),
      language: bestIncompleteResult.language,
      model: bestIncompleteResult.model,
      keyIndex: bestIncompleteResult.keyIndex
    }
  }

  throw lastError || new Error('All Gemini API keys and models timed out or failed to transcribe audio.')
}

function isReasonableKhmerRevision(original: string, revised: string, minRatio = 0.72, maxRatio = 1.35): boolean {
  const origClean = original.trim()
  const revClean = revised.trim()
  if (!origClean || !revClean) return false
  const ratio = revClean.length / origClean.length
  return ratio >= minRatio && ratio <= maxRatio
}

/**
 * Audio-grounded Khmer verification pass:
 * Re-listens to the actual audio alongside the draft transcript to correct misheard Khmer words,
 * dropped syllables, wrong pronouns/numbers, and spelling/subscript errors without rewriting meaning.
 */
export async function verifyKhmerTranscriptWithAudio(
  apiKey: string,
  input: {
    draftText: string
    mimeType: string
    inlineBase64?: string | null
    fileUri?: string | null
    models?: string[]
    customVocabulary?: string[]
    replacements?: KhmerReplacementRule[]
    timeoutMs?: number
  }
): Promise<string | null> {
  if (!input.draftText?.trim() || (!input.inlineBase64 && !input.fileUri)) return null

  const cleanKey = apiKey.trim().replace(/["'\r\n]/g, '')
  const candidateModels = input.models?.length ? input.models : ['gemini-2.5-flash', 'gemini-3.5-flash-lite']
  const vocabHint = input.customVocabulary?.length
    ? `Use these exact spellings whenever heard: ${input.customVocabulary.map((v) => `"${v}"`).join(', ')}. `
    : ''

  const verifyPrompt = [
    'You are a native Cambodian (Khmer / ភាសាខ្មែរ) speech transcription auditor.',
    'Listen carefully to the attached audio from start to finish while reviewing the draft Khmer transcript below.',
    'Your ONLY job is to fix genuine speech-recognition mistakes by checking what is ACTUALLY spoken in the audio:',
    '- Fix phonetically misheard Khmer words, dropped syllables, wrong pronouns/numbers, and wrong Khmer spelling or subscripts (ជើង).',
    '- Preserve the exact paragraph structure (\\n\\n), sentence order, and speaker wording. Do NOT summarize, omit any sentence, or paraphrase words that were already heard correctly.',
    '- Keep natural Khmer spacing (join words continuously within phrases; spaces only at clause breaks, after ។, and around English words/numbers).',
    vocabHint,
    'Return strictly valid JSON with raw UTF-8 characters (no \\uXXXX escapes): {"text":"...corrected transcript..."}',
    '',
    'Draft transcript:',
    input.draftText
  ].filter(Boolean).join('\n')

  const mediaPart = input.inlineBase64
    ? { inlineData: { mimeType: input.mimeType, data: input.inlineBase64 } }
    : { fileData: { mimeType: input.mimeType, fileUri: input.fileUri as string } }

  const host = getGeminiApiHost()
  const hosts = host !== 'generativelanguage.googleapis.com'
    ? [host, 'generativelanguage.googleapis.com']
    : [host]
  const totalBudgetMs = Math.max(8_000, input.timeoutMs ?? 28_000)
  const deadlineAt = Date.now() + totalBudgetMs

  for (const rawModel of candidateModels) {
    if (Date.now() >= deadlineAt - 2_000) break
    const modelName = cleanGeminiModelName(rawModel) || DEFAULT_GEMINI_MODELS[0]
    const payloadBody = JSON.stringify({
      contents: [{ parts: [{ text: verifyPrompt }, mediaPart] }],
      safetySettings: PERMISSIVE_SAFETY_SETTINGS,
      generationConfig: buildGeminiGenerationConfig(modelName, 'application/json')
    })

    for (const targetHost of hosts) {
      const remaining = deadlineAt - Date.now()
      if (remaining <= 2_000) break
      const isLastHost = targetHost === hosts[hosts.length - 1]
      try {
        const res = await fetch(`https://${targetHost}/${GEMINI_API_VERSION}/models/${modelName}:generateContent`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-client': GEMINI_API_CLIENT,
            'x-goog-api-key': cleanKey
          },
          body: payloadBody,
          signal: AbortSignal.timeout(Math.min(!isLastHost ? 18_000 : 28_000, remaining))
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          const isProxyGatewayError = !isLastHost && (!data.error?.message || res.status === 502 || res.status === 504 || res.status >= 520)
          if (isProxyGatewayError) continue
          break
        }
        const rawText = extractTextFromGenerateContentResponse(data)
        const parsed = parseStructuredTranscriptText(rawText)
        const candidateText = cleanKhmerText(parsed?.text || '', input.replacements)
        if (isReasonableKhmerRevision(input.draftText, candidateText)) {
          return candidateText
        }
        return null
      } catch {
        if (isLastHost) break
      }
    }
  }

  return null
}

/**
 * Audio-grounded Khmer verification for timestamped Web segments.
 * Preserves exact start/end timestamps while correcting misheard Khmer words per segment.
 */
export async function verifyKhmerSegmentsWithAudio(
  apiKey: string,
  input: {
    segments: TranscriptSegment[]
    text: string
    mimeType: string
    inlineData?: Buffer | null
    fileUri?: string | null
    modelName?: string
    customVocabulary?: string[]
    replacements?: KhmerReplacementRule[]
    timeoutMs?: number
  }
): Promise<{ text: string; segments: TranscriptSegment[] } | null> {
  if (!input.segments.length || (!input.inlineData && !input.fileUri)) return null

  const cleanKey = apiKey.trim().replace(/["'\r\n]/g, '')
  const modelName = cleanGeminiModelName(input.modelName) || 'gemini-2.5-flash'
  const vocabHint = input.customVocabulary?.length
    ? `Use these exact spellings whenever heard: ${input.customVocabulary.map((v) => `"${v}"`).join(', ')}. `
    : ''

  const indexedDraft = input.segments.map((seg, i) => ({ i, text: seg.text }))
  const verifyPrompt = [
    'You are a native Cambodian (Khmer / ភាសាខ្មែរ) speech transcription auditor.',
    'Listen carefully to the attached audio from start to finish while checking each numbered Khmer transcript segment below.',
    'Fix ONLY genuine speech-recognition mistakes (misheard Khmer words, dropped syllables, wrong pronouns/numbers, invalid subscripts or spelling) based on what is ACTUALLY spoken in the audio.',
    'Keep the EXACT same number of segments in the EXACT same order (same index "i"). Do NOT merge, split, drop, summarize, or rewrite already-correct phrases.',
    'Keep natural Khmer spacing (join words continuously within phrases; spaces only at clause breaks, after ។, and around English words/numbers).',
    vocabHint,
    'Return strictly valid JSON with raw UTF-8 characters: {"segments":[{"i":0,"text":"corrected segment text"}]}',
    '',
    'Draft segments:',
    JSON.stringify(indexedDraft)
  ].filter(Boolean).join('\n')

  const mediaPart = input.inlineData
    ? { inlineData: { mimeType: input.mimeType, data: input.inlineData.toString('base64') } }
    : { fileData: { mimeType: input.mimeType, fileUri: input.fileUri as string } }

  const host = getGeminiApiHost()
  const hosts = host !== 'generativelanguage.googleapis.com'
    ? [host, 'generativelanguage.googleapis.com']
    : [host]
  const deadlineAt = Date.now() + Math.max(10_000, input.timeoutMs ?? 35_000)

  const payloadBody = JSON.stringify({
    contents: [{ parts: [{ text: verifyPrompt }, mediaPart] }],
    safetySettings: PERMISSIVE_SAFETY_SETTINGS,
    generationConfig: buildGeminiGenerationConfig(modelName, 'application/json')
  })

  for (const targetHost of hosts) {
    const remaining = deadlineAt - Date.now()
    if (remaining <= 2_000) break
    const isLastHost = targetHost === hosts[hosts.length - 1]
    try {
      const res = await fetch(`https://${targetHost}/${GEMINI_API_VERSION}/models/${modelName}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-client': GEMINI_API_CLIENT,
          'x-goog-api-key': cleanKey
        },
        body: payloadBody,
        signal: AbortSignal.timeout(Math.min(!isLastHost ? 20_000 : 35_000, remaining))
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const isProxyGatewayError = !isLastHost && (!data.error?.message || res.status === 502 || res.status === 504 || res.status >= 520)
        if (isProxyGatewayError) continue
        return null
      }
      const rawText = extractTextFromGenerateContentResponse(data)
      const cleanedJson = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
      const parsed = JSON.parse(cleanedJson) as { segments?: Array<{ i?: number; text?: string }> }
      if (!Array.isArray(parsed?.segments) || parsed.segments.length !== input.segments.length) {
        return null
      }

      const revisedSegments: TranscriptSegment[] = input.segments.map((orig, idx) => {
        const item = parsed.segments?.find((s) => s.i === idx) ?? parsed.segments?.[idx]
        const candidate = typeof item?.text === 'string' ? cleanKhmerText(item.text.trim(), input.replacements) : ''
        if (!candidate || !isReasonableKhmerRevision(orig.text, candidate, 0.55, 1.55)) {
          return { ...orig, text: cleanKhmerText(orig.text, input.replacements) }
        }
        return {
          ...orig,
          text: candidate,
          words: candidate === orig.text ? orig.words : undefined
        }
      })

      const revisedText = revisedSegments.map((s) => s.text).join('\n\n')
      if (!isReasonableKhmerRevision(input.text, revisedText)) {
        return null
      }
      return { text: revisedText, segments: revisedSegments }
    } catch {
      if (isLastHost) return null
    }
  }

  return null
}

/**
 * Strictly constrained Khmer orthography & subscript pass when no audio is available
 * (e.g. fixing an older transcript opened from History). Only corrects clear spelling/subscript
 * mistakes and saved glossary terms; refuses to rewrite or invent words.
 */
export async function proofreadKhmerOrthography(
  apiKey: string,
  input: {
    segments: TranscriptSegment[]
    text: string
    customVocabulary?: string[]
    replacements?: KhmerReplacementRule[]
    timeoutMs?: number
  }
): Promise<{ text: string; segments: TranscriptSegment[] }> {
  const preCleanedSegments = input.segments.map((seg) => {
    const cleaned = cleanKhmerText(seg.text, input.replacements)
    return { ...seg, text: cleaned, words: cleaned === seg.text ? seg.words : undefined }
  })
  const preCleanedText = preCleanedSegments.length
    ? preCleanedSegments.map((s) => s.text).join('\n\n')
    : cleanKhmerText(input.text, input.replacements)

  if (!hasKhmerScript(preCleanedText)) {
    return { text: preCleanedText, segments: preCleanedSegments }
  }

  const cleanKey = apiKey.trim().replace(/["'\r\n]/g, '')
  const vocabHint = input.customVocabulary?.length
    ? `Preferred exact spellings: ${input.customVocabulary.map((v) => `"${v}"`).join(', ')}. `
    : ''

  const indexed = preCleanedSegments.length
    ? preCleanedSegments.map((seg, i) => ({ i, text: seg.text }))
    : [{ i: 0, text: preCleanedText }]

  const prompt = [
    'You are a conservative Cambodian (Khmer / ភាសាខ្មែរ) orthography proofreader.',
    'Fix ONLY unmistakable Khmer spelling mistakes, invalid subscripts (ជើង), and clearly broken ASR typos (like នាក់→អ្នក when used as "you", វាំពុង→វាកំពុង, សីទីម៉ែត្រ→សង់ទីម៉ែត្រ, អបបរមា→អប្បបរមា).',
    'STRICT RULE: If you are not 95% sure a word is a typo, DO NOT change it. Never guess or replace valid Khmer words with synonyms, and never add or delete sentences.',
    vocabHint,
    'Return strictly valid JSON: {"segments":[{"i":0,"text":"..."}]}',
    '',
    JSON.stringify(indexed)
  ].filter(Boolean).join('\n')

  const host = getGeminiApiHost()
  const hosts = host !== 'generativelanguage.googleapis.com'
    ? [host, 'generativelanguage.googleapis.com']
    : [host]

  for (const modelName of ['gemini-2.5-flash', 'gemini-3.5-flash-lite']) {
    const payloadBody = JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      safetySettings: PERMISSIVE_SAFETY_SETTINGS,
      generationConfig: buildGeminiGenerationConfig(modelName, 'application/json')
    })

    for (const targetHost of hosts) {
      const isLastHost = targetHost === hosts[hosts.length - 1]
      try {
        const res = await fetch(`https://${targetHost}/${GEMINI_API_VERSION}/models/${modelName}:generateContent`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-client': GEMINI_API_CLIENT,
            'x-goog-api-key': cleanKey
          },
          body: payloadBody,
          signal: AbortSignal.timeout(Math.min(!isLastHost ? 12_000 : 18_000, input.timeoutMs ?? 20_000))
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          const isProxyGatewayError = !isLastHost && (!data.error?.message || res.status === 502 || res.status === 504 || res.status >= 520)
          if (isProxyGatewayError) continue
          break
        }
        const rawText = extractTextFromGenerateContentResponse(data)
        const cleanedJson = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
        const parsed = JSON.parse(cleanedJson) as { segments?: Array<{ i?: number; text?: string }> }
        if (!Array.isArray(parsed?.segments) || parsed.segments.length !== indexed.length) {
          return { text: preCleanedText, segments: preCleanedSegments }
        }

        if (!preCleanedSegments.length) {
          const candidate = cleanKhmerText(String(parsed.segments[0]?.text || '').trim(), input.replacements)
          return {
            text: isReasonableKhmerRevision(preCleanedText, candidate, 0.85, 1.15) ? candidate : preCleanedText,
            segments: []
          }
        }

        const revisedSegments: TranscriptSegment[] = preCleanedSegments.map((orig, idx) => {
          const item = parsed.segments?.find((s) => s.i === idx) ?? parsed.segments?.[idx]
          const candidate = typeof item?.text === 'string' ? cleanKhmerText(item.text.trim(), input.replacements) : ''
          if (!candidate || !isReasonableKhmerRevision(orig.text, candidate, 0.82, 1.18)) {
            return orig
          }
          return { ...orig, text: candidate, words: candidate === orig.text ? orig.words : undefined }
        })
        return {
          text: revisedSegments.map((s) => s.text).join('\n\n'),
          segments: revisedSegments
        }
      } catch {
        if (isLastHost) break
      }
    }
  }

  return { text: preCleanedText, segments: preCleanedSegments }
}

/**
 * Translates a completed transcript into natural Khmer or English while preserving paragraph breaks and speaker labels.
 */
export async function translateTranscriptWithGemini(
  text: string,
  targetLanguage: 'Khmer' | 'English',
  options?: {
    preferredKeyIndex?: number
    timeoutMs?: number
    replacements?: KhmerReplacementRule[]
  }
): Promise<string | null> {
  const cleanSource = text.trim()
  if (!cleanSource) return null

  const keys = getConfiguredKeys()
  if (keys.length === 0) return null

  const { getOptimalKeyOrder, getOptimalModelOrder } = await import('./fleet')
  const orderedKeys = getOptimalKeyOrder(options?.preferredKeyIndex, keys).slice(0, 3)
  const candidateModels = getOptimalModelOrder(undefined, { preferAccuracy: true }).slice(0, 3)

  const targetInstructions = targetLanguage === 'Khmer'
    ? 'Translate accurately and naturally into standard modern Cambodian Khmer (ភាសាខ្មែរ, Chuon Nath orthography). Join Khmer words continuously within phrases (do NOT put spaces between every single Khmer word; use spaces only at clause breaks, after ។, and around English words/numbers).'
    : 'Translate accurately and naturally into fluent, idiomatic English.'

  const prompt = [
    `You are an expert Khmer ↔ English translator.`,
    targetInstructions,
    'Preserve paragraph breaks (\\n\\n) and any speaker labels (e.g. "Speaker 1:"). Do NOT omit sentences or add commentary.',
    'Return ONLY the translated text directly (no markdown fences, no intro or notes).',
    '',
    'Transcript:',
    cleanSource
  ].join('\n')

  const host = getGeminiApiHost()
  const hosts = host !== 'generativelanguage.googleapis.com'
    ? [host, 'generativelanguage.googleapis.com']
    : [host]
  const deadlineAt = Date.now() + Math.max(8_000, options?.timeoutMs ?? 25_000)

  for (const { key: apiKey } of orderedKeys) {
    if (Date.now() >= deadlineAt - 2_000) break
    const cleanKey = apiKey.trim().replace(/["'\r\n]/g, '')

    for (const rawModel of candidateModels) {
      if (Date.now() >= deadlineAt - 2_000) break
      const modelName = cleanGeminiModelName(rawModel) || DEFAULT_GEMINI_MODELS[0]
      const payloadBody = JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        safetySettings: PERMISSIVE_SAFETY_SETTINGS,
        generationConfig: buildGeminiGenerationConfig(modelName)
      })

      for (const targetHost of hosts) {
        const remaining = deadlineAt - Date.now()
        if (remaining <= 2_000) break
        const isLastHost = targetHost === hosts[hosts.length - 1]
        try {
          const res = await fetch(`https://${targetHost}/${GEMINI_API_VERSION}/models/${modelName}:generateContent`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-client': GEMINI_API_CLIENT,
              'x-goog-api-key': cleanKey
            },
            body: payloadBody,
            signal: AbortSignal.timeout(Math.min(!isLastHost ? 12_000 : 20_000, remaining))
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) {
            const isProxyGatewayError = !isLastHost && (!data.error?.message || res.status === 502 || res.status === 504 || res.status >= 520)
            if (isProxyGatewayError) continue
            break
          }
          const translated = extractTextFromGenerateContentResponse(data).trim()
          if (translated) {
            return targetLanguage === 'Khmer'
              ? cleanKhmerText(translated, options?.replacements)
              : translated
          }
        } catch {
          if (isLastHost) break
        }
      }
    }
  }

  return null
}


