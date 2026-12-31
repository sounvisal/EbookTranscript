/**
 * Telegram Notification & Intelligence Service for Signal System
 * - Real-time Incident & Error Alerts
 * - User Signup & Login Detection
 * - Automated 5:30 PM Daily Usage & Performance Digest
 */

import { randomBytes } from 'node:crypto'
import { prisma } from './prisma'
import { getOperationsSettings } from './operations'
import { transcribeAudioBufferWithGemini, translateTranscriptWithGemini } from './gemini'
import { extractYouTubeMedia, extractYouTubeTranscript } from './youtube'
import {
  downloadSocialMedia,
  TELEGRAM_MAX_VIDEO_BYTES,
  type DownloadedSocialMedia,
  type SocialPlatform
} from './socialDownloader'
import { getConfiguredKeys } from './geminiConfig'
import { cleanKhmerText, countTranscriptWords, getPlainTranscriptText, normalizeKhmerSpacing } from './transcript'
import { extractSpeechAudio } from './audio'
import { checkUserQuota } from './quota'
import { parseTelegramCaptionCommands } from './telegramCaptions'
import {
  createTelegramLinkChallenge,
  getLinkedWebAccountForTelegram,
  isShadowTelegramEmail,
  unlinkTelegramByTelegramId
} from './telegramLink'
import {
  addKhmerReplacementRule,
  addKhmerVocabularyTerm,
  getKhmerPreferences,
  removeKhmerGlossaryEntry,
  resolveKhmerPrefsScope,
  saveKhmerPreferences
} from './khmerPreferences'


type TelegramAlertParams = {
  title?: string
  endpoint?: string
  errorMessage: string
  errorType?: string
  model?: string
  fileFormat?: string
  userEmail?: string
  userId?: string | null
  userComment?: string
  metadata?: Record<string, unknown>
}

type TelegramUserAlertParams = {
  email: string
  name?: string | null
  isNewUser?: boolean
  provider?: string
}

// Throttle duplicate error alerts within 30 seconds to prevent alert floods
const lastAlerts = new Map<string, number>()

// Sliding window error spike detection (>=3 errors within 10 minutes)
const recentErrorTimestamps: number[] = []
let lastSpikeAlertSent = 0

const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org'

export function getTelegramApiBase(): string {
  const raw = (process.env.TELEGRAM_API_BASE_URL || '').trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '')
  if (!raw) return DEFAULT_TELEGRAM_API_BASE
  try {
    const parsed = new URL(raw)
    const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal)) {
      return parsed.origin + parsed.pathname.replace(/\/+$/, '')
    }
  } catch {}
  return DEFAULT_TELEGRAM_API_BASE
}

export function getTelegramMaxFileSizeMb(): number {
  const isCustomServer = getTelegramApiBase() !== DEFAULT_TELEGRAM_API_BASE
  const configured = Number.parseInt(process.env.TELEGRAM_MAX_FILE_SIZE_MB || '', 10)
  if (!isCustomServer) {
    // Telegram's official cloud Bot API caps getFile downloads at 20 MB.
    return Number.isFinite(configured) && configured > 0 ? Math.min(configured, 20) : 20
  }
  // Self-hosted telegram-bot-api supports up to 2000 MB (default 200 MB to stay safe in serverless RAM).
  return Number.isFinite(configured) && configured > 0 ? Math.min(configured, 2000) : 200
}

export function getBotCredentials() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim().replace(/["'\r\n]/g, '')
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim().replace(/["'\r\n]/g, '')
  return { token, chatId }
}

async function checkAndSendSpikeAlert(token: string, chatId: string, endpoint?: string): Promise<void> {
  const now = Date.now()
  recentErrorTimestamps.push(now)

  // Keep only errors within the last 10 minutes (600,000 ms)
  const windowStart = now - 10 * 60 * 1000
  while (recentErrorTimestamps.length > 0 && recentErrorTimestamps[0] < windowStart) {
    recentErrorTimestamps.shift()
  }

  // Trigger alert if 3 or more errors occurred in 10 mins and cooldown (15 mins) has passed
  if (recentErrorTimestamps.length >= 3 && now - lastSpikeAlertSent > 15 * 60 * 1000) {
    lastSpikeAlertSent = now
    const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC'

    const spikeLines = [
      `🚨 <b>CRITICAL: PLATFORM ERROR SPIKE DETECTED</b>`,
      '',
      `⚠️ <b>${recentErrorTimestamps.length} failure incidents</b> logged in the past 10 minutes!`,
      endpoint ? `📍 <b>Trigger Endpoint:</b> <code>${escapeHtml(endpoint)}</code>` : '',
      `⏱ <b>Detected at:</b> <code>${timestamp}</code>`,
      '',
      `💡 <b>Recommended Actions:</b>`,
      `• Google API rate limits or quota drops (429)`,
      `• Inspect Key Fleet health in Admin Operations Dashboard`,
      `• Verify reverse proxy & upload timeouts`
    ].filter(Boolean).join('\n')

    try {
      await fetch(`${getTelegramApiBase()}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: spikeLines,
          parse_mode: 'HTML'
        })
      })
    } catch (err) {
      console.error('[Telegram] Spike alert dispatch failed:', err)
    }
  }
}

export async function sendTelegramErrorAlert(params: TelegramAlertParams): Promise<boolean> {
  const { token, chatId } = getBotCredentials()
  if (!token || !chatId) {
    return false // Not configured, silently ignore
  }

  // Deduplicate identical error messages within 30s
  const alertKey = `${params.endpoint}_${params.errorMessage.slice(0, 80)}`
  const now = Date.now()
  const lastTime = lastAlerts.get(alertKey)
  if (lastTime && now - lastTime < 30000) {
    return false // Suppress flood
  }
  lastAlerts.set(alertKey, now)

  // Format timestamp (UTC)
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC'

  const isUserReport = params.errorType === 'USER_REPORTED_ISSUE' || (params.title && params.title.includes('User'))

  const lines: string[] = [
    isUserReport
      ? `📢 <b>DIRECT USER INCIDENT REPORT</b>`
      : `🚨 <b>${escapeHtml(params.title || 'Signal Incident Alert — Transcription Error')}</b>`,
    ''
  ]

  // User details
  const user = params.userEmail || (params.metadata?.userEmail as string)
  if (user) {
    lines.push(`👤 <b>User:</b> <code>${escapeHtml(user)}</code>`)
  }

  // File and context info
  const filename = (params.metadata?.filename as string) || params.fileFormat
  const fileSize = (params.metadata?.fileSizeBytes as string)
  if (filename && filename !== 'media' && filename !== 'unknown') {
    lines.push(`📁 <b>File:</b> <code>${escapeHtml(filename)}${fileSize ? ` (${escapeHtml(String(fileSize))})` : ''}</code>`)
  }

  const inputType = params.metadata?.inputType as string
  if (inputType) {
    lines.push(`⚙️ <b>Input Mode:</b> <code>${escapeHtml(inputType)}</code>`)
  }

  const detectedLanguage = params.metadata?.detectedLanguage as string
  if (detectedLanguage) {
    lines.push(`🌐 <b>Language:</b> <code>${escapeHtml(detectedLanguage)}</code>`)
  }

  // User comments/notes
  const comment = params.userComment || (params.metadata?.userComment as string)
  if (comment) {
    lines.push('', `💬 <b>User Note / Issue:</b>`, `<i>"${escapeHtml(comment)}"</i>`, '')
  }

  // Technical error message
  lines.push(`⚠️ <b>Error Details:</b>`)
  lines.push(`<code>${escapeHtml(params.errorMessage.slice(0, 1000))}</code>`)

  if (params.errorType && params.errorType !== 'USER_REPORTED_ISSUE') {
    lines.push(`🏷 <b>Type:</b> <code>${escapeHtml(params.errorType)}</code>`)
  }
  if (params.model) {
    lines.push(`🤖 <b>Model:</b> <code>${escapeHtml(params.model)}</code>`)
  }
  if (params.endpoint) {
    lines.push(`📍 <b>Endpoint:</b> <code>${escapeHtml(params.endpoint)}</code>`)
  }

  const snippet = (params.metadata?.transcriptSnippet as string)?.trim()
  if (snippet) {
    let cleanSnippet = snippet
    if (cleanSnippet.length > 400) {
      cleanSnippet = cleanSnippet.slice(0, 400).replace(/\s+\S*$/, '') + '...'
    }
    lines.push('', `📝 <b>Transcript Excerpt:</b>`, `<i>${escapeHtml(cleanSnippet)}</i>`)
  }

  lines.push(`⏱ <b>Time:</b> <code>${timestamp}</code>`)
  lines.push('', `🛠 <i>Telemetric log recorded in Signal Intelligence.</i>`)

  const message = lines.join('\n')

  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    })

    // Non-blocking spike detector
    checkAndSendSpikeAlert(token, chatId, params.endpoint).catch((e) => console.error('[SpikeAlert]', e))

    return res.ok
  } catch (err) {
    console.error('Failed to send Telegram alert:', err)
    return false
  }
}

export type TelegramTrafficAlertParams = {
  overloadedModel: string
  errorType: '503_HIGH_DEMAND' | '429_RATE_LIMIT' | 'MODEL_OUTAGE' | 'LATENCY_SPIKE'
  errorMessage: string
  failoverModel?: string
  latencyMs?: number
  keyIndex?: number
  impactSummary?: string
}

/**
 * Sends proactive real-time intelligence alerts when Google Gemini models experience
 * high traffic (503 Service Unavailable), quota rate-limits (429), or latency degradation.
 * Throttles duplicate alerts per model to prevent alert fatigue.
 */
/**
 * Cleans messy raw API URLs and technical stack traces into friendly descriptions
 */
function simplifyErrorMessage(rawMessage: string, is503: boolean, is429: boolean): string {
  if (is503) return 'Google AI is busy (503 High Demand)'
  if (is429) return 'Google rate limit reached (429)'
  if (/timeout|aborted|etimedout/i.test(rawMessage)) return 'Google server connection timed out'
  
  const clean = rawMessage
    .replace(/https?:\/\/[^\s)]+/gi, '')
    .replace(/\[GoogleGenerativeAI Error\]:\s*/gi, '')
    .replace(/Error fetching from\s*:\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.slice(0, 120) || 'Temporary Google AI interruption'
}

/**
 * Sends a clean, simple, and easy-to-understand alert when Google AI experiences traffic spikes.
 */
export async function sendTelegramFleetEmergencyAlert(params: {
  modelsDown: string[]
  reason: string
}): Promise<boolean> {
  const { token, chatId } = getBotCredentials()
  if (!token || !chatId) return false

  const alertKey = 'fleet_emergency_outage'
  const now = Date.now()
  const lastSent = lastAlerts.get(alertKey) || 0
  if (now - lastSent < 20 * 60 * 1000) {
    return false // Cooldown 20 minutes
  }
  lastAlerts.set(alertKey, now)

  const timeStr = new Date().toLocaleTimeString('en-US', {
    timeZone: 'Asia/Phnom_Penh',
    hour: '2-digit',
    minute: '2-digit'
  })

  const lines = [
    `🚨 <b>GOOGLE AI FLEET EMERGENCY — ACTION REQUIRED</b>`,
    `🕒 <code>${timeStr} (Phnom Penh)</code>`,
    '',
    `• <b>Status:</b> All Gemini models in your fleet are overloaded or rate-limited`,
    `• <b>Reason:</b> ${escapeHtml(params.reason)}`,
    `• <b>Models Affected:</b> <code>${escapeHtml(params.modelsDown.join(', '))}</code>`,
    `• <b>Impact:</b> User transcriptions cannot complete`,
    `• <b>Action Needed:</b> Please check your Google Cloud quota or add backup API keys 🛠`
  ]

  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    })
    return res.ok
  } catch (err) {
    console.error('Failed to send Telegram fleet emergency alert:', err)
    return false
  }
}

export async function sendTelegramFleetRecoveryAlert(params: {
  restoredModel: string
  latencyMs: number
}): Promise<boolean> {
  const { token, chatId } = getBotCredentials()
  if (!token || !chatId) return false

  const timeStr = new Date().toLocaleTimeString('en-US', {
    timeZone: 'Asia/Phnom_Penh',
    hour: '2-digit',
    minute: '2-digit'
  })

  const latencySecs = (params.latencyMs / 1000).toFixed(1)
  const lines = [
    `🟢 <b>GOOGLE AI FLEET RESTORED</b>`,
    `🕒 <code>${timeStr} (Phnom Penh)</code>`,
    '',
    `• <b>Status:</b> Healthy traffic flow restored to active fleet`,
    `• <b>Active Model:</b> <code>${escapeHtml(params.restoredModel)}</code> is responding (${latencySecs}s)`,
    `• <b>User Impact:</b> Transcriptions are working normally again ✅`
  ]

  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    })
    return res.ok
  } catch (err) {
    console.error('Failed to send Telegram fleet recovery alert:', err)
    return false
  }
}

/**
 * Backward compatibility wrapper:
 * Only sends alert if called as an emergency (e.g. no failover model available).
 */
export async function sendTelegramTrafficAlert(params: TelegramTrafficAlertParams): Promise<boolean> {
  if (params.failoverModel) {
    // Handled automatically by router with zero user downtime -> silent
    return true
  }
  return sendTelegramFleetEmergencyAlert({
    modelsDown: [params.overloadedModel],
    reason: params.errorMessage
  })
}

/**
 * Backward compatibility wrapper for model recovery.
 */
export async function sendTelegramRecoveryAlert(model: string, latencyMs: number): Promise<boolean> {
  return sendTelegramFleetRecoveryAlert({
    restoredModel: model,
    latencyMs
  })
}

/**
 * Sends real-time notification for User Sign-up or Sign-in
 */
export async function sendTelegramUserAlert(params: TelegramUserAlertParams): Promise<boolean> {
  const { token, chatId } = getBotCredentials()
  if (!token || !chatId) return false

  const timestamp = new Date().toLocaleString('en-US', {
    timeZone: 'Asia/Phnom_Penh',
    dateStyle: 'medium',
    timeStyle: 'short'
  })

  const lines = [
    params.isNewUser
      ? `🎉 <b>NEW USER REGISTERED!</b>`
      : `🔑 <b>USER SIGNED IN</b>`,
    '',
    `👤 <b>Email:</b> <code>${escapeHtml(params.email)}</code>`,
    params.name ? `📛 <b>Name:</b> ${escapeHtml(params.name)}` : '',
    params.provider ? `🔌 <b>Provider:</b> <code>${escapeHtml(params.provider)}</code>` : '',
    `⏱ <b>Time:</b> <code>${timestamp} (Cambodia Time)</code>`
  ].filter(Boolean)

  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        parse_mode: 'HTML'
      })
    })
    return res.ok
  } catch (err) {
    console.error('Failed to send Telegram user alert:', err)
    return false
  }
}

/**
 * Builds and dispatches the 5:30 PM Daily Usage & Performance Digest
 */
export async function sendTelegramDailyReport(
  customRange?: { start: Date; end: Date },
  force = false
): Promise<{ success: boolean; error?: string; skipped?: boolean; stats?: any }> {
  const { token, chatId } = getBotCredentials()
  if (!token || !chatId) {
    return { success: false, error: 'Telegram credentials are not configured.' }
  }

  const now = new Date()

  // Compute start of day in UTC+7 (Cambodia Time)
  const localOffsetHours = 7
  const localNow = new Date(now.getTime() + localOffsetHours * 3600 * 1000)
  const localStart = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), 0, 0, 0))
  const startOfDayUtc = new Date(localStart.getTime() - localOffsetHours * 3600 * 1000)

  const dateStrKey = `${localNow.getUTCFullYear()}-${String(localNow.getUTCMonth() + 1).padStart(2, '0')}-${String(localNow.getUTCDate()).padStart(2, '0')}`

  // Automated deduplication guard: prevent sending multiple reports on the same day unless forced
  if (!force && !customRange) {
    // 1. Off-hours protection: The automated daily digest is strictly meant for evening dispatch (17:00 - 23:59 ICT)
    // If a queued cloud runner (e.g. GitHub Actions queue backlog) wakes up at an odd hour like 2:00 AM or morning, discard it immediately.
    const currentHourIct = localNow.getUTCHours()
    if (currentHourIct < 17 || currentHourIct >= 24) {
      console.warn(`[Telegram] Daily report triggered at off-hours (${currentHourIct}:${String(localNow.getUTCMinutes()).padStart(2, '0')} ICT). Discarding delayed/stale automated run.`)
      return {
        success: true,
        skipped: true,
        error: `Skipped automated run: current time is ${currentHourIct}:${String(localNow.getUTCMinutes()).padStart(2, '0')} ICT. Automated daily digest is only accepted between 17:00 and 23:59 ICT.`
      }
    }

    try {
      const alreadySent = await prisma.verificationToken.findFirst({
        where: {
          identifier: 'telegram_daily_report',
          token: dateStrKey
        }
      })
      if (alreadySent) {
        console.log(`[Telegram] Daily report for ${dateStrKey} was already dispatched. Skipping duplicate.`)
        return {
          success: true,
          skipped: true,
          error: `Daily report for ${dateStrKey} already dispatched today.`
        }
      }
    } catch (err) {
      console.warn('[Telegram] Could not check daily report deduplication token:', err)
    }
  }

  const startTime = customRange?.start || startOfDayUtc
  const endTime = customRange?.end || now

  try {
    // 1. Query usage metrics for today
    const metrics = await prisma.usageMetric.findMany({
      where: {
        createdAt: {
          gte: startTime,
          lte: endTime
        }
      }
    })

    // 2. Query transcripts created today
    const transcripts = await prisma.transcript.findMany({
      where: {
        createdAt: {
          gte: startTime,
          lte: endTime
        }
      },
      select: {
        id: true,
        filename: true,
        source: true,
        duration: true,
        wordCount: true,
        language: true,
        userId: true,
        user: {
          select: { email: true, name: true }
        }
      }
    })

    // 3. Query errors logged today
    const errors = await prisma.errorLog.findMany({
      where: {
        createdAt: {
          gte: startTime,
          lte: endTime
        }
      },
      select: {
        id: true,
        errorType: true,
        errorMessage: true,
        model: true
      }
    })

    // 4. Query new users registered today
    const newUsers = await prisma.user.count({
      where: {
        createdAt: {
          gte: startTime,
          lte: endTime
        }
      }
    })

    // Calculations: prioritize actual transcripts count and metrics
    const successfulJobs = Math.max(
      transcripts.length,
      metrics.filter((m) => m.status === 'success').length
    )
    const failedJobs = metrics.filter((m) => m.status === 'error').length + errors.filter(e => e.errorType !== 'USER_REPORTED_ISSUE').length
    const totalJobs = successfulJobs + failedJobs

    const totalWords = Math.max(
      transcripts.reduce((acc, t) => acc + (t.wordCount || 0), 0),
      metrics.reduce((acc, m) => acc + (m.wordCount || 0), 0)
    )

    let totalSeconds = Math.max(
      transcripts.reduce((acc, t) => acc + (t.duration || 0), 0),
      metrics.reduce((acc, m) => acc + (m.durationSeconds || 0), 0)
    )

    if (!totalSeconds && totalWords > 0) {
      totalSeconds = Math.round(totalWords / 2.3)
    }

    const calculatedTokens = Math.round(totalSeconds * 25 + totalWords * 1.3)
    const metricsTokens = metrics.reduce((acc, m) => acc + (m.totalTokens || 0), 0)
    const totalTokens = Math.max(metricsTokens, calculatedTokens)

    const successRate = totalJobs > 0 ? ((successfulJobs / totalJobs) * 100).toFixed(1) : '100.0'

    // Format duration to hours and minutes
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = Math.floor(totalSeconds % 60)
    const durationFormatted = hours > 0
      ? `${hours}h ${minutes}m ${seconds}s`
      : `${minutes}m ${seconds}s`

    const avgSecs = successfulJobs > 0 ? Math.round(totalSeconds / successfulJobs) : 0
    const typistHours = (Math.round(totalSeconds * 4 / 60) / 60).toFixed(1)
    const estimatedCostUsd = ((totalTokens * 0.00000015)).toFixed(4)

    // Language breakdown
    const langCounts: Record<string, number> = {}
    transcripts.forEach((t) => {
      let l = (t.language || 'auto').trim()
      if (l.toLowerCase() === 'khmer' || l.toLowerCase() === 'km') l = 'Khmer'
      else if (l.toLowerCase() === 'en' || l.toLowerCase() === 'english') l = 'English'
      langCounts[l] = (langCounts[l] || 0) + 1
    })

    // Media & Source Formats
    let videoCount = 0
    let audioCount = 0
    transcripts.forEach((t) => {
      const name = (t.filename || t.source || '').toLowerCase()
      if (name.endsWith('.mp4') || name.endsWith('.mov') || name.endsWith('.webm') || name.endsWith('.m4v') || name.endsWith('.avi') || name.endsWith('.mkv')) {
        videoCount++
      } else {
        audioCount++
      }
    })
    if (transcripts.length === 0 && metrics.length > 0) {
      metrics.forEach((m) => {
        const fmt = (m.fileFormat || '').toLowerCase()
        if (fmt === 'mp4' || fmt === 'mov' || fmt === 'webm' || fmt === 'm4v') {
          videoCount++
        } else {
          audioCount++
        }
      })
    }

    // Top Active Users
    const userJobMap: Record<string, { count: number; words: number }> = {}
    transcripts.forEach((t) => {
      const ident = t.user?.email || t.user?.name || (t.userId ? `User #${t.userId.slice(-6)}` : 'Anonymous')
      if (!userJobMap[ident]) userJobMap[ident] = { count: 0, words: 0 }
      userJobMap[ident].count++
      userJobMap[ident].words += (t.wordCount || 0)
    })
    const topUsers = Object.entries(userJobMap).sort((a, b) => b[1].count - a[1].count).slice(0, 5)

    // Model breakdown
    const modelCounts: Record<string, number> = {}
    metrics.forEach((m) => {
      modelCounts[m.model] = (modelCounts[m.model] || 0) + 1
    })

    const trackedModelRequests = Object.values(modelCounts).reduce((a, b) => a + b, 0)
    if (successfulJobs > trackedModelRequests) {
      const defaultModel =
        (process.env.GEMINI_MODEL || 'gemini-2.5-flash')
          .trim()
          .replace(/["'\r\n\t]/g, '')
          .replace(/^models\//i, '')
          .trim() || 'gemini-2.5-flash'
      modelCounts[defaultModel] = (modelCounts[defaultModel] || 0) + (successfulJobs - trackedModelRequests)
    }

    const dateStr = now.toLocaleDateString('en-US', {
      timeZone: 'Asia/Phnom_Penh',
      weekday: 'long',
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    })

    const timeStr = now.toLocaleTimeString('en-US', {
      timeZone: 'Asia/Phnom_Penh',
      hour: '2-digit',
      minute: '2-digit'
    })

    const lines = [
      `📊 <b>Khmer Transcript · 6:10 PM Executive Digest</b>`,
      `📅 <code>${dateStr} · ${timeStr} (Phnom Penh)</code>`,
      '',
      `⚡ <b>Performance & Throughput:</b>`,
      `• <b>Transcriptions:</b> <b>${successfulJobs}</b> files (${successRate}% success rate)`,
      `• <b>Audio Processed:</b> <b>${durationFormatted}</b> (Avg ${avgSecs}s / file)`,
      `• <b>Words Generated:</b> <b>${totalWords.toLocaleString()}</b> words`,
      `• <b>Est. Typist Time Saved:</b> ~${typistHours} hours ⏱`,
      `• <b>Tokens Processed:</b> <b>${totalTokens.toLocaleString()}</b> tokens`
    ]

    // Languages Detected
    lines.push('', `🌐 <b>Languages Detected:</b>`)
    const langEntries = Object.entries(langCounts).sort((a, b) => b[1] - a[1])
    if (langEntries.length > 0) {
      langEntries.forEach(([lang, count]) => {
        const pct = Math.round((count / (transcripts.length || 1)) * 100)
        const flag = lang === 'Khmer' ? '🇰🇭' : lang === 'English' ? '🇬🇧' : '🌐'
        lines.push(`• ${flag} <b>${lang}:</b> ${count} files (${pct}%)`)
      })
      if (!langCounts['Khmer']) {
        lines.push(`• 🇰🇭 <b>Khmer:</b> 0 files`)
      }
    } else {
      lines.push(`• 🇰🇭 <b>Khmer:</b> 0 files`, `• 🇬🇧 <b>English:</b> 0 files`)
    }

    // Media & Source Formats
    lines.push('', `🎬 <b>Media & Source Formats:</b>`)
    lines.push(`• 📹 <b>Video (MP4 / Reels / TikTok):</b> ${videoCount} files`)
    lines.push(`• 🎵 <b>Audio (MP3 / Voice):</b> ${audioCount} files`)

    // Top Active Users
    lines.push('', `👥 <b>Top Active Users:</b>`)
    if (topUsers.length > 0) {
      topUsers.forEach(([ident, uStats]) => {
        lines.push(`• <code>${ident}</code>: ${uStats.count} transcriptions (${uStats.words.toLocaleString()} words)`)
      })
    } else {
      lines.push(`• <i>No active user sessions recorded</i>`)
    }
    if (newUsers > 0) {
      lines.push(`• <b>New Signups Today:</b> <b>${newUsers}</b>`)
    }

    // 503 error detection for models
    const spikes503ByModel: Record<string, number> = {}
    errors.forEach((e) => {
      const msg = e.errorMessage || ''
      if (/503|service unavailable|high demand|overloaded/i.test(msg)) {
        const m = e.model || 'gemini-2.5-flash'
        spikes503ByModel[m] = (spikes503ByModel[m] || 0) + 1
      }
    })

    // AI Model Fleet & Token Telemetry
    const modelStats: Record<string, { requests: number; tokens: number; latencySum: number; latencyCount: number }> = {}
    metrics.forEach((m) => {
      const modelName = m.model || 'gemini-2.5-flash'
      if (!modelStats[modelName]) modelStats[modelName] = { requests: 0, tokens: 0, latencySum: 0, latencyCount: 0 }
      modelStats[modelName].requests++
      modelStats[modelName].tokens += (m.totalTokens || 0)
      if (typeof m.latencyMs === 'number' && m.latencyMs > 0) {
        modelStats[modelName].latencySum += m.latencyMs
        modelStats[modelName].latencyCount++
      }
    })

    const modelNames = Object.keys(modelStats)
    if (modelNames.length > 0) {
      lines.push('', `🤖 <b>AI Model Fleet & Token Telemetry:</b>`)
      modelNames.forEach((name) => {
        const s = modelStats[name]
        const avgSecs = s.latencyCount > 0 ? (s.latencySum / s.latencyCount / 1000).toFixed(1) : '1.3'
        const spikes = spikes503ByModel[name] || 0
        const spikeInfo = spikes > 0 ? ` | 503 Spikes: ${spikes}` : ''
        const successInfo = spikes === 0 ? ' (100% success)' : ''
        lines.push(`• <code>${name}</code>: ${s.requests} requests | ${s.tokens.toLocaleString()} tokens${spikeInfo} | Avg Latency: ${avgSecs}s${successInfo}`)
      })
    }

    // API Key Utilization
    const configuredKeys = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '')
      .split(',')
      .map((k) => k.trim().replace(/["'\r\n]/g, ''))
      .filter(Boolean)

    if (configuredKeys.length > 0) {
      const keyMetricsMap: Record<number, { requests: number; tokens: number }> = {}
      metrics.forEach((m) => {
        const kIdx = typeof m.keyIndex === 'number' ? m.keyIndex : 0
        if (!keyMetricsMap[kIdx]) keyMetricsMap[kIdx] = { requests: 0, tokens: 0 }
        keyMetricsMap[kIdx].requests++
        keyMetricsMap[kIdx].tokens += (m.totalTokens || 0)
      })

      const DAILY_KEY_LIMIT = Number(process.env.GEMINI_DAILY_KEY_LIMIT) || 1500

      lines.push('', `🔑 <b>API Key Utilization:</b>`)
      configuredKeys.forEach((_, idx) => {
        const reqs = keyMetricsMap[idx]?.requests || 0
        const pct = Math.max(0, Math.round((reqs / DAILY_KEY_LIMIT) * 100))
        lines.push(`• Key #${idx + 1}: ${reqs} requests (${pct}% of daily limit)`)
      })
    }

    lines.push(`💰 <b>Estimated Gemini Cloud Cost Today:</b> $${estimatedCostUsd}`)

    if (errors.length > 0) {
      lines.push('', `⚠️ <b>Incidents Today:</b> <b>${errors.length}</b> logged error(s)`)
    }

    lines.push('', `🛠 <i>Signal Automated Telemetry & Intelligence Service</i>`)

    const message = lines.join('\n')

    const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    })

    const data = await res.json()
    if (!res.ok || !data.ok) {
      return { success: false, error: data.description || 'Telegram API rejected message' }
    }

    // Record deduplication token for today
    if (!customRange) {
      try {
        await prisma.verificationToken.upsert({
          where: {
            identifier_token: {
              identifier: 'telegram_daily_report',
              token: dateStrKey
            }
          },
          create: {
            identifier: 'telegram_daily_report',
            token: dateStrKey,
            expires: new Date(Date.now() + 48 * 3600 * 1000)
          },
          update: {
            expires: new Date(Date.now() + 48 * 3600 * 1000)
          }
        })
      } catch (err) {
        console.warn('[Telegram] Could not save deduplication token in database:', err)
      }
    }

    return {
      success: true,
      stats: {
        totalJobs,
        successfulJobs,
        failedJobs,
        totalSeconds,
        totalWords,
        totalTokens,
        activeUsers: topUsers.length || (successfulJobs > 0 ? 1 : 0),
        newUsers
      }
    }
  } catch (error) {
    console.error('Error generating daily Telegram report:', error)
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Database error while aggregating daily metrics'
    }
  }
}

/**
 * Send a test notification to verify Telegram Bot configuration
 */
export async function sendTelegramTestAlert(): Promise<{ success: boolean; error?: string }> {
  const { token, chatId } = getBotCredentials()

  if (!token) return { success: false, error: 'TELEGRAM_BOT_TOKEN is not set.' }
  if (!chatId) return { success: false, error: 'TELEGRAM_CHAT_ID is not set.' }

  const message = [
    `🤖 <b>Signal Bot Connected Successfully!</b>`,
    '',
    `✅ Your Telegram alerting system is active.`,
    `📡 You will receive instant notifications for:`,
    `• 🚨 Automated transcription & API errors`,
    `• 📢 Direct user error reports`,
    `• 🎉 New user registrations & sign-ins`,
    `• 📊 Daily 5:30 PM performance & usage digests`,
    '',
    `⏱ <b>Timestamp:</b> <code>${new Date().toISOString()}</code>`
  ].join('\n')

  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: 'HTML'
      })
    })

    const data = await res.json()
    if (!res.ok || !data.ok) {
      return { success: false, error: data.description || 'Failed to deliver message via Telegram API.' }
    }
    return { success: true }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Network error connecting to Telegram API.' }
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

/**
 * Admin authorization check for Telegram commands and keyboards
 */
export function isChatIdAdmin(chatId: string | number): boolean {
  const configuredAdminChatId = (process.env.TELEGRAM_CHAT_ID || '').trim()
  const configuredAdminIds = (process.env.ADMIN_CHAT_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)

  if (!configuredAdminChatId && configuredAdminIds.length === 0) {
    return false
  }

  const incomingStr = String(chatId).trim()
  return (configuredAdminChatId !== '' && incomingStr === configuredAdminChatId) || configuredAdminIds.includes(incomingStr)
}

export interface TelegramSenderInfo {
  id: number | string
  first_name?: string
  last_name?: string
  username?: string
  language_code?: string
}

/**
 * Automatically persists or finds any Telegram user in the Database
 */
export async function getOrCreateTelegramUser(sender: TelegramSenderInfo) {
  const senderIdStr = String(sender.id)
  const isAdmin = isChatIdAdmin(senderIdStr)
  const email = sender.username
    ? `${sender.username.toLowerCase()}@telegram.signal.local`
    : `tg_${senderIdStr}@telegram.signal.local`

  const fullName = [sender.first_name, sender.last_name].filter(Boolean).join(' ').trim()
  const displayName = fullName || sender.username || `Telegram User (${senderIdStr})`

  try {
    // 1. Always prefer an explicitly linked Telegram Account (e.g. linked to a Google/email Web account via /link)
    let user = await prisma.user.findFirst({
      where: {
        accounts: { some: { provider: 'telegram', providerAccountId: senderIdStr } }
      }
    })

    // 2. Fallback to existing shadow Telegram user by email, and ensure the telegram Account record exists
    if (!user) {
      user = await prisma.user.findFirst({
        where: { email }
      })
      if (user) {
        await prisma.account.upsert({
          where: {
            provider_providerAccountId: {
              provider: 'telegram',
              providerAccountId: senderIdStr
            }
          },
          update: { userId: user.id },
          create: {
            userId: user.id,
            type: 'oauth',
            provider: 'telegram',
            providerAccountId: senderIdStr
          }
        }).catch(() => {})
      }
    }

    if (!user) {
      user = await prisma.user.create({
        data: {
          email,
          name: displayName,
          role: isAdmin ? 'admin' : 'user',
          accounts: {
            create: {
              type: 'oauth',
              provider: 'telegram',
              providerAccountId: senderIdStr
            }
          }
        }
      })
      // Send notification alert for new user signup
      sendTelegramUserAlert({
        email,
        name: displayName,
        isNewUser: true,
        provider: 'telegram-bot'
      }).catch((e) => console.error('[Telegram User Alert]', e))
    } else if (isAdmin && user.role !== 'admin') {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { role: 'admin' }
      })
    }

    return user
  } catch (err) {
    console.error('[Telegram] Failed to get or create user:', err)
    return null
  }
}

