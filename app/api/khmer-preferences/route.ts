import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions, isUserAdmin } from '@/lib/auth'
import {
  DEFAULT_KHMER_PREFERENCES,
  getKhmerPreferences,
  resolveKhmerPrefsScope,
  saveKhmerPreferences
} from '@/lib/khmerPreferences'

export const dynamic = 'force-dynamic'

export async function GET() {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json(
      { preferences: DEFAULT_KHMER_PREFERENCES, authenticated: false, sharedWithTelegram: false },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  }

  const isAdmin = isUserAdmin(session.user.email, session.user.role)
  const scope = resolveKhmerPrefsScope({ userId: session.user.id, isAdmin })
  const preferences = await getKhmerPreferences(scope)

  return NextResponse.json(
    { preferences, authenticated: true, sharedWithTelegram: isAdmin },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}

export async function PUT(req: Request) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Please sign in to save Khmer preferences and glossary.' }, { status: 401 })
  }

  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid preferences payload.' }, { status: 400 })
  }

  const isAdmin = isUserAdmin(session.user.email, session.user.role)
  const scope = resolveKhmerPrefsScope({ userId: session.user.id, isAdmin })

  try {
    const preferences = await saveKhmerPreferences(scope, {
      accuracyMode: body.accuracyMode === 'fast' || body.accuracyMode === 'accurate' ? body.accuracyMode : undefined,
      khmerVerifyPass: typeof body.khmerVerifyPass === 'boolean' ? body.khmerVerifyPass : undefined,
      audioClarityFilter: typeof body.audioClarityFilter === 'boolean' ? body.audioClarityFilter : undefined,
      customVocabulary: Array.isArray(body.customVocabulary) ? body.customVocabulary : undefined,
      replacements: Array.isArray(body.replacements) ? body.replacements : undefined
    })

    return NextResponse.json(
      { preferences, sharedWithTelegram: isAdmin },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (err) {
    console.error('[API /khmer-preferences] Save failed:', err)
    return NextResponse.json({ error: 'Unable to save Khmer preferences.' }, { status: 500 })
  }
}
