import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { GEMINI_UNAVAILABLE, getConfiguredKeys } from '@/lib/geminiConfig'
import { getOperationsSettings } from '@/lib/operations'
import { checkUserQuota } from '@/lib/quota'
import { getKhmerPreferences, resolveKhmerPrefsScope } from '@/lib/khmerPreferences'
import { transcribeAudioBufferWithGemini } from '@/lib/gemini'
import { cleanKhmerText, countTranscriptWords } from '@/lib/transcript'
import { createTranscriptSlug } from '@/lib/transcriptSlug'
import { trackError, trackUsage } from '@/lib/telemetry'
import {
  detectSocialPlatform,
  downloadSocialMedia,
  WEB_MAX_AUDIO_BYTES
} from '@/lib/socialDownloader'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const RATE_WINDOW_MS = 10 * 60 * 1000
const RATE_MAX_REQUESTS = 12
const userTranscribeLog = new Map<string, number[]>()

function checkRateLimit(userId: string): boolean {
  const now = Date.now()
  const recent = (userTranscribeLog.get(userId) || []).filter((ts) => now - ts < RATE_WINDOW_MS)
  if (recent.length >= RATE_MAX_REQUESTS) {
    userTranscribeLog.set(userId, recent)
    return false
  }
  recent.push(now)
  userTranscribeLog.set(userId, recent)
  if (userTranscribeLog.size > 500) {
    for (const [key, list] of userTranscribeLog.entries()) {
      if (list.every((ts) => now - ts >= RATE_WINDOW_MS)) userTranscribeLog.delete(key)
    }
  }
  return true
}

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Please sign in to transcribe videos.' }, { status: 401 })
  }

  const keys = getConfiguredKeys()
  if (!keys.length) {
    return NextResponse.json({ error: GEMINI_UNAVAILABLE }, { status: 503 })
  }

  const operations = await getOperationsSettings()
  if (operations.safeMode) {
    return NextResponse.json(
      { error: 'Transcription is temporarily paused by the administrator. Please try again later.' },
      { status: 503 }
    )
  }

  const quota = await checkUserQuota(session.user.id, session.user.email, session.user.role)
  if (!quota.allowed) {
    return NextResponse.json({ error: quota.error || 'Daily usage limit reached.' }, { status: 429 })
  }

  if (!checkRateLimit(session.user.id)) {
    return NextResponse.json(
      { error: 'Too many link transcription requests. Please wait a few minutes.' },
      { status: 429 }
    )
  }

  let body: {
    url?: unknown
    languagePreference?: unknown
    accuracyMode?: unknown
    speakerDiarization?: unknown
  }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 })
  }

  const rawUrl = typeof body?.url === 'string' ? body.url.trim() : ''
  const platform = detectSocialPlatform(rawUrl)
  if (!platform) {
    return NextResponse.json(
      { error: 'Please provide a valid TikTok or Facebook video URL.' },
      { status: 400 }
    )
  }

  const startedAt = Date.now()
  try {
    const scope = resolveKhmerPrefsScope({
      userId: session.user.id,
      isAdmin: session.user.role === 'admin'
    })
    const prefs = await getKhmerPreferences(scope)

    const effectiveAccuracy: 'fast' | 'accurate' =
      body.accuracyMode === 'fast' || body.accuracyMode === 'accurate'
        ? body.accuracyMode
        : prefs.accuracyMode

    const effectiveLang: 'auto' | 'khmer' | 'english' | 'bilingual' =
      body.languagePreference === 'auto' ||
      body.languagePreference === 'khmer' ||
      body.languagePreference === 'english' ||
      body.languagePreference === 'bilingual'
        ? body.languagePreference
        : prefs.defaultLanguage

    const effectiveSpeakers =
      typeof body.speakerDiarization === 'boolean'
        ? body.speakerDiarization
        : prefs.defaultSpeakerDiarization

    const media = await downloadSocialMedia(rawUrl, {
      format: 'mp3',
      maxBytes: WEB_MAX_AUDIO_BYTES,
      enhanceSpeechClarity: effectiveAccuracy === 'accurate' && prefs.audioClarityFilter
    })

    const result = await transcribeAudioBufferWithGemini(media.buffer, media.mimeType, media.fileName, {
      durationSeconds: media.durationSeconds,
      maxTotalMs: 180_000,
      accuracyMode: effectiveAccuracy,
      khmerVerifyPass: effectiveAccuracy === 'accurate' && prefs.khmerVerifyPass,
      languagePreference: effectiveLang,
      speakerDiarization: effectiveSpeakers,
      customVocabulary: prefs.customVocabulary,
      replacements: prefs.replacements
    })

    const cleanedText = cleanKhmerText(result.text || '', prefs.replacements).trim()
    if (!cleanedText) {
      return NextResponse.json(
        { error: 'No spoken speech was detected in this video.' },
        { status: 422 }
      )
    }

    const wordCount = countTranscriptWords(cleanedText)
    const duration =
      media.durationSeconds && media.durationSeconds > 0
        ? media.durationSeconds
        : Math.max(1, Math.round(wordCount / 2.3))
    const latencyMs = Date.now() - startedAt

    const saved = await prisma.transcript.create({
      data: {
        userId: session.user.id,
        text: cleanedText,
        source: media.platform,
        filename: media.fileName,
        duration,
        wordCount,
        language: result.language || 'auto'
      }
    })

    await trackUsage({
      userId: session.user.id,
      model: result.model,
      inputType: 'url',
      fileFormat: 'mp3',
      fileSizeBytes: media.buffer.byteLength,
      durationSeconds: duration,
      wordCount,
      status: 'success',
      keyIndex: result.keyIndex,
      latencyMs
    })

    return NextResponse.json(
      {
        id: saved.id,
        slug: createTranscriptSlug(media.fileName, saved.id),
        text: cleanedText,
        language: result.language || 'auto',
        duration,
        wordCount,
        filename: media.fileName,
        title: media.title,
        platform: media.platform,
        model: result.model
      },
      { status: 200 }
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to transcribe this video link.'
    await trackError({
      userId: session.user.id,
      userEmail: session.user.email,
      endpoint: '/api/download/transcribe',
      errorMessage: message,
      errorType: 'SOCIAL_TRANSCRIBE_ERROR',
      skipTelegramAlert: /private|removed|valid TikTok|no longer available|No spoken speech/i.test(message)
    }).catch(() => {})
    return NextResponse.json({ error: message }, { status: 422 })
  }
}