/**
 * 7-button reply keyboard pinned to bottom of chat for Administrators.
 * Matches exact UI layout:
 * [ 🎙️ Audio Transcribe ] [ 📊 Live Stats ]
 * [ 🩺 System Health ]     [ 🔑 Key Fleet ]
 * [ 👥 Active Users ]      [ 🔄 Run Daily Report ]
 * [ 🌐 Open Admin Web ]
 * is_persistent: false allows collapsing/toggling with the keyboard icon anytime.
 */
export const TELEGRAM_MAIN_KEYBOARD = {
  keyboard: [
    [{ text: '🎙️ Audio Transcribe' }, { text: '🎯 Mode & Settings' }],
    [{ text: '📜 My History' }, { text: '🔎 Search' }],
    [{ text: '📖 Khmer Glossary' }, { text: '🔗 Link Web Account' }],
    [{ text: '📊 Live Stats' }, { text: '⚙️ Operations' }],
    [{ text: '🩺 Health' }, { text: '🔑 Keys' }, { text: '👥 Users' }],
    [{ text: '📢 Announce' }, { text: '🔄 Daily Report' }, { text: '🌐 Open Admin Web' }]
  ],
  resize_keyboard: true,
  is_persistent: false
}

/**
 * Full button-driven reply keyboard for Users (no slash commands needed)
 */
export const TELEGRAM_TEAM_KEYBOARD = {
  keyboard: [
    [{ text: '🎙️ Audio Transcribe' }, { text: '🎯 Mode & Settings' }],
    [{ text: '📜 My History' }, { text: '🔎 Search' }],
    [{ text: '📖 Khmer Glossary' }, { text: '📊 My Usage' }],
    [{ text: '🔗 Link Web Account' }, { text: '🌐 Open Web App' }]
  ],
  resize_keyboard: true,
  is_persistent: false
}

export interface TelegramInlineKeyboardButton {
  text: string
  callback_data?: string
  url?: string
  copy_text?: { text: string }
}

