import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions, isUserAdmin } from '@/lib/auth'
import {
  consumeTelegramLinkChallenge,
  getLinkedTelegramForWebUser,
  inspectTelegramLinkChallenge,
  unlinkTelegramFromWebUser
} from '@/lib/telegramLink'
import { sendTelegramResponse } from '@/lib/telegram'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  const session = await getServerSession(authOptions)
  const { searchParams } = new URL(req.url)
  const token = searchParams.get('token')?.trim() || undefined

  const preview = token ? await inspectTelegramLinkChallenge({ token }) : null

  if (!session?.user?.id) {
    return NextResponse.json(
      { authenticated: false, linked: null, preview },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  }

  const linked = await getLinkedTelegramForWebUser(session.user.id)
  return NextResponse.json(
    {
      authenticated: true,
      email: session.user.email || null,
      linked,
      preview
    },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Please sign in to connect your Telegram account.' }, { status: 401 })
  }

  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 })
  }

  const token = typeof body.token === 'string' ? body.token.trim() : undefined
  const code = typeof body.code === 'string' ? body.code.trim() : undefined
  if (!token && !code) {
    return NextResponse.json({ error: 'Provide a connect link token or 6-digit code from /link in Telegram.' }, { status: 400 })
  }

  try {
    const isAdmin = isUserAdmin(session.user.email, session.user.role)
    const result = await consumeTelegramLinkChallenge({
      webUserId: session.user.id,
      isAdmin,
      token,
      code
    })

    // Confirm directly in the user's Telegram chat
    const webEmail = session.user.email || 'your Web account'
    const syncedNote = result.migratedTranscriptsCount > 0
      ? `\n📦 <b>Synced Past Transcripts:</b> <code>${result.migratedTranscriptsCount}</code> moved into your Web History.`
      : ''

    await sendTelegramResponse(
      result.chatId,
      [
        `✅ <b>TELEGRAM LINKED TO WEB ACCOUNT</b>`,
        '',
        `👤 <b>Web Account:</b> <code>${webEmail.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code>${syncedNote}`,
        '',
        `Every voice note, audio, or video you send here now saves directly into your Web Dashboard &amp; History, and <code>/history</code> / <code>/search</code> now show all your Web &amp; Telegram transcripts together.`
      ].join('\n'),
      [[{ text: '🌐 Open Web History', url: 'https://ebook-transcript.vercel.app/history' }]],
      false
    ).catch(() => {})

    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to link Telegram account.'
    return NextResponse.json({ error: message }, { status: 400 })
  }
}

export async function DELETE() {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const unlinked = await unlinkTelegramFromWebUser(session.user.id)
  return NextResponse.json({ ok: true, unlinked })
}
