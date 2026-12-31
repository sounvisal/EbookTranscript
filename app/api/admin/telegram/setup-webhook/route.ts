import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions, isUserAdmin } from '@/lib/auth'
import { getBotCredentials, getTelegramApiBase, handleTelegramWelcome } from '@/lib/telegram'

export const dynamic = 'force-dynamic'

export async function GET() {
  const session = await getServerSession(authOptions)
  if (!isUserAdmin(session?.user?.email, session?.user?.role)) {
    return NextResponse.json({ error: 'Unauthorized. Admin access required.' }, { status: 403 })
  }

  const { token, chatId } = getBotCredentials()
  if (!token) {
    return NextResponse.json({
      configured: false,
      error: 'TELEGRAM_BOT_TOKEN is not configured in environment variables.'
    }, { status: 400 })
  }

  const apiBase = getTelegramApiBase()
  try {
    const res = await fetch(`${apiBase}/bot${token}/getWebhookInfo`)
    const data = await res.json()

    // Also get Bot profile info
    const meRes = await fetch(`${apiBase}/bot${token}/getMe`)
    const meData = await meRes.json().catch(() => ({}))

    return NextResponse.json({
      configured: true,
      bot: meData.ok ? meData.result : null,
      adminChatIdConfigured: Boolean(chatId),
      webhook: data.ok ? data.result : null
    })
  } catch (err) {
    return NextResponse.json({
      configured: false,
      error: err instanceof Error ? err.message : 'Failed to query Telegram API.'
    }, { status: 500 })
  }
}

export async function POST(req: Request) {
  const session = await getServerSession(authOptions)
  if (!isUserAdmin(session?.user?.email, session?.user?.role)) {
    return NextResponse.json({ error: 'Unauthorized. Admin access required.' }, { status: 403 })
  }

  const { token, chatId } = getBotCredentials()
  if (!token) {
    return NextResponse.json({
      error: 'TELEGRAM_BOT_TOKEN is not configured.'
    }, { status: 400 })
  }

  let customUrl: string | undefined
  try {
    const body = await req.json()
    if (typeof body.url === 'string' && body.url.trim()) {
      const parsed = new URL(body.url.trim())
      if (
        parsed.protocol === 'https:' &&
        parsed.hostname !== 'localhost' &&
        parsed.hostname !== '127.0.0.1' &&
        !parsed.hostname.endsWith('.internal')
      ) {
        customUrl = parsed.toString()
      }
    }
  } catch {
    // Body optional or invalid URL
  }

  // Always target the public production URL to avoid Vercel preview branch 401 authentication gates
  const prodOrigin = 'https://ebook-transcript.vercel.app'
  const webhookUrl = customUrl && !customUrl.includes('-projects.vercel.app')
    ? customUrl
    : `${prodOrigin}/api/telegram/webhook`


  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim().replace(/^["']|["']$/g, '')
  if (process.env.NODE_ENV === 'production' && !webhookSecret) {
    return NextResponse.json(
      { error: 'TELEGRAM_WEBHOOK_SECRET must be configured before registering a production webhook.' },
      { status: 503 }
    )
  }

  const apiBase = getTelegramApiBase()
  try {
    const res = await fetch(`${apiBase}/bot${token}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: webhookUrl,
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: false,
        ...(webhookSecret ? { secret_token: webhookSecret } : {})
      })
    })

    const data = await res.json()
    if (!res.ok || !data.ok) {
      return NextResponse.json({
        success: false,
        error: data.description || 'Failed to register webhook with Telegram API.'
      }, { status: 400 })
    }

    // Ensure Telegram Menu button is set to native commands list (NOT a mini app)
    fetch(`${apiBase}/bot${token}/setChatMenuButton`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ menu_button: { type: 'commands' } })
    }).catch(() => {})

    // Sync role-scoped bot commands: clean user menu for everyone, full admin ops menu for admin chat
    const userCommands = [
      { command: 'start', description: '🚀 Open bot menu & quick buttons' },
      { command: 'transcribe', description: '🎙️ Audio, Voice & Caption Commands guide' },
      { command: 'history', description: '📜 View your last 5 transcripts' },
      { command: 'search', description: '🔎 Search your transcripts by keyword' },
      { command: 'myusage', description: '📊 Check daily quota & account status' },
      { command: 'link', description: '🔗 Sync Telegram with your Web Account' },
      { command: 'mode', description: '🎯 Switch Khmer Accurate vs Fast Mode' },
      { command: 'glossary', description: '📖 Manage saved Khmer words & auto-fixes' },
      { command: 'unlink', description: '🔓 Disconnect linked Web Account' },
      { command: 'help', description: 'ℹ️ Help & Instructions' }
    ]

    const adminCommands = [
      ...userCommands,
      { command: 'announce', description: '📢 Broadcast announcement to all bot users' },
      { command: 'ops', description: '🎛️ Admin operations & interactive controls' },
      { command: 'model', description: '🤖 Switch AI model: 2.5-flash, lite, auto' },
      { command: 'safe_mode', description: '🛡️ Pause or resume new starts: on/off' },
      { command: 'reset_quota', description: '🔄 Reset user daily quota: email' },
      { command: 'queue', description: '📦 View background processing queue' },
      { command: 'stats', description: '📈 Today Platform Live Stats' },
      { command: 'health', description: '🩺 System Health Check' },
      { command: 'keys', description: '🔑 Gemini Key Fleet Latency' },
      { command: 'users', description: '👥 Active Users & Signups' },
      { command: 'report', description: '🗓️ Run Daily Digest Report' },
      { command: 'web', description: '🌐 Open Admin Web Portal' }
    ]

    fetch(`${apiBase}/bot${token}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: { type: 'default' },
        commands: userCommands
      })
    }).catch(() => {})

    if (chatId && /^\d+$/.test(chatId)) {
      fetch(`${apiBase}/bot${token}/setMyCommands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: { type: 'chat', chat_id: Number(chatId) },
          commands: adminCommands
        })
      }).catch(() => {})
    }

    // Proactively send welcome keyboard to admin so buttons appear immediately on their device
    if (chatId) {
      handleTelegramWelcome(chatId).catch((err) =>
        console.error('[Telegram Setup] Initial welcome push failed:', err)
      )
    }

    return NextResponse.json({
      success: true,
      webhookUrl,
      result: data.result,
      message: `Webhook successfully configured to ${webhookUrl}! Interactive buttons delivered to admin chat.`
    })
  } catch (err) {
    return NextResponse.json({
      success: false,
      error: err instanceof Error ? err.message : 'Network error configuring Telegram webhook.'
    }, { status: 500 })
  }
}

export async function DELETE() {
  const session = await getServerSession(authOptions)
  if (!isUserAdmin(session?.user?.email, session?.user?.role)) {
    return NextResponse.json({ error: 'Unauthorized. Admin access required.' }, { status: 403 })
  }

  const { token } = getBotCredentials()
  if (!token) {
    return NextResponse.json({ error: 'TELEGRAM_BOT_TOKEN is not configured.' }, { status: 400 })
  }

  try {
    const res = await fetch(`${getTelegramApiBase()}/bot${token}/deleteWebhook`)
    const data = await res.json()
    return NextResponse.json({
      success: data.ok,
      result: data.result,
      description: data.description
    })
  } catch (err) {
    return NextResponse.json({
      success: false,
      error: err instanceof Error ? err.message : 'Failed to delete webhook.'
    }, { status: 500 })
  }
}