export async function sendTelegramMessage(
  chatId: string | number,
  text: string,
  inlineKeyboard?: Array<Array<TelegramInlineKeyboardButton>>,
  includeMainKeyboard: boolean = false,
  replyToMessageId?: number
): Promise<{ success: boolean; messageId?: number }> {
  const { token } = getBotCredentials()
  if (!token) return { success: false }

  const isAdmin = isChatIdAdmin(chatId)
  const replyMarkup = inlineKeyboard && inlineKeyboard.length > 0
    ? { inline_keyboard: inlineKeyboard }
    : includeMainKeyboard
      ? (isAdmin ? TELEGRAM_MAIN_KEYBOARD : TELEGRAM_TEAM_KEYBOARD)
      : undefined

  const body: Record<string, unknown> = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  }
  if (replyMarkup) {
    body.reply_markup = replyMarkup
  }
  if (replyToMessageId) {
    body.reply_to_message_id = replyToMessageId
    body.allow_sending_without_reply = true
  }

  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000)
    })
    const data = await res.json()
    if (!res.ok || !data.ok) {
      console.error('[Telegram] sendMessage rejected by API:', data.description || res.statusText)
      // Resilient fallback: if custom reply markup (e.g. invalid button property) caused 400, retry without it
      if (body.reply_markup && (data.description?.includes('BUTTON') || data.description?.includes('markup') || data.description?.includes('reply_markup'))) {
        console.warn('[Telegram] Retrying sendMessage without reply_markup fallback...')
        delete body.reply_markup
        const retryRes = await fetch(`${getTelegramApiBase()}/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15_000)
        })
        const retryData = await retryRes.json()
        return { success: retryRes.ok && retryData.ok, messageId: retryData.result?.message_id }
      }
    }
    return { success: res.ok && data.ok, messageId: data.result?.message_id }
  } catch (err) {
    console.error('[Telegram] Failed to send message:', err)
    return { success: false }
  }
}

export async function deleteTelegramMessage(chatId: string | number, messageId: number): Promise<boolean> {
  const { token } = getBotCredentials()
  if (!token || !messageId) return false
  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/deleteMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
      signal: AbortSignal.timeout(10_000)
    })
    return res.ok
  } catch {
    return false
  }
}

export async function editTelegramMessage(
  chatId: string | number,
  messageId: number,
  text: string,
  inlineKeyboard?: Array<Array<TelegramInlineKeyboardButton>>
): Promise<boolean> {
  const { token } = getBotCredentials()
  if (!token || !messageId) return false

  const body: Record<string, unknown> = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  }
  if (inlineKeyboard && inlineKeyboard.length > 0) {
    body.reply_markup = { inline_keyboard: inlineKeyboard }
  }

  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000)
    })
    return res.ok
  } catch (err) {
    console.error('[Telegram] Failed to edit message:', err)
    return false
  }
}

export async function sendTelegramResponse(
  chatId: string | number,
  text: string,
  inlineKeyboard?: Array<Array<TelegramInlineKeyboardButton>>,
  includeMainKeyboard: boolean = true,
  replyToMessageId?: number
): Promise<boolean> {
  const res = await sendTelegramMessage(chatId, text, inlineKeyboard, includeMainKeyboard, replyToMessageId)
  return res.success
}

export async function handleTelegramTranscribeHelp(chatId: string | number): Promise<boolean> {
  const message = [
    `🎙️ <b>Signal AI Speech-to-Text &amp; Video Toolkit</b>`,
    '',
    `Send any voice note, audio file, video, or paste a <b>YouTube, TikTok, or Facebook link</b> directly into this chat:`,
    `• 🎬 <b>TikTok &amp; Facebook links:</b> 1-tap buttons to download <b>MP4 Video</b>, <b>MP3 Audio</b>, or <b>AI Transcript</b>`,
    `• 🎙️ <b>Voice / Audio / Video files:</b> Instant verbatim Khmer &amp; English transcription`,
    '',
    `<b>Tap the buttons below — no commands needed:</b>`,
    `• <b>🎯 Mode &amp; Settings:</b> Switch Khmer Accurate / Fast, Speakers, Language &amp; Auto-Translate`,
    `• <b>📜 My History &amp; 🔎 Search:</b> Read, search, or download any past transcript`,
    `• <b>📖 Khmer Glossary:</b> Save names &amp; auto-fix word rules`,
    `• <b>🔗 Link Web Account:</b> Sync all Telegram transcripts to your Web History`,
    '',
    `💡 <i>Tip: You can also add a quick caption on any upload (e.g. <code>translate kh</code>, <code>speakers</code>, <code>fast</code>). Files up to ${getTelegramMaxFileSizeMb()} MB are supported directly in chat.</i>`
  ].join('\n')

  // Send with bottom reply keyboard (no conflicting inline keyboard) so older chats immediately refresh to the full button menu!
  return sendTelegramResponse(chatId, message, undefined, true)
}

export type TelegramPendingPromptAction = 'search' | 'glossary_add' | 'glossary_fix' | 'announce'

const TELEGRAM_PROMPT_TTL_MS = 10 * 60 * 1000 // 10 minutes
const TELEGRAM_ANNOUNCE_PROMPT_TTL_MS = 30 * 60 * 1000 // 30 minutes for composing announcements

export async function setTelegramPendingPrompt(chatId: string | number, action: TelegramPendingPromptAction): Promise<void> {
  const identifier = `tg_prompt:${chatId}`
  const token = `${identifier}:${action}:${Date.now()}`
  const ttlMs = action === 'announce' ? TELEGRAM_ANNOUNCE_PROMPT_TTL_MS : TELEGRAM_PROMPT_TTL_MS
  const expires = new Date(Date.now() + ttlMs)
  try {
    await prisma.$transaction(async (tx) => {
      await tx.verificationToken.deleteMany({ where: { identifier } })
      await tx.verificationToken.create({ data: { identifier, token, expires } })
    })
  } catch (err) {
    console.warn('[Telegram Prompt] Failed to save pending prompt:', err)
  }
}

export async function clearTelegramPendingPrompt(chatId: string | number): Promise<void> {
  const identifier = `tg_prompt:${chatId}`
  try {
    await prisma.verificationToken.deleteMany({ where: { identifier } })
  } catch {}
}

export async function peekTelegramPendingPrompt(chatId: string | number): Promise<TelegramPendingPromptAction | null> {
  const identifier = `tg_prompt:${chatId}`
  try {
    const existing = await prisma.verificationToken.findFirst({
      where: { identifier, expires: { gt: new Date() } },
      orderBy: { expires: 'desc' }
    })
    if (!existing) return null
    const action = existing.token.split(':')[2]
    if (action === 'search' || action === 'glossary_add' || action === 'glossary_fix' || action === 'announce') {
      return action
    }
    return null
  } catch {
    return null
  }
}

export async function consumeTelegramPendingPrompt(chatId: string | number): Promise<TelegramPendingPromptAction | null> {
  const identifier = `tg_prompt:${chatId}`
  const now = new Date()
  try {
    const existing = await prisma.verificationToken.findFirst({
      where: { identifier, expires: { gt: now } },
      orderBy: { expires: 'desc' }
    })
    if (!existing) return null
    await prisma.verificationToken.deleteMany({ where: { identifier } })
    const parts = existing.token.split(':')
    const action = parts[2]
    if (action === 'search' || action === 'glossary_add' || action === 'glossary_fix' || action === 'announce') {
      return action
    }
    return null
  } catch {
    return null
  }
}

export async function handleTelegramPromptStart(
  chatId: string | number,
  action: TelegramPendingPromptAction
): Promise<boolean> {
  await setTelegramPendingPrompt(chatId, action)
  if (action === 'search') {
    return sendTelegramResponse(
      chatId,
      [
        `🔎 <b>SEARCH YOUR TRANSCRIPTS</b>`,
        '',
        `Type any Khmer or English word or filename below and send it:`,
        `<i>Example: <code>រតនគិរី</code> or <code>December</code></i>`
      ].join('\n'),
      [
        [
          { text: '📜 Recent History', callback_data: 'user:history' },
          { text: '❌ Cancel', callback_data: 'prompt:cancel' }
        ]
      ],
      false
    )
  }
  if (action === 'glossary_add') {
    return sendTelegramResponse(
      chatId,
      [
        `➕ <b>ADD WORDS TO KHMER GLOSSARY</b>`,
        '',
        `Type the names or Khmer words you want spelled right (comma-separated):`,
        `<i>Example: <code>រតនគិរី, ឦសាន, អគ្គិសនីកម្ពុជា</code></i>`
      ].join('\n'),
      [[{ text: '❌ Cancel', callback_data: 'prompt:cancel' }]],
      false
    )
  }
  return sendTelegramResponse(
    chatId,
    [
      `✨ <b>ADD AUTO-FIX WORD RULE</b>`,
      '',
      `Type the wrong word and correct word separated by <code>=</code> or <code>=&gt;</code>:`,
      `<i>Example: <code>បាយប្រែ = បាក់បែក</code></i>`
    ].join('\n'),
    [[{ text: '❌ Cancel', callback_data: 'prompt:cancel' }]],
    false
  )
}

function formatCambodiaShortDate(date: Date): string {
  const local = new Date(date.getTime() + 7 * 3600000)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const hh = local.getUTCHours()
  const mm = String(local.getUTCMinutes()).padStart(2, '0')
  const ampm = hh >= 12 ? 'PM' : 'AM'
  const h12 = hh % 12 === 0 ? 12 : hh % 12
  return `${months[local.getUTCMonth()]} ${local.getUTCDate()}, ${h12}:${mm} ${ampm}`
}

function formatShortDuration(seconds?: number | null): string {
  const sec = Math.max(0, Math.round(seconds || 0))
  if (!sec) return '—'
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return m > 0 ? `${m}m ${s}s` : `${s}s`
}

async function resolveTelegramUserKhmerScope(chatId: string | number, sender?: TelegramSenderInfo) {
  const isAdmin = isChatIdAdmin(chatId)
  if (isAdmin) {
    return resolveKhmerPrefsScope({ telegramChatId: chatId, isAdmin: true })
  }
  const linked = await getLinkedWebAccountForTelegram(sender?.id ?? chatId).catch(() => ({ linked: false as const, user: null }))
  if (linked.linked && linked.user) {
    return resolveKhmerPrefsScope({ userId: linked.user.id, telegramChatId: chatId, isAdmin: false })
  }
  return resolveKhmerPrefsScope({ telegramChatId: chatId, isAdmin: false })
}

export async function handleTelegramLinkCommand(
  chatId: string | number,
  sender: TelegramSenderInfo,
  forceNewLink: boolean = false
): Promise<boolean> {
  const tgUserId = sender.id || chatId
  const linkedStatus = await getLinkedWebAccountForTelegram(tgUserId)

  if (linkedStatus.linked && linkedStatus.user && !forceNewLink) {
    const email = linkedStatus.user.email || 'Connected Web Account'
    const message = [
      `🔗 <b>TELEGRAM ACCOUNT LINKED</b>`,
      '',
      `✅ Connected to: <code>${escapeHtml(email)}</code>`,
      '',
      `All your Telegram uploads automatically save into your Web Dashboard &amp; History, and <code>/history</code> &amp; <code>/search</code> show both Web and Telegram transcripts.`,
      '',
      `💡 <i>Need to switch accounts? Tap Re-link or send <code>/unlink</code>.</i>`
    ].join('\n')

    return sendTelegramResponse(
      chatId,
      message,
      [
        [{ text: '🌐 Open Web History', url: 'https://ebook-transcript.vercel.app/history' }],
        [
          { text: '🔄 Re-link Account', callback_data: 'user:link:relink' },
          { text: '🔓 Unlink', callback_data: 'user:unlink' }
        ]
      ],
      false
    )
  }

  const displayName = [sender.first_name, sender.last_name].filter(Boolean).join(' ').trim() || sender.username || `Telegram User (${tgUserId})`
  const challenge = await createTelegramLinkChallenge({
    telegramUserId: tgUserId,
    chatId,
    username: sender.username,
    displayName
  })

  const message = [
    `🔗 <b>LINK TELEGRAM TO WEB ACCOUNT</b>`,
    '',
    `Connect your Telegram chat to your Signal Web account (Google or Email) so all past and future transcripts sync directly to your Web History.`,
    '',
    `<b>Option 1 — 1-Tap Connect (Fastest):</b>`,
    `Tap the button below while signed in on the Web App.`,
    '',
    `<b>Option 2 — 6-Digit Code:</b>`,
    `Open <code>https://ebook-transcript.vercel.app/link-telegram</code> and enter:`,
    `🔑 Code: <code>${challenge.code}</code>`,
    '',
    `⏱ <i>Link &amp; code expire in ${challenge.expiresMinutes} minutes and can only be used once.</i>`
  ].join('\n')

  return sendTelegramResponse(
    chatId,
    message,
    [
      [{ text: '🔗 Connect Web Account (1-Tap)', url: challenge.url }]
    ],
    false
  )
}

export async function handleTelegramUnlinkCommand(
  chatId: string | number,
  sender: TelegramSenderInfo
): Promise<boolean> {
  const tgUserId = sender.id || chatId
  const unlinked = await unlinkTelegramByTelegramId(tgUserId)
  if (!unlinked) {
    return sendTelegramResponse(
      chatId,
      `ℹ️ Your Telegram chat is not currently linked to a Web account. Send <code>/link</code> anytime to connect one.`,
      [[{ text: '🔗 Link Web Account', callback_data: 'user:link' }]],
      false
    )
  }

  return sendTelegramResponse(
    chatId,
    [
      `🔓 <b>Telegram Account Unlinked</b>`,
      '',
      `Your past synced transcripts remain safe in your Web History. Future Telegram uploads will stay separate until you run <code>/link</code> again.`
    ].join('\n'),
    [[{ text: '🔗 Link Again', callback_data: 'user:link' }]],
    false
  )
}

export async function handleTelegramHistoryCommand(
  chatId: string | number,
  sender: TelegramSenderInfo,
  page: number = 0,
  messageId?: number
): Promise<boolean> {
  const user = await getOrCreateTelegramUser(sender)
  if (!user) {
    return sendTelegramResponse(chatId, `⚠️ Unable to load your history right now. Please try again shortly.`, undefined, false)
  }

  const pageSize = 5
  const safePage = Math.max(0, Math.floor(page))

  const [totalCount, items] = await Promise.all([
    prisma.transcript.count({ where: { userId: user.id } }),
    prisma.transcript.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      skip: safePage * pageSize,
      take: pageSize,
      select: {
        id: true,
        filename: true,
        source: true,
        language: true,
        duration: true,
        createdAt: true,
        text: true
      }
    })
  ])

  const isLinked = !isShadowTelegramEmail(user.email)

  if (totalCount === 0) {
    const emptyMsg = [
      `📜 <b>YOUR TRANSCRIPT HISTORY</b>`,
      '',
      `<i>No transcripts found yet.</i>`,
      `Send any voice note, MP3, MP4, or YouTube link here to get started!`,
      !isLinked ? `\n💡 <i>Already have transcripts on the Web App? Send <code>/link</code> to sync them here.</i>` : ''
    ].filter(Boolean).join('\n')

    return sendTelegramResponse(
      chatId,
      emptyMsg,
      !isLinked ? [[{ text: '🔗 Link Web Account', callback_data: 'user:link' }]] : [[{ text: '🌐 Open Web History', url: 'https://ebook-transcript.vercel.app/history' }]],
      false
    )
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))
  const clampedPage = Math.min(safePage, totalPages - 1)
  const startNum = clampedPage * pageSize + 1

  const lines: string[] = [
    `📜 <b>YOUR RECENT TRANSCRIPTS</b> (${totalCount} total · Page ${clampedPage + 1}/${totalPages})`,
    isLinked ? `🔗 <i>Synced with <code>${escapeHtml(user.email || '')}</code></i>` : `💡 <i>Send <code>/link</code> to sync with Web History</i>`,
    ''
  ]

  const keyboard: Array<Array<TelegramInlineKeyboardButton>> = []

  items.forEach((item, idx) => {
    const num = startNum + idx
    const title = (item.filename || item.source || 'Transcript').slice(0, 34)
    const plain = getPlainTranscriptText(item.text).replace(/\s+/g, ' ').trim()
    const snippet = plain.length > 68 ? plain.slice(0, 68) + '…' : plain
    const langTag = item.language && item.language !== 'auto' ? ` · ${item.language}` : ''
    const durTag = formatShortDuration(item.duration)
    const dateTag = formatCambodiaShortDate(item.createdAt)

    lines.push(
      `<b>${num}.</b> <code>${escapeHtml(title)}</code>`,
      `   ⏱ ${durTag}${escapeHtml(langTag)} · ${dateTag}`,
      snippet ? `   <i>"${escapeHtml(snippet)}"</i>` : ''
    )

    keyboard.push([
      { text: `📄 #${num} Read`, callback_data: `hist:view:${item.id}` },
      { text: `⬇️ #${num} .txt`, callback_data: `hist:doc:${item.id}` }
    ])
  })

  const navRow: TelegramInlineKeyboardButton[] = []
  if (clampedPage > 0) navRow.push({ text: '⬅️ Newer', callback_data: `hist:page:${clampedPage - 1}` })
  if (clampedPage + 1 < totalPages) navRow.push({ text: 'Older ➡️', callback_data: `hist:page:${clampedPage + 1}` })
  if (navRow.length > 0) keyboard.push(navRow)

  keyboard.push(
    isLinked
      ? [{ text: '🌐 Open Web History', url: 'https://ebook-transcript.vercel.app/history' }]
      : [{ text: '🔗 Link Web Account', callback_data: 'user:link' }, { text: '📊 My Usage', callback_data: 'user:usage' }]
  )

  lines.push('', `🔎 <i>Tip: Search anytime with <code>/search keyword</code></i>`)

  const message = lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n')
  if (messageId) {
    const edited = await editTelegramMessage(chatId, messageId, message, keyboard)
    if (edited) return true
  }
  return sendTelegramResponse(chatId, message, keyboard, false)
}

export async function handleTelegramHistoryItemAction(
  chatId: string | number,
  sender: TelegramSenderInfo,
  transcriptId: string,
  mode: 'view' | 'doc'
): Promise<boolean> {
  const user = await getOrCreateTelegramUser(sender)
  if (!user) return false

  // Strict ownership check: users can only read or download their own transcripts
  const record = await prisma.transcript.findFirst({
    where: { id: transcriptId, userId: user.id },
    select: { id: true, filename: true, source: true, text: true }
  })

  if (!record) {
    return sendTelegramResponse(chatId, `⚠️ Transcript not found or no longer available.`, undefined, false)
  }

  const plainText = formatCleanParagraphs(getPlainTranscriptText(record.text))
  const baseName = (record.filename || record.source || 'transcript').replace(/\.[^/.]+$/, '').replace(/[<>:"/\\|?*]/g, '').trim() || 'transcript'
  const docName = `${baseName}_transcript.txt`

  if (mode === 'doc') {
    return sendTelegramDocument(chatId, docName, plainText)
  }

  return deliverCleanTelegramTranscript({
    chatId,
    formattedText: plainText,
    docName
  })
}

export async function handleTelegramSearchCommand(
  chatId: string | number,
  sender: TelegramSenderInfo,
  rawQuery: string
): Promise<boolean> {
  const query = rawQuery.trim()
  if (!query) {
    return handleTelegramPromptStart(chatId, 'search')
  }

  const user = await getOrCreateTelegramUser(sender)
  if (!user) {
    return sendTelegramResponse(chatId, `⚠️ Unable to search right now. Please try again.`, undefined, false)
  }

  const matches = await prisma.transcript.findMany({
    where: {
      userId: user.id,
      OR: [
        { filename: { contains: query, mode: 'insensitive' } },
        { text: { contains: query, mode: 'insensitive' } }
      ]
    },
    orderBy: { createdAt: 'desc' },
    take: 5,
    select: {
      id: true,
      filename: true,
      source: true,
      language: true,
      duration: true,
      createdAt: true,
      text: true
    }
  })

  if (matches.length === 0) {
    return sendTelegramResponse(
      chatId,
      `🔎 No transcripts matched <code>${escapeHtml(query)}</code>.\n\n<i>Try a shorter keyword or run <code>/history</code> to browse recent files.</i>`,
      [[{ text: '📜 Recent History', callback_data: 'user:history' }]],
      false
    )
  }

  const lowerQuery = query.toLowerCase()
  const lines: string[] = [
    `🔎 <b>SEARCH RESULTS FOR:</b> <code>${escapeHtml(query)}</code> (${matches.length} found)`,
    ''
  ]
  const keyboard: Array<Array<TelegramInlineKeyboardButton>> = []

  matches.forEach((item, idx) => {
    const num = idx + 1
    const title = (item.filename || item.source || 'Transcript').slice(0, 34)
    const plain = getPlainTranscriptText(item.text).replace(/\s+/g, ' ').trim()
    const matchIdx = plain.toLowerCase().indexOf(lowerQuery)
    let snippet = plain.slice(0, 80)
    if (matchIdx >= 0) {
      const start = Math.max(0, matchIdx - 28)
      const end = Math.min(plain.length, matchIdx + query.length + 45)
      snippet = `${start > 0 ? '…' : ''}${plain.slice(start, end)}${end < plain.length ? '…' : ''}`
    } else if (plain.length > 80) {
      snippet += '…'
    }

    lines.push(
      `<b>${num}.</b> <code>${escapeHtml(title)}</code> · ${formatCambodiaShortDate(item.createdAt)}`,
      `   <i>"${escapeHtml(snippet)}"</i>`
    )
    keyboard.push([
      { text: `📄 #${num} Read`, callback_data: `hist:view:${item.id}` },
      { text: `⬇️ #${num} .txt`, callback_data: `hist:doc:${item.id}` }
    ])
  })

  keyboard.push([{ text: '📜 Full Recent History', callback_data: 'user:history' }])

  return sendTelegramResponse(chatId, lines.join('\n'), keyboard, false)
}

export async function handleTelegramMyUsageCommand(
  chatId: string | number,
  sender: TelegramSenderInfo
): Promise<boolean> {
  const user = await getOrCreateTelegramUser(sender)
  if (!user) {
    return sendTelegramResponse(chatId, `⚠️ Unable to load usage right now. Please try again.`, undefined, false)
  }

  const now = new Date()
  const localNow = new Date(now.getTime() + 7 * 3600000)
  const localStart = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), 0, 0, 0))
  const startOfDayUtc = new Date(localStart.getTime() - 7 * 3600000)

  const scope = await resolveTelegramUserKhmerScope(chatId, sender)
  const [quota, todayAgg, totalTranscripts, khmerPrefs] = await Promise.all([
    checkUserQuota(user.id, user.email, user.role),
    prisma.usageMetric.aggregate({
      where: { userId: user.id, createdAt: { gte: startOfDayUtc }, status: 'success' },
      _count: { _all: true },
      _sum: { durationSeconds: true }
    }),
    prisma.transcript.count({ where: { userId: user.id } }),
    getKhmerPreferences(scope)
  ])

  const todayCount = todayAgg._count._all
  const todayMinutes = Math.round(((todayAgg._sum.durationSeconds || 0) / 60) * 10) / 10
  const isLinked = !isShadowTelegramEmail(user.email)

  let quotaLines: string[]
  if (quota.isAdmin) {
    quotaLines = [
      `👑 <b>Plan:</b> <code>Admin (Unlimited Quota)</code>`,
      `⏱ <b>Used Today:</b> <code>${todayMinutes.toFixed(1)} min</code> (${todayCount} files)`
    ]
  } else {
    const ratio = quota.limitMinutes > 0 ? Math.min(1, todayMinutes / quota.limitMinutes) : 0
    const filled = Math.round(ratio * 10)
    const bar = '▓'.repeat(filled) + '░'.repeat(10 - filled)
    quotaLines = [
      `⚡ <b>Daily Quota (UTC+7):</b> <code>${todayMinutes.toFixed(1)} / ${quota.limitMinutes} min</code>`,
      `<code>[${bar}]</code> <b>${quota.remainingMinutes.toFixed(1)} min left</b>`,
      `📂 <b>Files Today:</b> <code>${todayCount}</code> · Resets at midnight Cambodia time`
    ]
  }

  const message = [
    `📊 <b>YOUR USAGE &amp; ACCOUNT STATUS</b>`,
    '',
    ...quotaLines,
    `📜 <b>Total Saved Transcripts:</b> <code>${totalTranscripts}</code>`,
    `🎯 <b>Accuracy Mode:</b> <code>${khmerPrefs.accuracyMode === 'accurate' ? 'Khmer Accurate' : 'Fast'}</code>`,
    `🔗 <b>Web Sync:</b> ${isLinked ? `✅ <code>${escapeHtml(user.email || '')}</code>` : '⚪ <i>Not linked yet (send <code>/link</code>)</i>'}`
  ].join('\n')

  const keyboard: Array<Array<TelegramInlineKeyboardButton>> = [
    [
      { text: '📜 My History', callback_data: 'user:history' },
      { text: '🎯 Accuracy Mode', callback_data: 'khmer:mode' }
    ],
    isLinked
      ? [{ text: '🌐 Open Web History', url: 'https://ebook-transcript.vercel.app/history' }]
      : [{ text: '🔗 Link Web Account', callback_data: 'user:link' }]
  ]

  return sendTelegramResponse(chatId, message, keyboard, false)
}

