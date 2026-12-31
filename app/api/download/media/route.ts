import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import {
  buildUtf8ContentDisposition,
  detectSocialPlatform,
  downloadSocialMedia,
  WEB_MAX_AUDIO_BYTES,
  WEB_MAX_VIDEO_BYTES
} from '@/lib/socialDownloader'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 120

const RATE_WINDOW_MS = 10 * 60 * 1000
const RATE_MAX_DOWNLOADS = 15
const userDownloadLog = new Map<string, number[]>()

function checkRateLimit(userId: string): boolean {
  const now = Date.now()
  const recent = (userDownloadLog.get(userId) || []).filter((ts) => now - ts < RATE_WINDOW_MS)
  if (recent.length >= RATE_MAX_DOWNLOADS) {
    userDownloadLog.set(userId, recent)
    return false
  }
  recent.push(now)
  userDownloadLog.set(userId, recent)
  if (userDownloadLog.size > 500) {
    for (const [key, list] of userDownloadLog.entries()) {
      if (list.every((ts) => now - ts >= RATE_WINDOW_MS)) userDownloadLog.delete(key)
    }
  }
  return true
}

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Please sign in to download TikTok or Facebook media.' }, { status: 401 })
  }

  if (!checkRateLimit(session.user.id)) {
    return NextResponse.json(
      { error: 'Download rate limit reached. Please wait a few minutes before downloading more videos.' },
      { status: 429 }
    )
  }

  let body: { url?: unknown; format?: unknown; quality?: unknown }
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

  const format = body?.format === 'mp3' ? 'mp3' : 'mp4'
  const quality = body?.quality === 'sd' ? 'sd' : 'hd'

  try {
    const media = await downloadSocialMedia(rawUrl, {
      format,
      quality,
      maxBytes: format === 'mp3' ? WEB_MAX_AUDIO_BYTES : WEB_MAX_VIDEO_BYTES
    })

    return new Response(new Uint8Array(media.buffer), {
      status: 200,
      headers: {
        'Content-Type': media.mimeType,
        'Content-Length': String(media.buffer.byteLength),
        'Content-Disposition': buildUtf8ContentDisposition(media.fileName),
        'X-Signal-Platform': media.platform,
        'X-Signal-Filename': encodeURIComponent(media.fileName),
        'Cache-Control': 'no-store'
      }
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to download media from this link.'
    return NextResponse.json({ error: message }, { status: 422 })
  }
}
