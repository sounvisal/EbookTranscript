import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { detectSocialPlatform, inspectSocialVideo } from '@/lib/socialDownloader'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const RATE_WINDOW_MS = 10 * 60 * 1000
const RATE_MAX_REQUESTS = 25
const userRateLog = new Map<string, number[]>()

function checkRateLimit(userId: string): boolean {
  const now = Date.now()
  const recent = (userRateLog.get(userId) || []).filter((ts) => now - ts < RATE_WINDOW_MS)
  if (recent.length >= RATE_MAX_REQUESTS) {
    userRateLog.set(userId, recent)
    return false
  }
  recent.push(now)
  userRateLog.set(userId, recent)
  if (userRateLog.size > 500) {
    for (const [key, list] of userRateLog.entries()) {
      if (list.every((ts) => now - ts >= RATE_WINDOW_MS)) userRateLog.delete(key)
    }
  }
  return true
}

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Please sign in to fetch TikTok or Facebook videos.' }, { status: 401 })
  }

  if (!checkRateLimit(session.user.id)) {
    return NextResponse.json({ error: 'Too many video lookups. Please wait a few minutes and try again.' }, { status: 429 })
  }

  let body: { url?: unknown }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 })
  }

  const rawUrl = typeof body?.url === 'string' ? body.url.trim() : ''
  const platform = detectSocialPlatform(rawUrl)
  if (!platform) {
    return NextResponse.json(
      { error: 'Please paste a valid TikTok or Facebook video link (e.g. tiktok.com, vt.tiktok.com, facebook.com, fb.watch).' },
      { status: 400 }
    )
  }

  try {
    const info = await inspectSocialVideo(rawUrl)
    return NextResponse.json({ info }, { status: 200 })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to fetch video metadata.'
    return NextResponse.json({ error: message }, { status: 422 })
  }
}