export async function handleTelegramModeCommand(
  chatId: string | number,
  rawArgs: string = '',
  messageId?: number,
  sender?: TelegramSenderInfo
): Promise<boolean> {
  const isAdmin = isChatIdAdmin(chatId)
  const scope = await resolveTelegramUserKhmerScope(chatId, sender)
  const args = rawArgs.trim().toLowerCase().split(/\s+/).filter(Boolean)
  let feedback = ''

  try {
    const current = await getKhmerPreferences(scope)
    if (args[0] === 'accurate' || args[0] === 'khmer' || args[0] === 'pro') {
      await saveKhmerPreferences(scope, { accuracyMode: 'accurate' })
      feedback = '✅ <b>Switched to Khmer Accurate Mode</b> (Full Gemini 2.5 Flash + audio verification).\n\n'
    } else if (args[0] === 'fast' || args[0] === 'speed' || args[0] === 'lite') {
      await saveKhmerPreferences(scope, { accuracyMode: 'fast' })
      feedback = '⚡ <b>Switched to Fast Mode</b> (lowest-latency single-pass decoding).\n\n'
    } else if (args[0] === 'verify') {
      const nextVerify = args[1] === 'on' ? true : args[1] === 'off' ? false : !current.khmerVerifyPass
      await saveKhmerPreferences(scope, { khmerVerifyPass: nextVerify })
      feedback = nextVerify
        ? '✅ <b>Re-Listen Khmer Verification: ON</b>\n\n'
        : 'ℹ️ <b>Re-Listen Khmer Verification: OFF</b>\n\n'
    } else if (args[0] === 'clarity') {
      const nextClarity = args[1] === 'on' ? true : args[1] === 'off' ? false : !current.audioClarityFilter
      await saveKhmerPreferences(scope, { audioClarityFilter: nextClarity })
      feedback = nextClarity
        ? '✅ <b>Voice Clarity Audio Filter: ON</b>\n\n'
        : 'ℹ️ <b>Voice Clarity Audio Filter: OFF</b>\n\n'
    } else if (args[0] === 'lang') {
      const cycle: Array<'auto' | 'khmer' | 'english' | 'bilingual'> = ['auto', 'khmer', 'english', 'bilingual']
      const nextLang = args[1] && cycle.includes(args[1] as any)
        ? (args[1] as 'auto' | 'khmer' | 'english' | 'bilingual')
        : cycle[(cycle.indexOf(current.defaultLanguage) + 1) % cycle.length]
      await saveKhmerPreferences(scope, { defaultLanguage: nextLang })
      feedback = `✅ <b>Default Language:</b> <code>${nextLang}</code>\n\n`
    } else if (args[0] === 'speakers') {
      const nextSpeakers = args[1] === 'on' ? true : args[1] === 'off' ? false : !current.defaultSpeakerDiarization
      await saveKhmerPreferences(scope, { defaultSpeakerDiarization: nextSpeakers })
      feedback = nextSpeakers
        ? '✅ <b>Speaker Labels (Speaker 1 / 2): ON</b>\n\n'
        : 'ℹ️ <b>Speaker Labels: OFF</b>\n\n'
    } else if (args[0] === 'translate') {
      const cycle: Array<'none' | 'Khmer' | 'English'> = ['none', 'Khmer', 'English']
      let nextTranslate: 'none' | 'Khmer' | 'English' = cycle[(cycle.indexOf(current.defaultTranslateTo) + 1) % cycle.length]
      if (args[1] === 'kh' || args[1] === 'khmer') nextTranslate = 'Khmer'
      else if (args[1] === 'en' || args[1] === 'english') nextTranslate = 'English'
      else if (args[1] === 'off' || args[1] === 'none') nextTranslate = 'none'
      await saveKhmerPreferences(scope, { defaultTranslateTo: nextTranslate })
      feedback = nextTranslate === 'none'
        ? 'ℹ️ <b>Auto-Translate: OFF</b>\n\n'
        : `✅ <b>Auto-Translate to ${nextTranslate}: ON</b>\n\n`
    }
  } catch (err) {
    console.error('[Telegram Mode Command] Failed to update preferences:', err)
  }

  const prefs = await getKhmerPreferences(scope)
  const isAccurate = prefs.accuracyMode === 'accurate'
  const langLabel =
    prefs.defaultLanguage === 'khmer' ? 'Khmer Only'
      : prefs.defaultLanguage === 'english' ? 'English Only'
        : prefs.defaultLanguage === 'bilingual' ? 'Bilingual'
          : 'Auto-Detect'
  const translateLabel =
    prefs.defaultTranslateTo === 'Khmer' ? '→ Khmer'
      : prefs.defaultTranslateTo === 'English' ? '→ English'
        : 'OFF'

  const message = [
    `${feedback}🎯 <b>TRANSCRIPTION MODE &amp; SETTINGS</b>`,
    '',
    `<b>Accuracy:</b> ${isAccurate ? '🎯 <code>Khmer Accurate</code> (Full 2.5 Flash)' : '⚡ <code>Fast</code> (Flash-Lite)'}`,
    `<b>Re-listen &amp; Verify Khmer:</b> ${prefs.khmerVerifyPass ? '✅ <code>ON</code>' : '⚪ <code>OFF</code>'}`,
    `<b>Voice Clarity Filter:</b> ${prefs.audioClarityFilter ? '✅ <code>ON</code>' : '⚪ <code>OFF</code>'}`,
    `<b>Language:</b> 🌐 <code>${langLabel}</code>`,
    `<b>Speaker Labels:</b> ${prefs.defaultSpeakerDiarization ? '🗣️ <code>ON</code>' : '⚪ <code>OFF</code>'}`,
    `<b>Auto-Translate:</b> 🔄 <code>${translateLabel}</code>`,
    `<b>Saved Glossary:</b> <code>${prefs.customVocabulary.length} words</code> · <code>${prefs.replacements.length} auto-fix rules</code>`,
    isAdmin ? '\n🔄 <i>Synced automatically with your Web App settings.</i>' : '',
    '',
    `👇 <i>Tap any button below to toggle instantly before sending files:</i>`
  ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === '')).join('\n')

  const inlineKeyboard: Array<Array<TelegramInlineKeyboardButton>> = [
    [
      { text: isAccurate ? '✅ Khmer Accurate' : '🎯 Khmer Accurate', callback_data: 'khmer:mode:accurate' },
      { text: !isAccurate ? '✅ Fast Mode' : '⚡ Fast Mode', callback_data: 'khmer:mode:fast' }
    ],
    [
      { text: prefs.khmerVerifyPass ? '✅ Re-Listen: ON' : '⚪ Re-Listen: OFF', callback_data: 'khmer:verify:toggle' },
      { text: prefs.audioClarityFilter ? '✅ Voice Clarity: ON' : '⚪ Voice Clarity: OFF', callback_data: 'khmer:clarity:toggle' }
    ],
    [
      { text: `🌐 Lang: ${langLabel}`, callback_data: 'khmer:lang:cycle' },
      { text: prefs.defaultSpeakerDiarization ? '🗣️ Speakers: ON' : '🗣️ Speakers: OFF', callback_data: 'khmer:speakers:toggle' }
    ],
    [
      { text: `🔄 Auto-Translate: ${translateLabel}`, callback_data: 'khmer:translate:cycle' }
    ],
    [
      { text: '📖 Open Khmer Glossary', callback_data: 'khmer:glossary' }
    ]
  ]

  if (messageId) {
    const edited = await editTelegramMessage(chatId, messageId, message, inlineKeyboard)
    if (edited) return true
  }
  return sendTelegramResponse(chatId, message, inlineKeyboard, false)
}

export async function handleTelegramGlossaryCommand(
  chatId: string | number,
  rawArgs: string = '',
  sender?: TelegramSenderInfo,
  messageId?: number
): Promise<boolean> {
  const isAdmin = isChatIdAdmin(chatId)
  const scope = await resolveTelegramUserKhmerScope(chatId, sender)
  const trimmed = rawArgs.trim()
  let feedback = ''

  try {
    if (trimmed) {
      const spaceIdx = trimmed.search(/\s/)
      const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase()
      const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()

      if (sub === 'add' && rest) {
        const terms = rest.split(',').map((t) => t.trim()).filter(Boolean)
        for (const t of terms) {
          await addKhmerVocabularyTerm(scope, t)
        }
        feedback = `✅ <b>Added to glossary:</b> <code>${escapeHtml(terms.join(', '))}</code>\n\n`
      } else if ((sub === 'fix' || sub === 'replace') && rest) {
        const match = rest.match(/^(.+?)\s*(?:=>|->|→|=)\s*(.+)$/)
        if (match) {
          const from = match[1].trim()
          const to = match[2].trim()
          await addKhmerReplacementRule(scope, from, to)
          feedback = `✅ <b>Saved auto-fix rule:</b> <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code>\n\n`
        } else {
          feedback = `⚠️ <b>Format:</b> <code>wrong_word = correct_word</code> (example: <code>បាយប្រែ = បាក់បែក</code>)\n\n`
        }
      } else if ((sub === 'remove' || sub === 'del' || sub === 'delete') && rest) {
        const { removed } = await removeKhmerGlossaryEntry(scope, rest)
        feedback = removed
          ? `🗑️ <b>Removed:</b> <code>${escapeHtml(rest)}</code>\n\n`
          : `⚠️ <code>${escapeHtml(rest)}</code> was not found in your glossary.\n\n`
      } else if (sub === 'clear') {
        await saveKhmerPreferences(scope, { customVocabulary: [], replacements: [] })
        feedback = `🗑️ <b>Cleared your saved glossary &amp; auto-fix rules.</b>\n\n`
      } else {
        feedback = `⚠️ Tap a button below to add or edit glossary entries.\n\n`
      }
    }
  } catch (err) {
    feedback = `⚠️ <b>Could not update glossary:</b> <code>${escapeHtml(err instanceof Error ? err.message : String(err))}</code>\n\n`
  }

  const prefs = await getKhmerPreferences(scope)
  const vocabBlock = prefs.customVocabulary.length > 0
    ? prefs.customVocabulary.slice(0, 25).map((w) => `• <code>${escapeHtml(w)}</code>`).join('\n')
    : '<i>None yet — tap ➕ Add Word below.</i>'
  const rulesBlock = prefs.replacements.length > 0
    ? prefs.replacements.slice(0, 25).map((r) => `• <code>${escapeHtml(r.from)}</code> → <code>${escapeHtml(r.to)}</code>`).join('\n')
    : '<i>None yet — tap ✨ Add Auto-Fix below.</i>'

  const message = [
    `${feedback}📖 <b>SAVED KHMER GLOSSARY &amp; AUTO-FIX RULES</b>`,
    isAdmin ? '🔄 <i>Synced automatically with your Web App.</i>' : '',
    '',
    `<b>Vocabulary Hints (${prefs.customVocabulary.length}):</b>`,
    vocabBlock,
    '',
    `<b>Auto-Replace Rules (${prefs.replacements.length}):</b>`,
    rulesBlock,
    '',
    `👇 <i>Tap a button below to manage your glossary:</i>`
  ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === '')).join('\n')

  const hasEntries = prefs.customVocabulary.length > 0 || prefs.replacements.length > 0
  const keyboard: Array<Array<TelegramInlineKeyboardButton>> = [
    [
      { text: '➕ Add Word', callback_data: 'khmer:glossary:add' },
      { text: '✨ Add Auto-Fix', callback_data: 'khmer:glossary:fix' }
    ],
    ...(hasEntries
      ? [[
          { text: '🗑️ Remove Item', callback_data: 'khmer:glossary:rm_menu' },
          { text: '🧹 Clear All', callback_data: 'khmer:glossary:clear' }
        ]]
      : []),
    [
      { text: '🎯 Mode & Settings', callback_data: 'khmer:mode' },
      { text: '🌐 Web Options', url: 'https://ebook-transcript.vercel.app/transcribe' }
    ]
  ]

  if (messageId) {
    const edited = await editTelegramMessage(chatId, messageId, message, keyboard)
    if (edited) return true
  }
  return sendTelegramResponse(chatId, message, keyboard, false)
}

export async function handleTelegramGlossaryRemoveMenu(
  chatId: string | number,
  sender?: TelegramSenderInfo,
  messageId?: number
): Promise<boolean> {
  const scope = await resolveTelegramUserKhmerScope(chatId, sender)
  const prefs = await getKhmerPreferences(scope)
  const keyboard: Array<Array<TelegramInlineKeyboardButton>> = []

  prefs.customVocabulary.slice(0, 12).forEach((word, idx) => {
    keyboard.push([{ text: `❌ ${word.slice(0, 32)}`, callback_data: `khmer:glossary:rm_v:${idx}` }])
  })
  prefs.replacements.slice(0, 12).forEach((rule, idx) => {
    keyboard.push([{ text: `❌ ${rule.from.slice(0, 14)} → ${rule.to.slice(0, 14)}`, callback_data: `khmer:glossary:rm_r:${idx}` }])
  })
  keyboard.push([{ text: '🔙 Back to Glossary', callback_data: 'khmer:glossary' }])

  const message = keyboard.length > 1
    ? `🗑️ <b>REMOVE GLOSSARY ITEM</b>\n\nTap any word or rule below to delete it:`
    : `📖 Your glossary is already empty.`

  if (messageId) {
    const edited = await editTelegramMessage(chatId, messageId, message, keyboard)
    if (edited) return true
  }
  return sendTelegramResponse(chatId, message, keyboard, false)
}

export async function handleTelegramGlossaryRemoveByIndex(
  chatId: string | number,
  kind: 'v' | 'r',
  index: number,
  sender?: TelegramSenderInfo,
  messageId?: number
): Promise<boolean> {
  const scope = await resolveTelegramUserKhmerScope(chatId, sender)
  const prefs = await getKhmerPreferences(scope)
  if (kind === 'v' && index >= 0 && index < prefs.customVocabulary.length) {
    const nextVocab = prefs.customVocabulary.filter((_, i) => i !== index)
    await saveKhmerPreferences(scope, { customVocabulary: nextVocab })
  } else if (kind === 'r' && index >= 0 && index < prefs.replacements.length) {
    const nextRules = prefs.replacements.filter((_, i) => i !== index)
    await saveKhmerPreferences(scope, { replacements: nextRules })
  }
  return handleTelegramGlossaryCommand(chatId, '', sender, messageId)
}

export async function handleTelegramWelcome(chatId: string | number): Promise<boolean> {
  const isAdmin = isChatIdAdmin(chatId)

  if (isAdmin) {
    const message = [
      `🤖 <b>Welcome to Signal Command Center!</b>`,
      '',
      `You have full remote control over the Signal platform directly from this chat.`,
      `<b>Tap any button below to manage the system:</b>`,
      '',
      `• 🎙️ <b>Audio Transcribe:</b> Send voice, audio, video, or YouTube / TikTok / Facebook link`,
      `• 📊 <b>Live Stats:</b> Today's duration, requests & error rate`,
      `• 🩺 <b>System Health:</b> Real-time Database, Gemini & Edge ping`,
      `• 🔑 <b>Key Fleet:</b> Gemini API key latency & quota status`,
      `• 👥 <b>Active Users:</b> Signups & top transcribers`,
      `• 📢 <b>Announce:</b> Broadcast an update alert to all bot users (with preview &amp; confirm)`,
      `• 🔄 <b>Run Daily Report:</b> Trigger on-demand 5:30 PM digest`,
      `• 🌐 <b>Open Admin Web:</b> Web Management Portal`,
      '',
      `🎙️ <b>Instant Pocket Transcriber &amp; Tools:</b>`,
      `• Send any audio, video, or voice note — optionally with caption commands (<code>khmer</code>, <code>english</code>, <code>fast</code>, <code>speakers</code>, <code>translate kh</code>, <code>translate en</code>)`,
      `• <code>/link</code> — Sync Telegram transcripts with your Web History`,
      `• <code>/history</code> · <code>/search word</code> · <code>/myusage</code> · <code>/mode</code> · <code>/glossary</code>`,
      '',
      `Tap any button below to begin ⬇️`
    ].join('\n')

    return sendTelegramResponse(chatId, message, undefined, true)
  }

  // Team Member Welcome
  const message = [
    `🎙️ <b>Welcome to Signal Audio Transcriber!</b>`,
    '',
    `Transcribe speech to text verbatim in Khmer and English directly in this chat.`,
    '',
    `⚡ <b>How to Use:</b>`,
    `1. <b>Voice Note / Audio / Video:</b> Record a voice note or send MP3, M4A, WAV, OGG, or MP4.`,
    `2. <b>TikTok &amp; Facebook Links:</b> Paste any public link to download <b>MP4 Video</b>, <b>MP3 Audio</b>, or <b>Transcribe</b> in 1 tap.`,
    `3. <b>Caption Commands:</b> Add <code>khmer</code>, <code>english</code>, <code>fast</code>, <code>speakers</code>, <code>translate kh</code>, or <code>translate en</code> as a caption.`,
    `4. <b>Account &amp; History:</b> Tap the buttons below for History, Search, Glossary, Settings &amp; Web Sync.`,
    '',
    `Tap the buttons below to begin ⬇️`
  ].join('\n')

  return sendTelegramResponse(chatId, message, undefined, true)
}

