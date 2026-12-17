import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { trackError } from '@/lib/telemetry'
import { sendTelegramErrorAlert } from '@/lib/telegram'

import { checkRateLimit, getClientIp } from '@/lib/rateLimit'

const MAX_REPORT_BODY_BYTES = 32 * 1024
const ALLOWED_INPUT_TYPES = new Set(['file', 'batch', 'url', 'voice', 'youtube', 'telegram', 'report'])

function boundedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, maxLen)
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions)
    const userId = (session?.user as { id?: string })?.id
    if (!userId) {
      return NextResponse.json({ error: 'Authentication required to submit error reports.' }, { status: 401 })
    }

    // Rate limit per authenticated user AND per IP to prevent notification/DB flooding
    const clientIp = getClientIp(req)
    const userRate = checkRateLimit(`report_err_user_${userId}`, 10, 15 * 60 * 1000)
    const ipRate = checkRateLimit(`report_err_${clientIp}`, 20, 15 * 60 * 1000)
    if (!userRate.allowed || !ipRate.allowed) {
      return NextResponse.json(
        { error: 'Too many error reports submitted. Please wait a few minutes before reporting again.' },
        { status: 429 }
      )
    }

    const contentLength = Number(req.headers.get('content-length') || '0')
    if (Number.isFinite(contentLength) && contentLength > MAX_REPORT_BODY_BYTES) {
      return NextResponse.json({ error: 'Report payload is too large.' }, { status: 413 })
    }

    const rawBody = await req.text()
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_REPORT_BODY_BYTES) {
      return NextResponse.json({ error: 'Report payload is too large.' }, { status: 413 })
    }

    let body: Record<string, unknown> = {}
    try {
      const parsed = rawBody ? JSON.parse(rawBody) : {}
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>
      }
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload.' }, { status: 400 })
    }

    const errorMessage = boundedString(body.errorMessage, 1000) || 'User reported transcription error'
    const filename = boundedString(body.filename, 255)
    const fileFormat = boundedString(body.fileFormat, 32)
    const rawInputType = boundedString(body.inputType, 32)?.toLowerCase()
    const inputType = rawInputType && ALLOWED_INPUT_TYPES.has(rawInputType) ? rawInputType : 'file'
    const userComment = boundedString(body.userComment, 500)
    const transcriptSnippet = boundedString(body.transcriptSnippet, 500)
    const detectedLanguage = boundedString(body.detectedLanguage, 64)

    const userEmail = session?.user?.email || 'Authenticated User'

    const formattedSize = typeof body.fileSizeBytes === 'number' && Number.isFinite(body.fileSizeBytes) && body.fileSizeBytes >= 0
      ? `${(body.fileSizeBytes / 1024 / 1024).toFixed(2)} MB`
      : boundedString(body.fileSizeBytes, 64)

    // 1. Record error in database (skip automated alert because we send the full custom user report alert below)
    await trackError({
      userId,
      userEmail,
      endpoint: '/api/transcribe',
      errorMessage: `[USER REPORTED] ${filename ? `(${filename}) ` : ''}${errorMessage}${userComment ? ` — Note: "${userComment}"` : ''}`,
      errorType: 'USER_REPORTED_ISSUE',
      fileFormat: fileFormat || filename?.split('.').pop() || 'unknown',
      skipTelegramAlert: true,
      metadata: {
        filename,
        fileSizeBytes: formattedSize,
        inputType,
        userComment,
        userEmail,
        transcriptSnippet,
        detectedLanguage,
        reportedAt: new Date().toISOString()
      }
    })

    // 2. Dispatch real-time Telegram Alert directly to Admin with complete context
    await sendTelegramErrorAlert({
      title: 'Direct User Incident Report',
      endpoint: '/api/transcribe (User Report)',
      errorMessage,
      errorType: 'USER_REPORTED_ISSUE',
      fileFormat: filename || fileFormat || 'media',
      userEmail,
      userId,
      userComment,
      metadata: {
        filename,
        fileSizeBytes: formattedSize,
        inputType,
        userComment,
        transcriptSnippet,
        detectedLanguage,
        reportedAt: new Date().toISOString()
      }
    })

    return NextResponse.json({
      success: true,
      message: 'Incident reported successfully to admin.'
    })
  } catch (error) {
    console.error('Failed to submit error report:', error)
    return NextResponse.json(
      { error: 'Failed to submit report. Please try again later.' },
      { status: 500 }
    )
  }
}
