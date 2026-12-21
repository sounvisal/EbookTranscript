import { cleanGeminiModelName, DEFAULT_GEMINI_MODELS, getConfiguredKeys, getConfiguredModels } from './geminiConfig'
import { getOperationsSettings, SafeModeError } from './operations'
import { randomBytes } from 'node:crypto'
import { checkTranscriptIncompleteness, normalizeKhmerSpacing, parseStructuredTranscriptText } from './transcript'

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
    temperature: 0.1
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

  const orderedKeys = getOptimalKeyOrder(preferredIdx, keys)
  const models = operations.model === 'auto'
    ? getOptimalModelOrder(options?.durationSeconds)
    : [operations.model, ...getConfiguredModels().filter((m) => m !== operations.model)]

  const prompt = [
    'You are an expert multilingual audio transcription AI specialized in automatic language detection (Khmer / ភាសាខ្មែរ, English, and bilingual speech) and noisy audio extraction.',
    'Listen carefully to the entire audio from the very beginning to the absolute end.',
    '1. AUTOMATIC LANGUAGE DETECTION: Detect the spoken language. If the audio is in Khmer, set language to "Khmer". If in English, set language to "English". If bilingual mixed speech, set language to "Khmer / English".',
    '2. VERBATIM SPEECH ACCURACY & KHMER ORTHOGRAPHY: Transcribe every spoken word accurately in the native script. For Khmer speech, output natural Khmer script (អក្សរខ្មែរ) WITHOUT putting spaces between every individual word—join words continuously within phrases (e.g. "ធ្លាប់ឃើញវីដេអូទឹកសមុទ្រ" instead of "ធ្លាប់ ឃើញ វីដេអូ ទឹក សមុទ្រ"), using spaces only at natural clause/phrase pauses, after sentence punctuation (។), and around English words or numbers. Attach punctuation (។, ៗ, ?, !) directly with no space before it. For English speech, output English.',
    '3. HIGH-SENSITIVITY: Transcribe verbatim even with background music, sound effects, noise, quiet speech, singing, or fast speaking.',
    '4. COMPLETE RECORDING CONTINUITY & COMPILATIONS: Transcribe the entire duration verbatim from start to finish without stopping. For compilations or countdowns (e.g. "Number 10" down to "Number 1" or Khmer countdowns), you MUST transcribe all entries completely all the way through the final #1 item and conclusion without stopping at intermediate pauses.',
    '5. CLEAN PARAGRAPH STRUCTURE: Organize the spoken narrative into clean, well-spaced paragraphs separated by blank lines (\\n\\n). Group coherent sentences or thoughts together (every 2-4 sentences per paragraph) instead of outputting one single unbroken wall of text. For storytelling, dialogue, or news commentary, begin a new paragraph whenever the topic, scene, or speaker shifts.',
    'Format strictly as valid JSON with raw UTF-8 Unicode characters directly (never \\uXXXX escape sequences) using this exact shape:',
    '{"language":"Khmer","text":"First paragraph of transcript.\\n\\nSecond paragraph of transcript."}',
    'Only return empty text if the audio is 100% complete dead silence or pure instrumental music with zero human words.'
  ].join(' ')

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

          text = normalizeKhmerSpacing(text)

          const latencyMs = Date.now() - t0
          // Validate transcript completeness with real duration, and NEVER discard a valid non-empty transcript
          const incompleteness = checkTranscriptIncompleteness(text, null, options?.durationSeconds || 0)
          const hasNextModel = runnableModels.slice(mIdx + 1).some((m) => !degradedModelsForCall.has(m))
          if (incompleteness.isIncomplete && text.trim()) {
            const wc = text.trim().split(/\s+/).filter(Boolean).length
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

          return { text, language, model: modelName, keyIndex: keyIdx }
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
        return {
          text: bestIncompleteResult.text,
          language: bestIncompleteResult.language,
          model: bestIncompleteResult.model,
          keyIndex: bestIncompleteResult.keyIndex
        }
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
      text: bestIncompleteResult.text,
      language: bestIncompleteResult.language,
      model: bestIncompleteResult.model,
      keyIndex: bestIncompleteResult.keyIndex
    }
  }

  throw lastError || new Error('All Gemini API keys and models timed out or failed to transcribe audio.')
}