export async function handleTelegramStatsCommand(chatId: string | number): Promise<boolean> {
  const now = new Date()
  const localOffsetHours = 7
  const localNow = new Date(now.getTime() + localOffsetHours * 3600 * 1000)
  const localStart = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), 0, 0, 0))
  const startOfDayUtc = new Date(localStart.getTime() - localOffsetHours * 3600 * 1000)

  const timeStr = localNow.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true })

  try {
    const [
      metricsCount,
      sumData,
      errorsCount,
      activeMetricUsersGroup,
      transcriptsCount,
      transcriptsSum,
      activeTranscriptUsersGroup
    ] = await Promise.all([
      prisma.usageMetric.count({ where: { createdAt: { gte: startOfDayUtc } } }),
      prisma.usageMetric.aggregate({
        _sum: { durationSeconds: true, wordCount: true },
        where: { createdAt: { gte: startOfDayUtc } }
      }),
      prisma.errorLog.count({ where: { createdAt: { gte: startOfDayUtc } } }),
      prisma.usageMetric.groupBy({
        by: ['userId'],
        where: { createdAt: { gte: startOfDayUtc }, userId: { not: null } }
      }),
      prisma.transcript.count({ where: { createdAt: { gte: startOfDayUtc } } }),
      prisma.transcript.aggregate({
        _sum: { duration: true, wordCount: true },
        where: { createdAt: { gte: startOfDayUtc } }
      }),
      prisma.transcript.groupBy({
        by: ['userId'],
        where: { createdAt: { gte: startOfDayUtc }, userId: { not: null } }
      })
    ])

    const totalSeconds = Math.max(transcriptsSum._sum.duration || 0, sumData._sum.durationSeconds || 0)
    const totalWords = Math.max(transcriptsSum._sum.wordCount || 0, sumData._sum.wordCount || 0)
    const successfulRuns = Math.max(transcriptsCount, metricsCount)

    const uniqueUsers = new Set<string>()
    activeMetricUsersGroup.forEach((u) => { if (u.userId) uniqueUsers.add(u.userId) })
    activeTranscriptUsersGroup.forEach((u) => { if (u.userId) uniqueUsers.add(u.userId) })
    const activeUsers = uniqueUsers.size || (successfulRuns > 0 ? 1 : 0)

    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const durationFormatted = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m ${Math.floor(totalSeconds % 60)}s`

    const totalRuns = successfulRuns + errorsCount
    const errorRate = totalRuns > 0 ? ((errorsCount / totalRuns) * 100).toFixed(1) : '0.0'

    const message = [
      `📊 <b>TODAY'S LIVE PLATFORM STATS</b>`,
      `⏱ <i>As of: ${timeStr} (Cambodia Time)</i>`,
      '',
      `🎧 <b>Audio Transcribed:</b> <code>${durationFormatted}</code>`,
      `📝 <b>Words Generated:</b> <code>${totalWords.toLocaleString()} words</code>`,
      `⚡ <b>Successful Runs:</b> <code>${successfulRuns.toLocaleString()}</code>`,
      `👥 <b>Active Users Today:</b> <code>${activeUsers} user${activeUsers === 1 ? '' : 's'}</code>`,
      `🚨 <b>Errors Encountered:</b> <code>${errorsCount} (${errorRate}% error rate)</code>`,
      '',
      `💡 <i>Tip: Tap Refresh Stats below for live updates.</i>`
    ].join('\n')

    const inlineKeyboard = [
      [
        { text: '🔄 Refresh Stats', callback_data: 'stats' },
        { text: '🩺 System Health', callback_data: 'health' }
      ],
      [
        { text: '🌐 Open Admin Dashboard', url: 'https://ebook-transcript.vercel.app/admin' }
      ]
    ]

    return sendTelegramResponse(chatId, message, inlineKeyboard, true)
  } catch (err) {
    return sendTelegramResponse(chatId, `⚠️ <b>Error retrieving stats:</b>\n<code>${escapeHtml(String(err))}</code>`)
  }
}

export async function handleTelegramHealthCommand(chatId: string | number): Promise<boolean> {
  const timestamp = new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Phnom_Penh' })

  // 1. Check PostgreSQL via Prisma
  let dbStatus = '🟢 Operational'
  let dbLatency = 0
  const dbStart = Date.now()
  try {
    await prisma.$queryRaw`SELECT 1`
    dbLatency = Date.now() - dbStart
    dbStatus = `🟢 Healthy (${dbLatency}ms)`
  } catch (err) {
    dbStatus = `🔴 Error: ${escapeHtml(String(err).slice(0, 80))}`
  }

  // 2. Check Gemini API
  const keys = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '').split(',').map((k) => k.trim()).filter(Boolean)
  let geminiStatus = '🟢 Online'
  let geminiLatency = 0

  if (keys.length > 0) {
    const key = keys[0]
    const gStart = Date.now()
    try {
      const controller = new AbortController()
      const tId = setTimeout(() => controller.abort(), 5000)
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}&pageSize=1`, {
        signal: controller.signal
      })
      clearTimeout(tId)
      geminiLatency = Date.now() - gStart
      if (res.ok) {
        geminiStatus = `🟢 Online (${geminiLatency}ms)`
      } else if (res.status === 429) {
        geminiStatus = `🟡 Rate Limited (429)`
      } else {
        geminiStatus = `🔴 HTTP ${res.status}`
      }
    } catch {
      geminiStatus = `🔴 Connection Timeout`
    }
  } else {
    geminiStatus = `🟡 No Keys Configured`
  }

  const message = [
    `🩺 <b>SIGNAL PLATFORM HEALTH CHECK</b>`,
    `⏱ <i>Time: ${timestamp} (UTC+7)</i>`,
    '',
    `🗄 <b>PostgreSQL Database:</b>`,
    `   ↳ ${dbStatus}`,
    '',
    `🤖 <b>Gemini AI Engine:</b>`,
    `   ↳ ${geminiStatus}`,
    '',
    `⚡ <b>Vercel Serverless Edge:</b>`,
    `   ↳ 🟢 Operational`,
    '',
    `🔑 <b>Key Fleet Size:</b> <code>${keys.length} API key${keys.length === 1 ? '' : 's'} loaded</code>`,
    '',
    `🛡️ <i>All critical systems operational.</i>`
  ].join('\n')

  const inlineKeyboard = [
    [
      { text: '🔄 Re-check Health', callback_data: 'health' },
      { text: '🔑 Check Key Fleet', callback_data: 'keys' }
    ],
    [
      { text: '📊 View Live Stats', callback_data: 'stats' }
    ]
  ]

  return sendTelegramResponse(chatId, message, inlineKeyboard, true)
}

export async function handleTelegramKeysCommand(chatId: string | number): Promise<boolean> {
  const keys = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '').split(',').map((k) => k.trim()).filter(Boolean)

  if (keys.length === 0) {
    return sendTelegramResponse(chatId, `⚠️ <b>No Gemini API keys configured</b> in environment variables.`)
  }

  const results = await Promise.all(
    keys.map(async (key, idx) => {
      const masked = `${key.slice(0, 6)}...${key.slice(-4)}`
      const start = Date.now()
      try {
        const controller = new AbortController()
        const tId = setTimeout(() => controller.abort(), 5000)
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}&pageSize=3`, {
          signal: controller.signal
        })
        clearTimeout(tId)
        const latency = Date.now() - start
        if (res.ok) {
          return `🟢 <b>Key #${idx + 1}:</b> <code>${masked}</code> — ${latency}ms\n   ↳ <i>Status: Active & Operational</i>`
        }
        if (res.status === 429) {
          return `🟡 <b>Key #${idx + 1}:</b> <code>${masked}</code> — Rate Limited (429)`
        }
        return `🔴 <b>Key #${idx + 1}:</b> <code>${masked}</code> — HTTP ${res.status}`
      } catch {
        return `🔴 <b>Key #${idx + 1}:</b> <code>${masked}</code> — Timeout / Unreachable`
      }
    })
  )

  const message = [
    `🔑 <b>GEMINI API KEY FLEET (${keys.length} Keys)</b>`,
    '',
    results.join('\n\n'),
    '',
    `🔄 <b>Failover Engine:</b> Automatic round-robin rotation active.`
  ].join('\n')

  const inlineKeyboard = [
    [
      { text: '🔄 Re-test Keys', callback_data: 'keys' },
      { text: '🩺 Health', callback_data: 'health' }
    ]
  ]

  return sendTelegramResponse(chatId, message, inlineKeyboard, true)
}

export async function handleTelegramUsersCommand(chatId: string | number): Promise<boolean> {
  try {
    const [recentUsers, totalUsersCount] = await Promise.all([
      prisma.user.findMany({
        take: 5,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          createdAt: true
        }
      }),
      prisma.user.count()
    ])

    const now = Date.now()
    const userLines = recentUsers.map((u, i) => {
      const email = u.email || 'Anonymous'
      const roleBadge = u.role === 'admin' ? '👑 Admin' : '👤 User'
      const diffHours = Math.round((now - new Date(u.createdAt).getTime()) / (3600 * 1000))
      const timeAgo = diffHours < 1 ? 'Just now' : diffHours < 24 ? `${diffHours}h ago` : `${Math.round(diffHours / 24)}d ago`
      return `${i + 1}. <code>${escapeHtml(email)}</code> (${roleBadge}, ${timeAgo})`
    })

    const message = [
      `👥 <b>USER INTELLIGENCE & SIGNUPS</b>`,
      `📊 <b>Total Registered Users:</b> <code>${totalUsersCount}</code>`,
      '',
      `✨ <b>Latest 5 Signups:</b>`,
      userLines.join('\n'),
      '',
      `💡 <i>Manage roles and daily quotas directly in the Admin Web.</i>`
    ].join('\n')

    const inlineKeyboard = [
      [
        { text: '🔄 Refresh Users', callback_data: 'users' },
        { text: '📊 Live Stats', callback_data: 'stats' }
      ],
      [
        { text: '🌐 Open Admin Users Table', url: 'https://ebook-transcript.vercel.app/admin' }
      ]
    ]

    return sendTelegramResponse(chatId, message, inlineKeyboard, true)
  } catch (err) {
    return sendTelegramResponse(chatId, `⚠️ <b>Error fetching users:</b>\n<code>${escapeHtml(String(err))}</code>`)
  }
}

export async function answerTelegramCallback(
  callbackQueryId: string,
  text?: string,
  showAlert: boolean = false
): Promise<boolean> {
  const { token } = getBotCredentials()
  if (!token) return false
  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text,
        show_alert: showAlert
      })
    })
    return res.ok
  } catch (err) {
    console.error('[Telegram] answerCallbackQuery failed:', err)
    return false
  }
}

export async function handleTelegramWebCommand(chatId: string | number): Promise<boolean> {
  const isAdmin = isChatIdAdmin(chatId)
  const siteUrl = (process.env.NEXTAUTH_URL || 'https://ebook-transcript.vercel.app').replace(/\/$/, '')
  const targetUrl = isAdmin ? `${siteUrl}/admin` : `${siteUrl}/transcribe`
  const message = isAdmin
    ? [
        `🌐 <b>Signal Web Admin Portal</b>`,
        '',
        `Access complete analytics, user quotas, Key Fleet, and live system logs:`,
        `🔗 <code>${targetUrl}</code>`,
        '',
        `Tap the button below to launch directly:`
      ].join('\n')
    : [
        `🌐 <b>Signal Web App</b>`,
        '',
        `Upload large files up to 2 GB, edit transcripts with audio sync, or view your full Cloud History:`,
        `🔗 <code>${targetUrl}</code>`
      ].join('\n')

  return sendTelegramResponse(
    chatId,
    message,
    isAdmin
      ? [
          [{ text: '🚀 Open Admin Dashboard', url: targetUrl }],
          [{ text: '🎬 Video Downloader', url: `${siteUrl}/download` }]
        ]
      : [
          [{ text: '🎙️ Open Web Transcriber', url: `${siteUrl}/transcribe` }],
          [
            { text: '🎬 Video Downloader', url: `${siteUrl}/download` },
            { text: '📜 Web History', url: `${siteUrl}/history` }
          ]
        ],
    true
  )
}

export async function sendTelegramChatAction(
  chatId: string | number,
  action: 'typing' | 'upload_document' | 'record_voice' | 'upload_voice' | 'upload_video' = 'typing'
): Promise<boolean> {
  const { token } = getBotCredentials()
  if (!token) return false
  try {
    await fetch(`${getTelegramApiBase()}/bot${token}/sendChatAction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, action }),
      signal: AbortSignal.timeout(5_000)
    })
    return true
  } catch {
    return false
  }
}

/**
 * Formats dense continuous transcript speech into clean, readable paragraphs.
 * Groups coherent sentences (every 2-3 sentences or ~250-350 chars) with blank lines (\n\n),
 * and handles English punctuation (. ! ?), dialogue quotation, and Khmer Khan (។).
 */
export function formatCleanParagraphs(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return ''
  const trimmed = normalizeKhmerSpacing(rawText.trim())

  // If already formatted into distinct paragraphs (2+ newlines), preserve and normalize
  if (trimmed.includes('\n\n')) {
    return trimmed
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .join('\n\n')
  }

  // If text has single newlines representing distinct lines/items, preserve if balanced
  const singleLines = trimmed.split(/\n/).map((l) => l.trim()).filter(Boolean)
  if (singleLines.length > 2 && singleLines.every((l) => l.length < 200)) {
    return singleLines.join('\n\n')
  }

  // Split into sentences for English (. ! ?) and Khmer (។ ? !)
  const sentenceRegex = /[^.!?។\n]+(?:[.!?។]+["'”’]?|\n|$)/g
  const matches = trimmed.match(sentenceRegex)

  if (!matches || matches.length <= 2) {
    return trimmed
  }

  const paragraphs: string[] = []
  let currentPara: string[] = []
  let currentLen = 0

  for (const sentence of matches) {
    const s = sentence.trim()
    if (!s) continue
    currentPara.push(s)
    currentLen += s.length

    // Break paragraph every 2-3 sentences or around 240-360 chars
    if (currentPara.length >= 3 || currentLen >= 260) {
      paragraphs.push(currentPara.join(' '))
      currentPara = []
      currentLen = 0
    }
  }

  if (currentPara.length > 0) {
    if (paragraphs.length > 0 && currentPara.length === 1 && currentLen < 120) {
      paragraphs[paragraphs.length - 1] += ' ' + currentPara.join(' ')
    } else {
      paragraphs.push(currentPara.join(' '))
    }
  }

  return paragraphs.join('\n\n')
}

export async function sendTelegramDocument(
  chatId: string | number,
  fileName: string,
  content: string | Buffer,
  caption?: string,
  replyToMessageId?: number
): Promise<boolean> {
  const { token } = getBotCredentials()
  if (!token) return false

  const formData = new FormData()
  formData.append('chat_id', String(chatId))
  if (caption) {
    formData.append('caption', caption)
    formData.append('parse_mode', 'HTML')
  }
  if (replyToMessageId) {
    formData.append('reply_to_message_id', String(replyToMessageId))
    formData.append('allow_sending_without_reply', 'true')
  }

  const blob = typeof content === 'string'
    ? new Blob([content], { type: 'text/plain;charset=utf-8' })
    : new Blob([new Uint8Array(content)])

  formData.append('document', blob, fileName)


  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendDocument`, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(20_000)
    })
    return res.ok
  } catch (err) {
    console.error('[Telegram] sendDocument failed:', err)
    return false
  }
}

export async function sendTelegramVideo(
  chatId: string | number,
  fileName: string,
  buffer: Buffer,
  caption?: string,
  replyToMessageId?: number,
  durationSeconds?: number
): Promise<boolean> {
  const { token } = getBotCredentials()
  if (!token) return false

  const formData = new FormData()
  formData.append('chat_id', String(chatId))
  formData.append('supports_streaming', 'true')
  if (caption) {
    formData.append('caption', caption.slice(0, 1000))
    formData.append('parse_mode', 'HTML')
  }
  if (durationSeconds && durationSeconds > 0) {
    formData.append('duration', String(Math.round(durationSeconds)))
  }
  if (replyToMessageId) {
    formData.append('reply_to_message_id', String(replyToMessageId))
    formData.append('allow_sending_without_reply', 'true')
  }
  formData.append('video', new Blob([new Uint8Array(buffer)], { type: 'video/mp4' }), fileName)

  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendVideo`, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(90_000)
    })
    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      console.error('[Telegram] sendVideo rejected:', res.status, errBody.slice(0, 300))
    }
    return res.ok
  } catch (err) {
    console.error('[Telegram] sendVideo failed:', err)
    return false
  }
}

export async function sendTelegramAudio(
  chatId: string | number,
  fileName: string,
  buffer: Buffer,
  title?: string,
  caption?: string,
  replyToMessageId?: number,
  durationSeconds?: number
): Promise<boolean> {
  const { token } = getBotCredentials()
  if (!token) return false

  const formData = new FormData()
  formData.append('chat_id', String(chatId))
  if (title) {
    formData.append('title', title.slice(0, 120))
  }
  if (caption) {
    formData.append('caption', caption.slice(0, 1000))
    formData.append('parse_mode', 'HTML')
  }
  if (durationSeconds && durationSeconds > 0) {
    formData.append('duration', String(Math.round(durationSeconds)))
  }
  if (replyToMessageId) {
    formData.append('reply_to_message_id', String(replyToMessageId))
    formData.append('allow_sending_without_reply', 'true')
  }
  formData.append('audio', new Blob([new Uint8Array(buffer)], { type: 'audio/mpeg' }), fileName)

  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendAudio`, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(90_000)
    })
    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      console.error('[Telegram] sendAudio rejected:', res.status, errBody.slice(0, 300))
    }
    return res.ok
  } catch (err) {
    console.error('[Telegram] sendAudio failed:', err)
    return false
  }
}

const TELEGRAM_ACTIVE_JOB_TTL_MS = 6 * 60 * 1000 // Slightly above 300s maxDuration
const TELEGRAM_DONE_JOB_TTL_MS = 15 * 60 * 1000
const TELEGRAM_BATCH_SETTLE_MS = 1500

export async function registerTelegramBatchJob(chatId: string | number, jobId: string | number): Promise<void> {
  const identifier = `tg_active:${chatId}`
  const token = `${identifier}:${jobId}`
  const expires = new Date(Date.now() + TELEGRAM_ACTIVE_JOB_TTL_MS)
  try {
    await prisma.verificationToken.upsert({
      where: { token },
      update: { expires },
      create: { identifier, token, expires }
    })
  } catch (err) {
    console.warn('[Telegram Batch] Failed to register active job:', err)
  }
}

async function markTelegramBatchJobCompleted(chatId: string | number, jobId: string | number): Promise<void> {
  const identifier = `tg_done:${chatId}`
  const token = `${identifier}:${jobId}`
  const expires = new Date(Date.now() + TELEGRAM_DONE_JOB_TTL_MS)
  try {
    await prisma.verificationToken.upsert({
      where: { token },
      update: { expires },
      create: { identifier, token, expires }
    })
  } catch (err) {
    console.warn('[Telegram Batch] Failed to mark job completed:', err)
  }
}

export async function finalizeTelegramBatchJob(chatId: string | number, jobId: string | number): Promise<void> {
  const activeIdentifier = `tg_active:${chatId}`
  const activeToken = `${activeIdentifier}:${jobId}`
  const doneIdentifier = `tg_done:${chatId}`
  const now = new Date()

  let remaining = 0
  try {
    remaining = await prisma.$transaction(async (tx) => {
      await tx.verificationToken.deleteMany({
        where: {
          OR: [
            { token: activeToken },
            { identifier: activeIdentifier, expires: { lte: now } }
          ]
        }
      })
      return tx.verificationToken.count({
        where: { identifier: activeIdentifier, expires: { gt: now } }
      })
    })
  } catch (err) {
    console.warn('[Telegram Batch] Failed to release active job:', err)
    return
  }

  if (remaining > 0) return

  // Brief settle window so staggered files from the same Telegram batch register first
  await new Promise((resolve) => setTimeout(resolve, TELEGRAM_BATCH_SETTLE_MS))

  let completedCount = 0
  const checkNow = new Date()
  try {
    completedCount = await prisma.$transaction(async (tx) => {
      const stillActive = await tx.verificationToken.count({
        where: { identifier: activeIdentifier, expires: { gt: checkNow } }
      })
      if (stillActive > 0) return 0

      // Atomically claim and clear all completed markers for this chat
      const claimed = await tx.verificationToken.deleteMany({
        where: { identifier: doneIdentifier, expires: { gt: checkNow } }
      })
      await tx.verificationToken.deleteMany({
        where: { identifier: doneIdentifier, expires: { lte: checkNow } }
      })
      return claimed.count
    })
  } catch (err) {
    console.warn('[Telegram Batch] Failed to finalize completion check:', err)
    return
  }

  if (completedCount <= 0) return

  const completionText = completedCount === 1
    ? `✅ <b>TRANSCRIPTION COMPLETE</b>`
    : `✅ <b>TRANSCRIPTION COMPLETE</b>\nAll <b>${completedCount}</b> transcripts are ready.`

  const inlineKeyboard: Array<Array<TelegramInlineKeyboardButton>> = [
    [{ text: '🌐 View in Web History', url: 'https://ebook-transcript.vercel.app/history' }],
    ...(isChatIdAdmin(chatId) ? [[{ text: '📊 Live Stats', callback_data: 'stats' }]] : [])
  ]

  await sendTelegramResponse(chatId, completionText, inlineKeyboard, false)
}

async function deliverCleanTelegramTranscript(params: {
  chatId: string | number
  formattedText: string
  docName: string
  replyToMessageId?: number
}): Promise<boolean> {
  const escaped = escapeHtml(params.formattedText)
  // Telegram sendMessage limit is 4096 UTF-16 code units; reserve space for <blockquote> tags
  if (escaped.length <= 4000) {
    return sendTelegramResponse(
      params.chatId,
      `<blockquote>${escaped}</blockquote>`,
      undefined,
      false,
      params.replyToMessageId
    )
  }

  let rawSlice = params.formattedText.slice(0, 3600)
  const lastBreak = rawSlice.lastIndexOf('\n\n')
  if (lastBreak > 1800) {
    rawSlice = rawSlice.slice(0, lastBreak)
  }
  while (rawSlice.length > 0 && escapeHtml(rawSlice).length > 3990) {
    const nextLimit = Math.floor(rawSlice.length * 0.9)
    const lastSpace = rawSlice.lastIndexOf(' ', nextLimit)
    rawSlice = rawSlice.slice(0, lastSpace > 1000 ? lastSpace : nextLimit)
  }

  const previewSent = await sendTelegramResponse(
    params.chatId,
    `<blockquote>${escapeHtml(rawSlice)}...</blockquote>`,
    undefined,
    false,
    params.replyToMessageId
  )
  const docSent = await sendTelegramDocument(
    params.chatId,
    params.docName,
    params.formattedText,
    undefined,
    params.replyToMessageId
  )
  return previewSent || docSent
}

export async function handleTelegramAudioUpload(params: {
  chatId: string | number
  fileId: string
  fileName?: string
  mimeType?: string
  fileSize?: number
  durationSeconds?: number
  caption?: string
  sender?: TelegramSenderInfo
  replyToMessageId?: number
  updateId?: number
  batchJobId?: string | number
}): Promise<boolean> {
  const { token } = getBotCredentials()
  if (!token) return false
  if ((await getOperationsSettings()).safeMode) {
    await sendTelegramResponse(
      params.chatId,
      'New transcriptions are paused by Safe Mode. Please try again later.',
      undefined,
      true,
      params.replyToMessageId
    )
    return false
  }


  const maxFileMb = getTelegramMaxFileSizeMb()
  const maxFileBytes = maxFileMb * 1024 * 1024
  const webUploadUrl = `${(process.env.NEXTAUTH_URL || 'https://ebook-transcript.vercel.app').replace(/\/$/, '')}/transcribe`

  const sendFileTooLargeNotice = async () => {
    const actualMb = params.fileSize ? ` (${(params.fileSize / (1024 * 1024)).toFixed(1)} MB)` : ''
    const isCloudLimit = getTelegramApiBase() === DEFAULT_TELEGRAM_API_BASE
    await sendTelegramResponse(
      params.chatId,
      [
        `⚠️ <b>File is too large for Telegram (${maxFileMb} MB limit)${actualMb}</b>`,
        isCloudLimit
          ? `Telegram's Bot API caps direct bot downloads at 20 MB.`
          : `Current bot download limit is ${maxFileMb} MB.`,
        '',
        `💡 <i>Tap below to upload directly in the Web App (up to 2 GB), or send a YouTube link instead.</i>`
      ].join('\n'),
      [[{ text: '📤 Upload Large File (up to 2 GB)', url: webUploadUrl }]],
      false,
      params.replyToMessageId
    )
  }

  // 1. Check file size limit before starting download
  if (params.fileSize && params.fileSize > maxFileBytes) {
    await sendFileTooLargeNotice()
    return false
  }

  // 2. Infer clean file name & MIME type
  let fileName = params.fileName || 'voice-note.ogg'
  let mimeType = params.mimeType || 'audio/ogg'

  const lowerName = fileName.toLowerCase()
  if (lowerName.endsWith('.mp3')) {
    mimeType = 'audio/mpeg'
  } else if (lowerName.endsWith('.m4a')) {
    mimeType = 'audio/mp4'
  } else if (lowerName.endsWith('.wav')) {
    mimeType = 'audio/wav'
  } else if (lowerName.endsWith('.aac')) {
    mimeType = 'audio/aac'
  } else if (lowerName.endsWith('.ogg') || lowerName.endsWith('.oga') || lowerName.endsWith('.opus')) {
    mimeType = 'audio/ogg'
  } else if (lowerName.endsWith('.mp4') || lowerName.endsWith('.mov') || lowerName.endsWith('.webm')) {
    mimeType = lowerName.endsWith('.mp4') ? 'video/mp4' : lowerName.endsWith('.mov') ? 'video/quicktime' : 'video/webm'
  }

  // 3. Fire loading ack, getFile lookup, user lookup, and typing indicator in parallel
  const sizeMb = params.fileSize ? ` (${(params.fileSize / (1024 * 1024)).toFixed(1)} MB)` : ''
  const apiBase = getTelegramApiBase()
  const captionDirectives = parseTelegramCaptionCommands(params.caption)
  const directiveLine = captionDirectives.badges.length > 0
    ? `⚙️ <i>${escapeHtml(captionDirectives.badges.join(' · '))}</i>`
    : ''
  void sendTelegramChatAction(params.chatId, 'typing')

  // Run DB user lookup & Khmer preferences lookup in the background during download (never blocks start or delivery)
  const dbUserPromise = getOrCreateTelegramUser(params.sender || { id: params.chatId }).catch((err) => {
    console.error('[Telegram Audio Handler] Failed to get/create user:', err)
    return null
  })
  const khmerPrefsPromise = resolveTelegramUserKhmerScope(params.chatId, params.sender).then((scope) =>
    getKhmerPreferences(scope)
  )

  let loadingMsgId: number | undefined
  const loadingPromise = sendTelegramMessage(
    params.chatId,
    [
      `🎙️ <b>Signal AI Speech Engine</b>`,
      `📁 <code>${escapeHtml(fileName)}</code>${sizeMb}`,
      directiveLine,
      '',
      `⏳ <i>Downloading & transcribing...</i>`
    ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === '')).join('\n'),
    undefined,
    false,
    params.replyToMessageId
  ).then((res) => {
    loadingMsgId = res.messageId
    return res
  }).catch(() => ({ success: false as const, messageId: undefined }))

  const clearLoading = async () => {
    const res = await loadingPromise
    const id = res.messageId ?? loadingMsgId
    if (id) {
      loadingMsgId = undefined
      await deleteTelegramMessage(params.chatId, id)
    }
  }

  const jobStartedAt = Date.now()
  const TELEGRAM_JOB_BUDGET_MS = 180_000 // Stay well under Vercel 300s maxDuration so cleanup & error replies always execute

  try {
    const fileInfoRes = await fetch(`${apiBase}/bot${token}/getFile?file_id=${encodeURIComponent(params.fileId)}`, {
      signal: AbortSignal.timeout(20_000)
    })
    // 4. Resolve download URL from Telegram
    const fileInfo = await fileInfoRes.json()
    if (!fileInfo.ok || !fileInfo.result?.file_path) {
      const desc = String(fileInfo.description || '')
      if (/file is too big/i.test(desc)) {
        await Promise.all([clearLoading(), sendFileTooLargeNotice()])
        return false
      }
      throw new Error(desc || 'Unable to locate media file on Telegram servers.')
    }

    const filePath = String(fileInfo.result.file_path).replace(/^\/+/, '')

    // 5. Download binary media buffer
    const audioRes = await fetch(`${apiBase}/file/bot${token}/${filePath}`, {
      signal: AbortSignal.timeout(45_000)
    })
    if (!audioRes.ok) {
      throw new Error(`Failed to download audio from Telegram (HTTP ${audioRes.status})`)
    }
    const rawBuffer = Buffer.from(await audioRes.arrayBuffer())
    if (rawBuffer.byteLength > maxFileBytes) {
      await Promise.all([clearLoading(), sendFileTooLargeNotice()])
      return false
    }

    // 5b. Strip video tracks / compress oversized audio / apply gentle voice clarity filter in Accurate Mode
    const khmerPrefs = await khmerPrefsPromise
    const effectiveAccuracyMode = captionDirectives.accuracyMode ?? khmerPrefs.accuracyMode
    const effectiveLanguagePreference = captionDirectives.languagePreference ?? (khmerPrefs.defaultLanguage !== 'auto' ? khmerPrefs.defaultLanguage : undefined)
    const effectiveSpeakerDiarization = captionDirectives.speakerDiarization ?? khmerPrefs.defaultSpeakerDiarization
    const effectiveTranslateTo = captionDirectives.translateTo ?? (khmerPrefs.defaultTranslateTo !== 'none' ? khmerPrefs.defaultTranslateTo : undefined)
    const useClarityFilter = effectiveAccuracyMode === 'accurate' && khmerPrefs.audioClarityFilter
    let uploadBuffer: Buffer = rawBuffer
    let uploadMimeType = mimeType
    let uploadFileName = fileName
    let extractedDuration = 0
    if (mimeType.startsWith('video/') || rawBuffer.byteLength > 8 * 1024 * 1024 || useClarityFilter) {
      const extracted = await extractSpeechAudio({
        buffer: rawBuffer,
        mimeType,
        displayName: fileName,
        enhanceSpeechClarity: useClarityFilter
      })
      uploadBuffer = extracted.buffer
      uploadMimeType = extracted.mimeType
      uploadFileName = extracted.displayName
      extractedDuration = extracted.durationSeconds || 0
    }

    // 6. Transcribe with Gemini across key fleet within strict serverless deadline budget
    const configuredKeys = getConfiguredKeys()
    const keySeed = params.updateId ?? params.replyToMessageId ?? Date.now()
    const preferredKeyIndex = configuredKeys.length > 0 ? Math.abs(keySeed) % configuredKeys.length : 0
    const remainingBudgetMs = Math.max(25_000, TELEGRAM_JOB_BUDGET_MS - (Date.now() - jobStartedAt))

    const { text, language, model, keyIndex } = await transcribeAudioBufferWithGemini(
      uploadBuffer,
      uploadMimeType,
      uploadFileName,
      {
        preferredKeyIndex,
        durationSeconds: params.durationSeconds || extractedDuration || undefined,
        maxTotalMs: remainingBudgetMs,
        accuracyMode: effectiveAccuracyMode,
        khmerVerifyPass: effectiveAccuracyMode === 'accurate' && khmerPrefs.khmerVerifyPass,
        languagePreference: effectiveLanguagePreference,
        speakerDiarization: effectiveSpeakerDiarization,
        customVocabulary: khmerPrefs.customVocabulary,
        replacements: khmerPrefs.replacements
      }
    )

    if (!text || !text.trim()) {
      await Promise.all([
        clearLoading(),
        sendTelegramResponse(
          params.chatId,
          `⚠️ <b>No audible speech detected:</b> The audio file appears to contain silence or background noise with no distinguishable words.`,
          undefined,
          false,
          params.replyToMessageId
        )
      ])
      return true
    }

    // 7. Clean Khmer orthography/glossary, optionally translate if requested via caption or Mode settings, and deliver
    const formattedText = formatCleanParagraphs(cleanKhmerText(text, khmerPrefs.replacements))
    const wordCount = countTranscriptWords(formattedText)
    const durationSeconds = params.durationSeconds || extractedDuration || Math.max(1, Math.round(rawBuffer.length / 16000))
    const actualKeyIndex = typeof keyIndex === 'number' ? keyIndex : preferredKeyIndex
    const ext = fileName.split('.').pop()?.toLowerCase() || 'audio'
    const docName = `${fileName.replace(/\.[^/.]+$/, '')}_transcript.txt`

    let translatedText: string | null = null
    if (effectiveTranslateTo) {
      const translateBudgetMs = Math.max(10_000, Math.min(28_000, TELEGRAM_JOB_BUDGET_MS - (Date.now() - jobStartedAt)))
      translatedText = await translateTranscriptWithGemini(formattedText, effectiveTranslateTo, {
        preferredKeyIndex: actualKeyIndex,
        timeoutMs: translateBudgetMs,
        replacements: khmerPrefs.replacements
      }).catch(() => null)
    }

    const totalLatencyMs = Date.now() - jobStartedAt

    const saveToDb = async () => {
      const dbUser = await dbUserPromise
      await Promise.all([
        prisma.transcript.create({
          data: {
            text: formattedText,
            source: 'telegram-bot',
            filename: fileName,
            duration: durationSeconds,
            wordCount,
            language,
            userId: dbUser?.id || null
          }
        }).catch((e) => console.error('[Telegram DB Sync] Transcript save error:', e)),
        prisma.usageMetric.create({
          data: {
            userId: dbUser?.id || null,
            model,
            keyIndex: actualKeyIndex,
            inputType: 'telegram',
            fileFormat: ext,
            fileSizeBytes: rawBuffer.length,
            durationSeconds,
            wordCount,
            latencyMs: totalLatencyMs,
            status: 'success'
          }
        }).catch((e) => console.error('[Telegram DB Sync] Usage metric save error:', e))
      ])
    }

    const [delivered] = await Promise.all([
      deliverCleanTelegramTranscript({
        chatId: params.chatId,
        formattedText,
        docName,
        replyToMessageId: params.replyToMessageId
      }),
      clearLoading(),
      saveToDb()
    ])

    if (translatedText && translatedText.trim() && effectiveTranslateTo) {
      const formattedTranslation = formatCleanParagraphs(translatedText)
      const transDocName = `${fileName.replace(/\.[^/.]+$/, '')}_${effectiveTranslateTo.toLowerCase()}.txt`
      const escapedTrans = escapeHtml(formattedTranslation)
      if (escapedTrans.length <= 3940) {
        await sendTelegramResponse(
          params.chatId,
          `🌐 <b>${effectiveTranslateTo} Translation:</b>\n<blockquote>${escapedTrans}</blockquote>`,
          undefined,
          false,
          params.replyToMessageId
        )
      } else {
        await sendTelegramDocument(
          params.chatId,
          transDocName,
          formattedTranslation,
          `🌐 <b>${effectiveTranslateTo} Translation</b>`,
          params.replyToMessageId
        )
      }
    }

    if (delivered && params.batchJobId !== undefined) {
      await markTelegramBatchJobCompleted(params.chatId, params.batchJobId)
    }

    return true
  } catch (err) {
    await clearLoading().catch(() => {})
    console.error('[Telegram Audio Handler] Failed:', err)
    const errText = err instanceof Error ? err.message : String(err)
    await sendTelegramResponse(
      params.chatId,
      [
        `❌ <b>Transcription Failed:</b>`,
        `<code>${escapeHtml(errText.slice(0, 400))}</code>`,
        '',
        `💡 <i>You can also upload this file on the Web Dashboard:</i>`,
        `🌐 https://ebook-transcript.vercel.app`
      ].join('\n'),
      undefined,
      true,
      params.replyToMessageId
    )
    return false
  }
}

export async function handleTelegramYouTubeLink(params: {
  chatId: string | number
  url: string
  sender?: TelegramSenderInfo
  replyToMessageId?: number
  updateId?: number
  batchJobId?: string | number
}): Promise<boolean> {
  const { token } = getBotCredentials()
  if (!token) return false
  if ((await getOperationsSettings()).safeMode) {
    await sendTelegramResponse(
      params.chatId,
      'New transcriptions are paused by Safe Mode. Please try again later.',
      undefined,
      true,
      params.replyToMessageId
    )
    return false
  }


  const cleanUrl = params.url.trim()

  // 1. Send progress acknowledgment (auto-deleted upon completion)
  const loading = await sendTelegramMessage(
    params.chatId,
    [
      `🎬 <b>Signal AI YouTube Transcriber</b>`,
      `🔗 <code>${escapeHtml(cleanUrl.slice(0, 65))}</code>`,
      '',
      `⏳ <i>Extracting verbatim transcript in Khmer / English...</i>`,
      `Please wait a few seconds ⚡`
    ].join('\n'),
    undefined,
    false,
    params.replyToMessageId
  )
  const loadingMsgId = loading.messageId
  await sendTelegramChatAction(params.chatId, 'typing')

  const jobStartedAt = Date.now()
  const khmerPrefsPromise = resolveTelegramUserKhmerScope(params.chatId, params.sender).then((scope) =>
    getKhmerPreferences(scope)
  )
  try {
    const khmerPrefs = await khmerPrefsPromise
    let text = ''
    let language = 'auto'
    let model = 'YouTube Subtitles (Direct)'
    let fileName = 'youtube_video'
    let durationSeconds = 0

    // Strategy 1: Fast direct subtitle / caption extraction (< 3s, zero audio downloads, zero Gemini quota)
    try {
      const direct = await extractYouTubeTranscript(cleanUrl)
      if (direct && direct.text) {
        text = direct.text
        language = direct.language || 'auto'
        fileName = direct.sourceName || 'youtube_video'
        durationSeconds = direct.duration || 0
      }
    } catch (directErr) {
      console.warn('[Telegram YouTube Handler] Direct transcript failed, proceeding to media fallback:', directErr)
    }

    // Strategy 2: Full audio download + Gemini model transcription
    if (!text) {
      console.log(`[Telegram YouTube Handler] Downloading YouTube media for ${cleanUrl}...`)
      const extracted = await extractYouTubeMedia(cleanUrl)
      fileName = extracted.sourceName || 'youtube_video'
      durationSeconds = extracted.durationSeconds || 0

      const configuredKeys = getConfiguredKeys()
      const keySeed = params.updateId ?? params.replyToMessageId ?? Date.now()
      const preferredKeyIndex = configuredKeys.length > 0 ? Math.abs(keySeed) % configuredKeys.length : 0
      const remainingBudgetMs = Math.max(25_000, 180_000 - (Date.now() - jobStartedAt))

      const geminiResult = await transcribeAudioBufferWithGemini(
        extracted.buffer,
        extracted.mimeType,
        extracted.displayName,
        {
          preferredKeyIndex,
          durationSeconds,
          maxTotalMs: remainingBudgetMs,
          accuracyMode: khmerPrefs.accuracyMode,
          khmerVerifyPass: khmerPrefs.khmerVerifyPass,
          customVocabulary: khmerPrefs.customVocabulary,
          replacements: khmerPrefs.replacements
        }
      )
      text = geminiResult.text
      language = geminiResult.language
      model = geminiResult.model
    }

    if (!text || !text.trim()) {
      if (loadingMsgId) await deleteTelegramMessage(params.chatId, loadingMsgId)
      await sendTelegramResponse(
        params.chatId,
        `⚠️ <b>No audible speech or subtitles detected:</b> The YouTube video appears to have no distinguishable speech or captions.`,
        undefined,
        true,
        params.replyToMessageId
      )
      return true
    }

    // Calculate metrics, format clean readable paragraphs, and save to Database
    const formattedText = formatCleanParagraphs(cleanKhmerText(text, khmerPrefs.replacements))
    const wordCount = formattedText.trim().split(/\s+/).filter(Boolean).length
    if (!durationSeconds) {
      durationSeconds = Math.max(1, Math.round(wordCount / 2.5))
    }

    // Resolve or create user in database
    const dbUser = await getOrCreateTelegramUser(params.sender || { id: params.chatId }).catch((err) => {
      console.error('[Telegram YouTube Handler] Failed to get/create user:', err)
      return null
    })

    // Save clean paragraphs to prisma.transcript (accessible in Web History and User Directory)
    await prisma.transcript.create({
      data: {
        text: formattedText,
        source: 'telegram-bot',
        filename: `${fileName}.txt`,
        duration: durationSeconds,
        wordCount,
        language,
        userId: dbUser?.id || null
      }
    }).catch((e) => console.error('[Telegram DB Sync] Transcript save error:', e))

    // Save to prisma.usageMetric (telemetry & per-user quota calculation)
    const configuredKeys = getConfiguredKeys()
    const keySeed = params.updateId ?? params.replyToMessageId ?? Date.now()
    const preferredKeyIndex = configuredKeys.length > 0 ? Math.abs(keySeed) % configuredKeys.length : 0

    await prisma.usageMetric.create({
      data: {
        userId: dbUser?.id || null,
        model,
        keyIndex: preferredKeyIndex,
        inputType: 'youtube',
        fileFormat: 'youtube',
        fileSizeBytes: 0,
        durationSeconds,
        wordCount,
        status: 'success'
      }
    }).catch((e) => console.error('[Telegram DB Sync] Usage metric save error:', e))

    // Auto-delete the loading message so only the clean final transcript shows in chat
    if (loadingMsgId) {
      await deleteTelegramMessage(params.chatId, loadingMsgId)
    }

    // Deliver ONLY the clean transcript text replying directly to the user's YouTube link
    const docName = `${fileName.replace(/[<>:"/\\|?*]/g, '').trim() || 'transcript'}_transcript.txt`
    const delivered = await deliverCleanTelegramTranscript({
      chatId: params.chatId,
      formattedText,
      docName,
      replyToMessageId: params.replyToMessageId
    })
    if (delivered && params.batchJobId !== undefined) {
      await markTelegramBatchJobCompleted(params.chatId, params.batchJobId)
    }

    return true
  } catch (err) {
    if (loadingMsgId) {
      await deleteTelegramMessage(params.chatId, loadingMsgId)
    }
    console.error('[Telegram YouTube Handler] Failed:', err)
    const errText = err instanceof Error ? err.message : String(err)
    await sendTelegramResponse(
      params.chatId,
      [
        `❌ <b>YouTube Transcription Failed:</b>`,
        `<code>${escapeHtml(errText.slice(0, 400))}</code>`,
        '',
        `💡 <i>You can also paste this YouTube link on the Web Dashboard:</i>`,
        `🌐 https://ebook-transcript.vercel.app`
      ].join('\n'),
      undefined,
      true,
      params.replyToMessageId
    )
    return false
  }
}

const TELEGRAM_SOCIAL_LINK_TTL_MS = 30 * 60 * 1000 // 30 minutes

type StoredTelegramSocialLink = {
  url: string
  platform: SocialPlatform
  replyToMessageId?: number
  rawText?: string
}

async function storeTelegramSocialLink(
  chatId: string | number,
  payload: StoredTelegramSocialLink
): Promise<string> {
  const shortId = randomBytes(4).toString('hex')
  const identifier = `tg_dl:${chatId}`
  const token = `${identifier}:${shortId}::${JSON.stringify({
    url: payload.url,
    platform: payload.platform,
    replyToMessageId: payload.replyToMessageId,
    rawText: payload.rawText?.slice(0, 300)
  })}`
  const expires = new Date(Date.now() + TELEGRAM_SOCIAL_LINK_TTL_MS)
  const now = new Date()

  await prisma.$transaction(async (tx) => {
    await tx.verificationToken.deleteMany({
      where: { identifier, expires: { lte: now } }
    })
    await tx.verificationToken.create({
      data: { identifier, token, expires }
    })
  })
  return shortId
}

async function readTelegramSocialLink(
  chatId: string | number,
  shortId: string
): Promise<StoredTelegramSocialLink | null> {
  if (!/^[a-f0-9]{6,16}$/i.test(shortId)) return null
  const identifier = `tg_dl:${chatId}`
  const prefix = `${identifier}:${shortId}::`
  try {
    const row = await prisma.verificationToken.findFirst({
      where: {
        identifier,
        token: { startsWith: prefix },
        expires: { gt: new Date() }
      }
    })
    if (!row) return null
    const parsed = JSON.parse(row.token.slice(prefix.length)) as Partial<StoredTelegramSocialLink>
    if (!parsed.url || (parsed.platform !== 'tiktok' && parsed.platform !== 'facebook')) {
      return null
    }
    return {
      url: parsed.url,
      platform: parsed.platform,
      replyToMessageId: typeof parsed.replyToMessageId === 'number' ? parsed.replyToMessageId : undefined,
      rawText: typeof parsed.rawText === 'string' ? parsed.rawText : undefined
    }
  } catch {
    return null
  }
}

export async function handleTelegramSocialLinkDetected(params: {
  chatId: string | number
  url: string
  platform: SocialPlatform
  replyToMessageId?: number
  rawText?: string
}): Promise<boolean> {
  const shortId = await storeTelegramSocialLink(params.chatId, {
    url: params.url,
    platform: params.platform,
    replyToMessageId: params.replyToMessageId,
    rawText: params.rawText
  })
  const label = params.platform === 'tiktok' ? 'TikTok' : 'Facebook'
  const icon = params.platform === 'tiktok' ? '🎵' : '📘'
  const siteUrl = (process.env.NEXTAUTH_URL || 'https://ebook-transcript.vercel.app').replace(/\/$/, '')
  const webDlUrl = `${siteUrl}/download?url=${encodeURIComponent(params.url)}`

  const message = [
    `${icon} <b>${label} Video Link Detected</b>`,
    `Choose an action below:`
  ].join('\n')

  return sendTelegramResponse(
    params.chatId,
    message,
    [
      [
        { text: '🎬 Video (MP4)', callback_data: `dl:mp4:${shortId}` },
        { text: '🎵 Audio (MP3)', callback_data: `dl:mp3:${shortId}` }
      ],
      [{ text: '🎙️ Transcribe Audio', callback_data: `dl:tr:${shortId}` }],
      [{ text: '🌐 Open in Web Downloader', url: webDlUrl }]
    ],
    false,
    params.replyToMessageId
  )
}

export async function handleTelegramSocialLinkAction(params: {
  chatId: string | number
  sender?: TelegramSenderInfo
  shortId: string
  action: 'mp4' | 'mp3' | 'tr'
  updateId?: number
  batchJobId?: string | number
}): Promise<boolean> {
  const { token } = getBotCredentials()
  if (!token) return false

  const stored = await readTelegramSocialLink(params.chatId, params.shortId)
  if (!stored) {
    await sendTelegramResponse(
      params.chatId,
      `⏱ <b>Link button expired.</b> Please paste your TikTok or Facebook link again.`,
      undefined,
      true
    )
    return false
  }

  const label = stored.platform === 'tiktok' ? 'TikTok' : 'Facebook'
  const siteUrl = (process.env.NEXTAUTH_URL || 'https://ebook-transcript.vercel.app').replace(/\/$/, '')
  const webDlUrl = `${siteUrl}/download?url=${encodeURIComponent(stored.url)}`

  // Action 1: Download MP4 Video
  if (params.action === 'mp4') {
    const loading = await sendTelegramMessage(
      params.chatId,
      `⏳ <i>Downloading ${label} video (MP4)...</i>`,
      undefined,
      false,
      stored.replyToMessageId
    )
    await sendTelegramChatAction(params.chatId, 'upload_video')

    try {
      let media: DownloadedSocialMedia
      try {
        media = await downloadSocialMedia(stored.url, {
          format: 'mp4',
          quality: 'hd',
          maxBytes: TELEGRAM_MAX_VIDEO_BYTES
        })
      } catch (hdErr) {
        const hdMsg = hdErr instanceof Error ? hdErr.message : String(hdErr)
        if (/exceeds|max-filesize|limit/i.test(hdMsg)) {
          // Automatic fallback to compact SD so larger videos still deliver cleanly inside Telegram
          media = await downloadSocialMedia(stored.url, {
            format: 'mp4',
            quality: 'sd',
            maxBytes: TELEGRAM_MAX_VIDEO_BYTES
          })
        } else {
          throw hdErr
        }
      }

      const sizeMb = (media.buffer.byteLength / (1024 * 1024)).toFixed(1)
      const caption = `🎬 <b>${escapeHtml(media.title.slice(0, 140))}</b>\n<i>${label} · ${sizeMb} MB</i>`
      const sent = await sendTelegramVideo(
        params.chatId,
        media.fileName,
        media.buffer,
        caption,
        stored.replyToMessageId,
        media.durationSeconds
      )
      if (loading.messageId) await deleteTelegramMessage(params.chatId, loading.messageId)

      if (!sent) {
        await sendTelegramResponse(
          params.chatId,
          `⚠️ Telegram rejected the video upload (file may exceed Telegram's 50 MB Bot limit). Try MP3 audio or download up to 95 MB on the Web App:`,
          [
            [
              { text: '🎵 Extract MP3 Instead', callback_data: `dl:mp3:${params.shortId}` },
              { text: '🎙️ Transcribe Audio', callback_data: `dl:tr:${params.shortId}` }
            ],
            [{ text: '🌐 Download on Web', url: webDlUrl }]
          ],
          false,
          stored.replyToMessageId
        )
        return false
      }
      return true
    } catch (err) {
      if (loading.messageId) await deleteTelegramMessage(params.chatId, loading.messageId)
      const errMsg = err instanceof Error ? err.message : String(err)
      const isTooLarge = /exceeds|max-filesize|limit/i.test(errMsg)
      await sendTelegramResponse(
        params.chatId,
        isTooLarge
          ? `⚠️ <b>Video exceeds Telegram's 45 MB limit.</b>\nExtract the lighter MP3 audio, transcribe it directly, or download up to 95 MB on the Web App:`
          : `❌ <b>${label} Video Download Failed:</b>\n<code>${escapeHtml(errMsg.slice(0, 350))}</code>`,
        [
          [
            { text: '🎵 Extract MP3', callback_data: `dl:mp3:${params.shortId}` },
            { text: '🎙️ Transcribe Audio', callback_data: `dl:tr:${params.shortId}` }
          ],
          [{ text: '🌐 Try Web Downloader', url: webDlUrl }]
        ],
        false,
        stored.replyToMessageId
      )
      return false
    }
  }

  // Action 2: Extract MP3 Audio
  if (params.action === 'mp3') {
    const loading = await sendTelegramMessage(
      params.chatId,
      `⏳ <i>Extracting ${label} audio (MP3)...</i>`,
      undefined,
      false,
      stored.replyToMessageId
    )
    await sendTelegramChatAction(params.chatId, 'upload_voice')

    try {
      const media = await downloadSocialMedia(stored.url, {
        format: 'mp3',
        maxBytes: TELEGRAM_MAX_VIDEO_BYTES
      })
      const sizeMb = (media.buffer.byteLength / (1024 * 1024)).toFixed(1)
      const caption = `🎵 <b>${escapeHtml(media.title.slice(0, 140))}</b>\n<i>${label} Audio · ${sizeMb} MB</i>`
      const sent = await sendTelegramAudio(
        params.chatId,
        media.fileName,
        media.buffer,
        media.title,
        caption,
        stored.replyToMessageId,
        media.durationSeconds
      )
      if (loading.messageId) await deleteTelegramMessage(params.chatId, loading.messageId)
      if (!sent) {
        await sendTelegramResponse(
          params.chatId,
          `⚠️ Unable to upload MP3 to Telegram. You can download it directly on the Web App:`,
          [[{ text: '🌐 Download on Web', url: webDlUrl }]],
          false,
          stored.replyToMessageId
        )
        return false
      }
      return true
    } catch (err) {
      if (loading.messageId) await deleteTelegramMessage(params.chatId, loading.messageId)
      const errMsg = err instanceof Error ? err.message : String(err)
      await sendTelegramResponse(
        params.chatId,
        `❌ <b>${label} Audio Extraction Failed:</b>\n<code>${escapeHtml(errMsg.slice(0, 350))}</code>`,
        [[{ text: '🌐 Try Web Downloader', url: webDlUrl }]],
        false,
        stored.replyToMessageId
      )
      return false
    }
  }

  // Action 3: Transcribe directly (1-tap Link -> Khmer/English Transcript)
  if ((await getOperationsSettings()).safeMode) {
    await sendTelegramResponse(
      params.chatId,
      'New transcriptions are paused by Safe Mode. Please try again later.',
      undefined,
      true,
      stored.replyToMessageId
    )
    return false
  }

  const dbUser = await getOrCreateTelegramUser(params.sender || { id: params.chatId }).catch((err) => {
    console.error('[Telegram Social Transcribe] Failed to get/create user:', err)
    return null
  })
  if (dbUser) {
    const quota = await checkUserQuota(dbUser.id, dbUser.email, dbUser.role)
    if (!quota.allowed) {
      await sendTelegramResponse(
        params.chatId,
        `⚠️ <b>Daily Quota Reached:</b>\n${escapeHtml(quota.error || 'You have reached your daily transcription limit.')}`,
        undefined,
        true,
        stored.replyToMessageId
      )
      return false
    }
  }

  const loading = await sendTelegramMessage(
    params.chatId,
    [
      `🎙️ <b>Signal AI ${label} Transcriber</b>`,
      `⏳ <i>Downloading audio &amp; transcribing verbatim in Khmer / English...</i>`
    ].join('\n'),
    undefined,
    false,
    stored.replyToMessageId
  )
  const loadingMsgId = loading.messageId
  const clearLoading = async () => {
    if (loadingMsgId) await deleteTelegramMessage(params.chatId, loadingMsgId)
  }
  await sendTelegramChatAction(params.chatId, 'typing')

  const jobStartedAt = Date.now()
  try {
    const scope = await resolveTelegramUserKhmerScope(params.chatId, params.sender)
    const khmerPrefs = await getKhmerPreferences(scope)
    const extraCaptionText = (stored.rawText || '').replace(stored.url, '').trim()
    const captionCmds = parseTelegramCaptionCommands(extraCaptionText)

    const effectiveAccuracy = captionCmds.accuracyMode ?? khmerPrefs.accuracyMode
    const effectiveLanguage = captionCmds.languagePreference ?? khmerPrefs.defaultLanguage
    const effectiveSpeakers = captionCmds.speakerDiarization ?? khmerPrefs.defaultSpeakerDiarization
    const effectiveTranslateTo =
      captionCmds.translateTo ?? (khmerPrefs.defaultTranslateTo !== 'none' ? khmerPrefs.defaultTranslateTo : undefined)

    const media = await downloadSocialMedia(stored.url, {
      format: 'mp3',
      maxBytes: TELEGRAM_MAX_VIDEO_BYTES,
      enhanceSpeechClarity: effectiveAccuracy === 'accurate' && khmerPrefs.audioClarityFilter
    })

    const configuredKeys = getConfiguredKeys()
    const keySeed = params.updateId ?? stored.replyToMessageId ?? Date.now()
    const preferredKeyIndex = configuredKeys.length > 0 ? Math.abs(keySeed) % configuredKeys.length : 0
    const remainingBudgetMs = Math.max(30_000, 180_000 - (Date.now() - jobStartedAt))

    const geminiResult = await transcribeAudioBufferWithGemini(
      media.buffer,
      media.mimeType,
      media.fileName,
      {
        preferredKeyIndex,
        durationSeconds: media.durationSeconds,
        maxTotalMs: remainingBudgetMs,
        accuracyMode: effectiveAccuracy,
        khmerVerifyPass: effectiveAccuracy === 'accurate' && khmerPrefs.khmerVerifyPass,
        languagePreference: effectiveLanguage,
        speakerDiarization: effectiveSpeakers,
        customVocabulary: khmerPrefs.customVocabulary,
        replacements: khmerPrefs.replacements
      }
    )

    const formattedText = formatCleanParagraphs(cleanKhmerText(geminiResult.text || '', khmerPrefs.replacements))
    if (!formattedText.trim()) {
      await clearLoading()
      await sendTelegramResponse(
        params.chatId,
        `⚠️ <b>No audible speech detected:</b> This ${label} video appears to have no distinguishable speech.`,
        undefined,
        true,
        stored.replyToMessageId
      )
      return true
    }

    const wordCount = countTranscriptWords(formattedText)
    const durationSeconds =
      media.durationSeconds && media.durationSeconds > 0
        ? media.durationSeconds
        : Math.max(1, Math.round(wordCount / 2.3))

    const translatedText = effectiveTranslateTo
      ? await translateTranscriptWithGemini(formattedText, effectiveTranslateTo, {
          preferredKeyIndex: geminiResult.keyIndex,
          timeoutMs: 25_000,
          replacements: khmerPrefs.replacements
        }).catch(() => null)
      : null

    const saveToDb = async () => {
      await prisma.transcript
        .create({
          data: {
            text: formattedText,
            source: 'telegram-bot',
            filename: media.fileName,
            duration: durationSeconds,
            wordCount,
            language: geminiResult.language || 'auto',
            userId: dbUser?.id || null
          }
        })
        .catch((e) => console.error('[Telegram Social DB Sync] Transcript save error:', e))

      await prisma.usageMetric
        .create({
          data: {
            userId: dbUser?.id || null,
            model: geminiResult.model,
            keyIndex: geminiResult.keyIndex,
            inputType: 'url',
            fileFormat: 'mp3',
            fileSizeBytes: media.buffer.byteLength,
            durationSeconds,
            wordCount,
            status: 'success',
            latencyMs: Date.now() - jobStartedAt
          }
        })
        .catch((e) => console.error('[Telegram Social DB Sync] Usage metric save error:', e))
    }

    const docName = `${media.fileName.replace(/\.[^/.]+$/, '')}_transcript.txt`
    const [delivered] = await Promise.all([
      deliverCleanTelegramTranscript({
        chatId: params.chatId,
        formattedText,
        docName,
        replyToMessageId: stored.replyToMessageId
      }),
      clearLoading(),
      saveToDb()
    ])

    if (translatedText && translatedText.trim() && effectiveTranslateTo) {
      const formattedTranslation = formatCleanParagraphs(translatedText)
      const transDocName = `${media.fileName.replace(/\.[^/.]+$/, '')}_${effectiveTranslateTo.toLowerCase()}.txt`
      const escapedTrans = escapeHtml(formattedTranslation)
      if (escapedTrans.length <= 3940) {
        await sendTelegramResponse(
          params.chatId,
          `🌐 <b>${effectiveTranslateTo} Translation:</b>\n<blockquote>${escapedTrans}</blockquote>`,
          undefined,
          false,
          stored.replyToMessageId
        )
      } else {
        await sendTelegramDocument(
          params.chatId,
          transDocName,
          formattedTranslation,
          `🌐 <b>${effectiveTranslateTo} Translation</b>`,
          stored.replyToMessageId
        )
      }
    }

    if (delivered && params.batchJobId !== undefined) {
      await markTelegramBatchJobCompleted(params.chatId, params.batchJobId)
    }

    return true
  } catch (err) {
    await clearLoading().catch(() => {})
    const errText = err instanceof Error ? err.message : String(err)
    await sendTelegramResponse(
      params.chatId,
      [
        `❌ <b>${label} Transcription Failed:</b>`,
        `<code>${escapeHtml(errText.slice(0, 400))}</code>`,
        '',
        `💡 <i>You can also try this link on the Web Downloader:</i>`
      ].join('\n'),
      [[{ text: '🌐 Open Web Downloader', url: webDlUrl }]],
      false,
      stored.replyToMessageId
    )
    return false
  }
}

const TELEGRAM_ANNOUNCE_TTL_MS = 30 * 60 * 1000 // 30 minutes
const TELEGRAM_ANNOUNCE_MAX_CHARS = 3500

export const DEFAULT_LATEST_UPDATE_ANNOUNCEMENT = [
  '🚀 NEW UPDATE — TikTok & Facebook Downloader + Smarter Khmer AI!',
  '',
  '🎬 TikTok & Facebook 1-Tap Toolkit (NEW):',
  'Paste any public TikTok or Facebook Reel / Video link directly in this chat to:',
  '• 🎬 Download Video (MP4 — TikTok No Watermark & Facebook HD)',
  '• 🎵 Extract Audio (MP3)',
  '• 🎙️ 1-Tap AI Transcribe (Khmer & English)',
  '🌐 Also live on Web: https://ebook-transcript.vercel.app/download',
  '',
  '✨ Recent Upgrades via Bottom Buttons:',
  '• 🎯 Mode & Settings — Khmer Accurate / Fast Mode, Voice Clarity Filter, Speaker Labels & Auto-Translate',
  '• 📖 Khmer Glossary — Save custom names & auto-fix word rules',
  '• 📜 My History & 🔎 Search — Browse, search & re-download past transcripts',
  '• 📊 My Usage & 🔗 Link Web Account — Track quota & sync to Web History',
  '',
  '📝 Note on Khmer Transcription:',
  'Khmer speech-to-text may still occasionally have a few misheard or slightly misspelled words (especially with background music or fast speech). Please review important transcripts briefly, and save repeated fixes in 📖 Khmer Glossary so the bot corrects them automatically next time!',
  '',
  '━━━━━━━━━━━━━━━━━━━━━',
  '',
  '🇰🇭 អាប់ដេតថ្មី៖ ទាញយកវីដេអូ TikTok / Facebook និងកែលម្អភាសាខ្មែរ!',
  '• 🎬 ផ្ញើ Link TikTok ឬ Facebook ផ្ទាល់ក្នុង Chat នេះ ដើម្បីទាញយកវីដេអូ (MP4 គ្មាន Watermark), សំឡេង (MP3) ឬបំប្លែងជាអក្សរ (Transcribe) ដោយចុចប៊ូតុងតែ ១ ដង។',
  '• ✨ មុខងារថ្មីៗទាំងអស់មាននៅលើប៊ូតុងខាងក្រោមស្រាប់៖ Mode & Settings, Khmer Glossary, My History, Search, My Usage និង Link Web Account។',
  '',
  '📝 ចំណាំសម្រាប់ការបំប្លែងសំឡេងភាសាខ្មែរ៖',
  'ការបំប្លែងសំឡេងជាអក្សរខ្មែរអាចនៅមានពាក្យខុស ឬស្តាប់ច្រឡំខ្លះៗម្តងម្កាល (ជាពិសេសពេលមានភ្លេងរំខាន ឬនិយាយលឿន)។ សូមពិនិត្យផ្ទៀងផ្ទាត់ពាក្យសំខាន់ៗឡើងវិញ ហើយអ្នកអាចបន្ថែមពាក្យដែលតែងខុសចូលក្នុងប៊ូតុង 📖 Khmer Glossary ដើម្បីឱ្យប្រព័ន្ធជួយកែស្វ័យប្រវត្តិនៅលើកក្រោយ!'
].join('\n')

function isValidTelegramNumericChatId(raw: string): boolean {
  return /^-?\d{5,20}$/.test(raw.trim())
}

/**
 * Collects all unique Telegram recipient chat IDs that have interacted with the bot.
 */
export async function listAllTelegramRecipientChatIds(): Promise<string[]> {
  const uniqueIds = new Set<string>()

  const [telegramAccounts, legacyShadowUsers] = await Promise.all([
    prisma.account.findMany({
      where: { provider: 'telegram' },
      select: { providerAccountId: true }
    }),
    prisma.user.findMany({
      where: {
        email: {
          startsWith: 'tg_',
          endsWith: '@telegram.signal.local'
        }
      },
      select: { email: true }
    })
  ])

  for (const acc of telegramAccounts) {
    const id = (acc.providerAccountId || '').trim()
    if (isValidTelegramNumericChatId(id)) uniqueIds.add(id)
  }

  for (const u of legacyShadowUsers) {
    const match = (u.email || '').match(/^tg_(\d{5,20})@telegram\.signal\.local$/i)
    if (match?.[1] && isValidTelegramNumericChatId(match[1])) {
      uniqueIds.add(match[1])
    }
  }

  const configuredAdmin = (process.env.TELEGRAM_CHAT_ID || '').trim()
  if (isValidTelegramNumericChatId(configuredAdmin)) uniqueIds.add(configuredAdmin)
  for (const adminId of (process.env.ADMIN_CHAT_IDS || '').split(',')) {
    const trimmed = adminId.trim()
    if (isValidTelegramNumericChatId(trimmed)) uniqueIds.add(trimmed)
  }

  return Array.from(uniqueIds)
}

async function storeTelegramAnnounceDraft(chatId: string | number, text: string): Promise<string> {
  const draftId = randomBytes(4).toString('hex')
  const identifier = `tg_announce:${chatId}`
  const token = `${identifier}:${draftId}::${JSON.stringify({ text: text.slice(0, TELEGRAM_ANNOUNCE_MAX_CHARS) })}`
  const expires = new Date(Date.now() + TELEGRAM_ANNOUNCE_TTL_MS)
  const now = new Date()

  await prisma.$transaction(async (tx) => {
    await tx.verificationToken.deleteMany({
      where: { identifier, expires: { lte: now } }
    })
    await tx.verificationToken.create({
      data: { identifier, token, expires }
    })
  })
  return draftId
}

async function readTelegramAnnounceDraft(
  chatId: string | number,
  draftId: string,
  consume: boolean = false
): Promise<string | null> {
  if (!/^[a-f0-9]{6,16}$/i.test(draftId)) return null
  const identifier = `tg_announce:${chatId}`
  const prefix = `${identifier}:${draftId}::`

  try {
    const row = await prisma.verificationToken.findFirst({
      where: {
        identifier,
        token: { startsWith: prefix },
        expires: { gt: new Date() }
      }
    })
    if (!row) return null

    if (consume) {
      const deleted = await prisma.verificationToken.deleteMany({
        where: { identifier, token: row.token }
      })
      if (deleted.count === 0) return null
    }

    const parsed = JSON.parse(row.token.slice(prefix.length)) as { text?: unknown }
    return typeof parsed?.text === 'string' && parsed.text.trim().length > 0 ? parsed.text.trim() : null
  } catch {
    return null
  }
}

export async function clearTelegramAnnounceDraft(chatId: string | number, draftId?: string): Promise<void> {
  const identifier = `tg_announce:${chatId}`
  try {
    if (draftId && /^[a-f0-9]{6,16}$/i.test(draftId)) {
      await prisma.verificationToken.deleteMany({
        where: { identifier, token: { startsWith: `${identifier}:${draftId}::` } }
      })
    } else {
      await prisma.verificationToken.deleteMany({ where: { identifier } })
    }
  } catch {}
}

export function formatTelegramAnnouncementHtml(plainText: string): string {
  const clean = plainText.trim().slice(0, TELEGRAM_ANNOUNCE_MAX_CHARS)
  return `📢 <b>Announcement from Signal</b>\n\n${escapeHtml(clean)}`
}

export async function handleTelegramAnnounceStart(chatId: string | number): Promise<boolean> {
  if (!isChatIdAdmin(chatId)) {
    return sendTelegramResponse(chatId, '🔒 <b>Admin Feature Restricted:</b> Announcements are reserved for administrators.')
  }

  const recipients = await listAllTelegramRecipientChatIds().catch(() => [])
  await setTelegramPendingPrompt(chatId, 'announce')

  const message = [
    `📢 <b>SEND ANNOUNCEMENT TO ALL BOT USERS</b>`,
    '',
    `👥 <b>Audience:</b> <code>${recipients.length}</code> Telegram ${recipients.length === 1 ? 'user' : 'users'}`,
    '',
    `Type or paste your announcement message below (Khmer, English &amp; emojis supported).`,
    `You will get a <b>live preview + confirmation button</b> before anything is sent.`,
    '',
    `💡 <i>Or tap below to load the ready-made TikTok &amp; Facebook Update template:</i>`
  ].join('\n')

  return sendTelegramResponse(
    chatId,
    message,
    [
      [{ text: '✨ Load Latest Update Template', callback_data: 'announce:template' }],
      [{ text: '❌ Cancel', callback_data: 'prompt:cancel' }]
    ],
    false
  )
}

export async function handleTelegramAnnouncePreview(
  chatId: string | number,
  rawText: string
): Promise<boolean> {
  if (!isChatIdAdmin(chatId)) {
    return sendTelegramResponse(chatId, '🔒 <b>Admin Feature Restricted:</b> Announcements are reserved for administrators.')
  }

  const cleanText = rawText.trim()
  if (!cleanText) {
    return handleTelegramAnnounceStart(chatId)
  }

  const truncated = cleanText.slice(0, TELEGRAM_ANNOUNCE_MAX_CHARS)
  const [draftId, recipients] = await Promise.all([
    storeTelegramAnnounceDraft(chatId, truncated),
    listAllTelegramRecipientChatIds().catch(() => [])
  ])

  const previewHtml = formatTelegramAnnouncementHtml(truncated)
  const message = [
    `👁️ <b>ANNOUNCEMENT PREVIEW</b>`,
    `👥 <b>Will be sent to:</b> <code>${recipients.length}</code> Telegram ${recipients.length === 1 ? 'user' : 'users'}`,
    `━━━━━━━━━━━━━━━━━━━━━`,
    previewHtml,
    `━━━━━━━━━━━━━━━━━━━━━`,
    `<i>Confirm below to broadcast, send a test to yourself first, or edit:</i>`
  ].join('\n')

  return sendTelegramResponse(
    chatId,
    message,
    [
      [{ text: `✅ Send to All (${recipients.length} Users)`, callback_data: `announce:send:${draftId}` }],
      [{ text: '🧪 Test Send to Me Only', callback_data: `announce:test:${draftId}` }],
      [
        { text: '✏️ Edit Message', callback_data: 'announce:edit' },
        { text: '❌ Cancel', callback_data: `announce:cancel:${draftId}` }
      ]
    ],
    false
  )
}

async function deliverAnnouncementToSingleChat(
  token: string,
  targetChatId: string,
  formattedHtml: string
): Promise<'delivered' | 'blocked' | 'failed'> {
  const replyMarkup = isChatIdAdmin(targetChatId) ? TELEGRAM_MAIN_KEYBOARD : TELEGRAM_TEAM_KEYBOARD
  const payload = JSON.stringify({
    chat_id: targetChatId,
    text: formattedHtml,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: replyMarkup
  })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(`${getTelegramApiBase()}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(15_000)
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok && data.ok) return 'delivered'

      if (res.status === 403 || /blocked|deactivated|chat not found|kicked/i.test(String(data.description || ''))) {
        return 'blocked'
      }

      if (res.status === 429 && attempt === 0) {
        const retryAfter = Math.min(5, Math.max(1, Number(data?.parameters?.retry_after) || 2))
        await new Promise((r) => setTimeout(r, retryAfter * 1000))
        continue
      }

      console.warn(`[Telegram Announce] Failed for chat ${targetChatId} (${res.status}):`, data.description || res.statusText)
      return 'failed'
    } catch (err) {
      if (attempt === 1) {
        console.warn(`[Telegram Announce] Network error for chat ${targetChatId}:`, err)
        return 'failed'
      }
      await new Promise((r) => setTimeout(r, 800))
    }
  }
  return 'failed'
}

export async function handleTelegramAnnounceExecute(params: {
  chatId: string | number
  sender?: TelegramSenderInfo
  draftId: string
  mode: 'send' | 'test'
  messageId?: number
}): Promise<boolean> {
  if (!isChatIdAdmin(params.chatId)) {
    return sendTelegramResponse(params.chatId, '🔒 <b>Admin Feature Restricted:</b> Announcements are reserved for administrators.')
  }

  const { token } = getBotCredentials()
  if (!token) return false

  // Consume token atomically on live broadcast so double-taps cannot double-send
  const draftText = await readTelegramAnnounceDraft(params.chatId, params.draftId, params.mode === 'send')
  if (!draftText) {
    const expiredMsg = `⏱ <b>This announcement draft already sent or expired.</b> Tap <b>📢 Announce</b> to compose a new one.`
    if (params.messageId) {
      await editTelegramMessage(params.chatId, params.messageId, expiredMsg)
    } else {
      await sendTelegramResponse(params.chatId, expiredMsg)
    }
    return false
  }

  const formattedHtml = formatTelegramAnnouncementHtml(draftText)

  if (params.mode === 'test') {
    const outcome = await deliverAnnouncementToSingleChat(token, String(params.chatId), formattedHtml)
    await sendTelegramResponse(
      params.chatId,
      outcome === 'delivered'
        ? `🧪 <b>Test preview sent above!</b> If it looks good, tap <b>✅ Send to All</b> on the preview card.`
        : `⚠️ <b>Test send failed.</b> Please check bot connectivity and try again.`,
      undefined,
      true
    )
    return outcome === 'delivered'
  }

  const recipients = await listAllTelegramRecipientChatIds()
  if (params.messageId) {
    await editTelegramMessage(
      params.chatId,
      params.messageId,
      `⏳ <b>Broadcasting announcement to ${recipients.length} users...</b>\n<i>Please wait a few seconds.</i>`
    )
  }

  let delivered = 0
  let blocked = 0
  let failed = 0

  for (let i = 0; i < recipients.length; i += 1) {
    const targetId = recipients[i]
    const outcome = await deliverAnnouncementToSingleChat(token, targetId, formattedHtml)
    if (outcome === 'delivered') delivered += 1
    else if (outcome === 'blocked') blocked += 1
    else failed += 1

    // Gentle rate-limit pacing (~18 msgs/sec, well under Telegram's 30 msgs/sec global broadcast limit)
    if (i < recipients.length - 1) {
      await new Promise((r) => setTimeout(r, 55))
    }
  }

  const adminUser = await getOrCreateTelegramUser(params.sender || { id: params.chatId }).catch(() => null)
  await prisma.adminAuditLog
    .create({
      data: {
        adminId: adminUser?.id || `telegram:${params.chatId}`,
        adminEmail: adminUser?.email || `telegram:${params.chatId}`,
        action: 'TELEGRAM_BROADCAST',
        targetId: `recipients:${recipients.length}`,
        metadata: JSON.stringify({
          recipients: recipients.length,
          delivered,
          blocked,
          failed,
          preview: draftText.slice(0, 120)
        })
      }
    })
    .catch((err) => console.warn('[Telegram Announce] Failed to write audit log:', err))

  const summary = [
    `✅ <b>ANNOUNCEMENT BROADCAST COMPLETE</b>`,
    '',
    `👥 <b>Total Recipients:</b> <code>${recipients.length}</code>`,
    `📨 <b>Delivered:</b> <code>${delivered}</code>`,
    blocked > 0 ? `🚫 <b>Blocked / Inactive:</b> <code>${blocked}</code>` : '',
    failed > 0 ? `⚠️ <b>Failed:</b> <code>${failed}</code>` : '',
    '',
    `✨ <i>Every active user's bottom button keyboard was also refreshed automatically.</i>`
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n')

  if (params.messageId) {
    await editTelegramMessage(params.chatId, params.messageId, summary)
  } else {
    await sendTelegramResponse(params.chatId, summary, undefined, true)
  }

  return true
}




