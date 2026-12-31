import { timingSafeEqual } from 'node:crypto'
import { NextResponse, after } from 'next/server'
import { handleTelegramOperations, isTelegramOperator } from '@/lib/telegramOperations'
import { extractSocialVideoUrl } from '@/lib/socialUrl'
import {
  getBotCredentials,
  answerTelegramCallback,
  handleTelegramWelcome,
  handleTelegramTranscribeHelp,
  handleTelegramModeCommand,
  handleTelegramGlossaryCommand,
  handleTelegramGlossaryRemoveMenu,
  handleTelegramGlossaryRemoveByIndex,
  handleTelegramPromptStart,
  clearTelegramPendingPrompt,
  consumeTelegramPendingPrompt,
  handleTelegramLinkCommand,
  handleTelegramUnlinkCommand,
  handleTelegramHistoryCommand,
  handleTelegramHistoryItemAction,
  handleTelegramSearchCommand,
  handleTelegramMyUsageCommand,
  handleTelegramStatsCommand,
  handleTelegramHealthCommand,
  handleTelegramKeysCommand,
  handleTelegramUsersCommand,
  handleTelegramWebCommand,
  handleTelegramAudioUpload,
  handleTelegramYouTubeLink,
  handleTelegramSocialLinkDetected,
  handleTelegramSocialLinkAction,
  handleTelegramAnnounceStart,
  handleTelegramAnnouncePreview,
  handleTelegramAnnounceExecute,
  clearTelegramAnnounceDraft,
  DEFAULT_LATEST_UPDATE_ANNOUNCEMENT,
  registerTelegramBatchJob,
  finalizeTelegramBatchJob,
  sendTelegramDailyReport,
  sendTelegramResponse,
  sendTelegramMessage,
  deleteTelegramMessage,
  TelegramSenderInfo,
  getOrCreateTelegramUser
} from '@/lib/telegram'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

// In-memory deduplication and concurrency control to prevent Telegram webhook timeout retries
const recentUpdateIds = new Map<number, number>()
const inFlightMediaMessages = new Set<string>()

function isDuplicateTelegramUpdate(updateId: number): boolean {
  const now = Date.now()
  const seenAt = recentUpdateIds.get(updateId)
  if (seenAt && now - seenAt < 15 * 60 * 1000) {
    return true
  }
  recentUpdateIds.set(updateId, now)
  if (recentUpdateIds.size > 2000) {
    for (const [id, time] of recentUpdateIds) {
      if (now - time > 15 * 60 * 1000) recentUpdateIds.delete(id)
    }
  }
  return false
}

function claimInFlightMessage(chatId: string | number, messageId: number | string): boolean {
  const key = `${chatId}:${messageId}`
  if (inFlightMediaMessages.has(key)) return false
  inFlightMediaMessages.add(key)
  return true
}

function releaseInFlightMessage(chatId: string | number, messageId: number | string) {
  const key = `${chatId}:${messageId}`
  inFlightMediaMessages.delete(key)
}

interface TelegramWebhookUpdate {
  update_id: number
  message?: {
    message_id: number
    from?: {
      id: number
      is_bot: boolean
      first_name?: string
      last_name?: string
      username?: string
      language_code?: string
    }
    chat?: {
      id: number
      type: string
    }
    date: number
    text?: string
    caption?: string
    voice?: {
      file_id: string
      duration: number
      mime_type?: string
      file_size?: number
    }
    audio?: {
      file_id: string
      duration: number
      file_name?: string
      mime_type?: string
      title?: string
      file_size?: number
    }
    video?: {
      file_id: string
      duration: number
      file_name?: string
      mime_type?: string
      file_size?: number
    }
    video_note?: {
      file_id: string
      duration: number
      length?: number
      file_size?: number
    }
    document?: {
      file_id: string
      file_name?: string
      mime_type?: string
      file_size?: number
    }
  }
  callback_query?: {
    id: string
    from: {
      id: number
      first_name?: string
      last_name?: string
      username?: string
    }
    message?: {
      message_id: number
      chat?: {
        id: number
      }
    }
    data?: string
  }
}

export async function GET() {
  const { token, chatId } = getBotCredentials()
  return NextResponse.json({
    status: 'online',
    service: 'Signal Telegram Command Center Webhook',
    configured: Boolean(token && chatId),
    timestamp: new Date().toISOString()
  })
}

function secretsMatch(expected: string, received: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8')
  const receivedBuf = Buffer.from(received, 'utf8')
  return expectedBuf.length === receivedBuf.length && timingSafeEqual(expectedBuf, receivedBuf)
}

export async function POST(req: Request) {
  // Security verification: enforce x-telegram-bot-api-secret-token using constant-time comparison.
  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim().replace(/^["']|["']$/g, '')
  const receivedSecret = req.headers.get('x-telegram-bot-api-secret-token')?.trim()

  if (!webhookSecret) {
    if (process.env.NODE_ENV === 'production') {
      console.error('[Telegram Webhook] TELEGRAM_WEBHOOK_SECRET is not configured.')
      return NextResponse.json({ ok: false, error: 'Webhook authentication is not configured.' }, { status: 503 })
    }
  } else if (!receivedSecret || !secretsMatch(webhookSecret, receivedSecret)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized webhook request' }, { status: 401 })
  }

  let update: TelegramWebhookUpdate
  try {
    update = await req.json()
  } catch (err) {
    return NextResponse.json({ ok: false, error: 'Invalid JSON payload' }, { status: 400 })
  }

  // Deduplication guard: ignore already-processed or in-flight update IDs from Telegram retries
  if (Number.isSafeInteger(update.update_id) && isDuplicateTelegramUpdate(update.update_id)) {
    return NextResponse.json({ ok: true, duplicate: true })
  }

  // Extract Chat ID & sender
  const isCallback = Boolean(update.callback_query)
  const incomingChatId = isCallback
    ? update.callback_query?.message?.chat?.id || update.callback_query?.from?.id
    : update.message?.chat?.id

  if (!incomingChatId) {
    // Unhandled update type (e.g. channel_post, my_chat_member)
    return NextResponse.json({ ok: true, ignored: true })
  }

  const sender: TelegramSenderInfo = {
    id: update.callback_query?.from?.id || update.message?.from?.id || incomingChatId,
    first_name: update.callback_query?.from?.first_name || update.message?.from?.first_name,
    last_name: update.message?.from?.last_name,
    username: update.callback_query?.from?.username || update.message?.from?.username,
    language_code: update.message?.from?.language_code
  }

  const operationSenderId = update.callback_query?.from?.id || update.message?.from?.id
  if (operationSenderId && Number.isSafeInteger(update.update_id) && await handleTelegramOperations({
    chatId: incomingChatId, senderId: operationSenderId, updateId: update.update_id,
    text: update.message?.text, callback: update.callback_query
  })) return NextResponse.json({ ok: true, action: 'operations' })

  // Background registration: ensure sender is registered in Database
  getOrCreateTelegramUser(sender).catch((e) => console.error('[Webhook User Sync]', e))

  const isAdmin = Boolean(operationSenderId && isTelegramOperator(incomingChatId, operationSenderId))

  // Handle Callback Query (Inline Button Click)
  if (isCallback && update.callback_query) {
    const callback = update.callback_query
    const rawData = (callback.data || '').trim()
    const rawAction = rawData.toLowerCase()

    // Immediately answer callback query to clear loading spinner on user device
    await answerTelegramCallback(callback.id)

    if (rawAction === 'prompt:cancel') {
      await clearTelegramPendingPrompt(incomingChatId)
      await sendTelegramResponse(incomingChatId, '✅ Cancelled. Tap any button below anytime.', undefined, true)
      return NextResponse.json({ ok: true, action: rawAction })
    }

    if (rawAction.startsWith('khmer:')) {
      const cbMsgId = callback.message?.message_id
      if (rawAction === 'khmer:mode') {
        await handleTelegramModeCommand(incomingChatId, '', cbMsgId, sender)
      } else if (rawAction === 'khmer:mode:accurate') {
        await handleTelegramModeCommand(incomingChatId, 'accurate', cbMsgId, sender)
      } else if (rawAction === 'khmer:mode:fast') {
        await handleTelegramModeCommand(incomingChatId, 'fast', cbMsgId, sender)
      } else if (rawAction === 'khmer:verify:toggle') {
        await handleTelegramModeCommand(incomingChatId, 'verify', cbMsgId, sender)
      } else if (rawAction === 'khmer:clarity:toggle') {
        await handleTelegramModeCommand(incomingChatId, 'clarity', cbMsgId, sender)
      } else if (rawAction === 'khmer:lang:cycle') {
        await handleTelegramModeCommand(incomingChatId, 'lang', cbMsgId, sender)
      } else if (rawAction === 'khmer:speakers:toggle') {
        await handleTelegramModeCommand(incomingChatId, 'speakers', cbMsgId, sender)
      } else if (rawAction === 'khmer:translate:cycle') {
        await handleTelegramModeCommand(incomingChatId, 'translate', cbMsgId, sender)
      } else if (rawAction === 'khmer:glossary') {
        await handleTelegramGlossaryCommand(incomingChatId, '', sender, cbMsgId)
      } else if (rawAction === 'khmer:glossary:add') {
        await handleTelegramPromptStart(incomingChatId, 'glossary_add')
      } else if (rawAction === 'khmer:glossary:fix') {
        await handleTelegramPromptStart(incomingChatId, 'glossary_fix')
      } else if (rawAction === 'khmer:glossary:rm_menu') {
        await handleTelegramGlossaryRemoveMenu(incomingChatId, sender, cbMsgId)
      } else if (rawAction.startsWith('khmer:glossary:rm_v:')) {
        const idx = Number.parseInt(rawData.slice('khmer:glossary:rm_v:'.length), 10)
        if (Number.isFinite(idx)) await handleTelegramGlossaryRemoveByIndex(incomingChatId, 'v', idx, sender, cbMsgId)
      } else if (rawAction.startsWith('khmer:glossary:rm_r:')) {
        const idx = Number.parseInt(rawData.slice('khmer:glossary:rm_r:'.length), 10)
        if (Number.isFinite(idx)) await handleTelegramGlossaryRemoveByIndex(incomingChatId, 'r', idx, sender, cbMsgId)
      } else if (rawAction === 'khmer:glossary:clear') {
        await handleTelegramGlossaryCommand(incomingChatId, 'clear', sender, cbMsgId)
      }
      return NextResponse.json({ ok: true, action: rawAction })
    }

    if (rawAction.startsWith('hist:')) {
      const cbMsgId = callback.message?.message_id
      if (rawAction.startsWith('hist:page:')) {
        const page = Number.parseInt(rawData.slice('hist:page:'.length), 10) || 0
        await handleTelegramHistoryCommand(incomingChatId, sender, page, cbMsgId)
      } else if (rawAction.startsWith('hist:view:')) {
        const id = rawData.slice('hist:view:'.length).trim()
        if (id) await handleTelegramHistoryItemAction(incomingChatId, sender, id, 'view')
      } else if (rawAction.startsWith('hist:doc:')) {
        const id = rawData.slice('hist:doc:'.length).trim()
        if (id) await handleTelegramHistoryItemAction(incomingChatId, sender, id, 'doc')
      }
      return NextResponse.json({ ok: true, action: rawAction })
    }

    if (rawAction.startsWith('announce:')) {
      if (!isAdmin) {
        await sendTelegramResponse(incomingChatId, '🔒 <b>Admin Feature Restricted:</b> Broadcast announcements are reserved for administrators.')
        return NextResponse.json({ ok: true, action: 'announce_denied' })
      }
      const cbMsgId = callback.message?.message_id
      if (rawAction === 'announce:start') {
        await clearTelegramPendingPrompt(incomingChatId)
        await handleTelegramAnnounceStart(incomingChatId)
      } else if (rawAction === 'announce:template') {
        await clearTelegramPendingPrompt(incomingChatId)
        await handleTelegramAnnouncePreview(incomingChatId, DEFAULT_LATEST_UPDATE_ANNOUNCEMENT)
      } else if (rawAction === 'announce:edit') {
        await handleTelegramAnnounceStart(incomingChatId)
      } else if (rawAction.startsWith('announce:cancel:')) {
        const draftId = rawData.slice('announce:cancel:'.length).trim()
        await clearTelegramPendingPrompt(incomingChatId)
        await clearTelegramAnnounceDraft(incomingChatId, draftId)
        if (cbMsgId) {
          await deleteTelegramMessage(incomingChatId, cbMsgId)
        }
        await sendTelegramResponse(incomingChatId, '✅ Announcement cancelled. Tap any button below anytime.', undefined, true)
      } else if (rawAction.startsWith('announce:test:')) {
        const draftId = rawData.slice('announce:test:'.length).trim()
        await handleTelegramAnnounceExecute({
          chatId: incomingChatId,
          sender,
          draftId,
          mode: 'test'
        })
      } else if (rawAction.startsWith('announce:send:')) {
        const draftId = rawData.slice('announce:send:'.length).trim()
        const dedupKey = `announce:send:${draftId}`
        if (!claimInFlightMessage(incomingChatId, dedupKey)) {
          return NextResponse.json({ ok: true, already_processing: true })
        }
        after(async () => {
          try {
            await handleTelegramAnnounceExecute({
              chatId: incomingChatId,
              sender,
              draftId,
              mode: 'send',
              messageId: cbMsgId
            })
          } catch (err) {
            console.error('[Telegram Announce Broadcast Background Error]', err)
          } finally {
            releaseInFlightMessage(incomingChatId, dedupKey)
          }
        })
      }
      return NextResponse.json({ ok: true, action: rawAction })
    }

    if (rawAction.startsWith('dl:')) {
      const parts = rawData.split(':')
      const dlKind = parts[1]?.toLowerCase()
      const shortId = parts[2]?.trim()
      if ((dlKind === 'mp4' || dlKind === 'mp3' || dlKind === 'tr') && shortId) {
        const dedupKey = `dl:${dlKind}:${shortId}`
        if (!claimInFlightMessage(incomingChatId, dedupKey)) {
          return NextResponse.json({ ok: true, already_processing: true })
        }
        const batchJobId = dlKind === 'tr' ? `dl_${shortId}_${update.update_id}` : undefined
        if (batchJobId) await registerTelegramBatchJob(incomingChatId, batchJobId)
        after(async () => {
          try {
            await handleTelegramSocialLinkAction({
              chatId: incomingChatId,
              sender,
              shortId,
              action: dlKind,
              updateId: update.update_id,
              batchJobId
            })
          } catch (err) {
            console.error('[Telegram Social Link Action Background Error]', err)
          } finally {
            releaseInFlightMessage(incomingChatId, dedupKey)
            if (batchJobId) await finalizeTelegramBatchJob(incomingChatId, batchJobId)
          }
        })
        return NextResponse.json({ ok: true, action: rawAction })
      }
      return NextResponse.json({ ok: true, action: rawAction })
    }

    if (rawAction.startsWith('user:')) {
      if (rawAction === 'user:link') {
        await handleTelegramLinkCommand(incomingChatId, sender, false)
      } else if (rawAction === 'user:link:relink') {
        await handleTelegramLinkCommand(incomingChatId, sender, true)
      } else if (rawAction === 'user:unlink') {
        await handleTelegramUnlinkCommand(incomingChatId, sender)
      } else if (rawAction === 'user:history') {
        await handleTelegramHistoryCommand(incomingChatId, sender, 0)
      } else if (rawAction === 'user:usage') {
        await handleTelegramMyUsageCommand(incomingChatId, sender)
      }
      return NextResponse.json({ ok: true, action: rawAction })
    }

    switch (rawAction) {
      case 'transcribe':
        await handleTelegramTranscribeHelp(incomingChatId)
        break
      case 'stats':
        if (isAdmin) {
          await handleTelegramStatsCommand(incomingChatId)
        } else {
          await answerTelegramCallback(callback.id, '🔒 Admin Access Required for platform metrics.', true)
        }
        break
      case 'health':
        if (isAdmin) {
          await handleTelegramHealthCommand(incomingChatId)
        } else {
          await answerTelegramCallback(callback.id, '🔒 Admin Access Required for system health probes.', true)
        }
        break
      case 'keys':
        if (isAdmin) {
          await handleTelegramKeysCommand(incomingChatId)
        } else {
          await answerTelegramCallback(callback.id, '🔒 Admin Access Required for Key Fleet.', true)
        }
        break
      case 'users':
        if (isAdmin) {
          await handleTelegramUsersCommand(incomingChatId)
        } else {
          await answerTelegramCallback(callback.id, '🔒 Admin Access Required for user management.', true)
        }
        break
      case 'report':
        if (isAdmin) {
          await sendTelegramDailyReport(undefined, true)
        } else {
          await answerTelegramCallback(callback.id, '🔒 Admin Access Required for report trigger.', true)
        }
        break
      default:
        await handleTelegramWelcome(incomingChatId)
        break
    }

    return NextResponse.json({ ok: true, action: rawAction })
  }

  const msg = update.message

  // 1. Direct Voice Note Dictation (e.g. user holds mic button in Telegram)
  if (msg?.voice) {
    if (!claimInFlightMessage(incomingChatId, msg.message_id)) {
      return NextResponse.json({ ok: true, already_processing: true })
    }
    const batchJobId = msg.message_id
    await registerTelegramBatchJob(incomingChatId, batchJobId)
    after(async () => {
      try {
        await handleTelegramAudioUpload({
          chatId: incomingChatId,
          fileId: msg.voice!.file_id,
          fileName: `voice-note-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.ogg`,
          mimeType: msg.voice!.mime_type || 'audio/ogg',
          fileSize: msg.voice!.file_size,
          durationSeconds: msg.voice!.duration,
          caption: msg.caption,
          sender,
          replyToMessageId: msg.message_id,
          updateId: update.update_id,
          batchJobId
        })
      } catch (err) {
        console.error('[Telegram Voice Handler Background Error]', err)
      } finally {
        releaseInFlightMessage(incomingChatId, msg.message_id)
        await finalizeTelegramBatchJob(incomingChatId, batchJobId)
      }
    })
    return NextResponse.json({ ok: true, type: 'voice' })
  }

  // 2. Direct Audio File Upload (.mp3, .m4a, .wav, .aac, etc.)
  if (msg?.audio) {
    if (!claimInFlightMessage(incomingChatId, msg.message_id)) {
      return NextResponse.json({ ok: true, already_processing: true })
    }
    const batchJobId = msg.message_id
    await registerTelegramBatchJob(incomingChatId, batchJobId)
    after(async () => {
      try {
        await handleTelegramAudioUpload({
          chatId: incomingChatId,
          fileId: msg.audio!.file_id,
          fileName: msg.audio!.file_name || `audio-${Date.now()}.mp3`,
          mimeType: msg.audio!.mime_type || 'audio/mpeg',
          fileSize: msg.audio!.file_size,
          durationSeconds: msg.audio!.duration,
          caption: msg.caption,
          sender,
          replyToMessageId: msg.message_id,
          updateId: update.update_id,
          batchJobId
        })
      } catch (err) {
        console.error('[Telegram Audio Handler Background Error]', err)
      } finally {
        releaseInFlightMessage(incomingChatId, msg.message_id)
        await finalizeTelegramBatchJob(incomingChatId, batchJobId)
      }
    })
    return NextResponse.json({ ok: true, type: 'audio' })
  }

  // 3. Direct Video File Upload (.mp4, .mov, etc.)
  if (msg?.video) {
    if (!claimInFlightMessage(incomingChatId, msg.message_id)) {
      return NextResponse.json({ ok: true, already_processing: true })
    }
    const batchJobId = msg.message_id
    await registerTelegramBatchJob(incomingChatId, batchJobId)
    after(async () => {
      try {
        await handleTelegramAudioUpload({
          chatId: incomingChatId,
          fileId: msg.video!.file_id,
          fileName: msg.video!.file_name || `video-${Date.now()}.mp4`,
          mimeType: msg.video!.mime_type || 'video/mp4',
          fileSize: msg.video!.file_size,
          durationSeconds: msg.video!.duration,
          caption: msg.caption,
          sender,
          replyToMessageId: msg.message_id,
          updateId: update.update_id,
          batchJobId
        })
      } catch (err) {
        console.error('[Telegram Video Handler Background Error]', err)
      } finally {
        releaseInFlightMessage(incomingChatId, msg.message_id)
        await finalizeTelegramBatchJob(incomingChatId, batchJobId)
      }
    })
    return NextResponse.json({ ok: true, type: 'video' })
  }

  // 3b. Video Note (Round camera bubble)
  if (msg?.video_note) {
    if (!claimInFlightMessage(incomingChatId, msg.message_id)) {
      return NextResponse.json({ ok: true, already_processing: true })
    }
    const batchJobId = msg.message_id
    await registerTelegramBatchJob(incomingChatId, batchJobId)
    after(async () => {
      try {
        await handleTelegramAudioUpload({
          chatId: incomingChatId,
          fileId: msg.video_note!.file_id,
          fileName: `video-note-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.mp4`,
          mimeType: 'video/mp4',
          fileSize: msg.video_note!.file_size,
          durationSeconds: msg.video_note!.duration,
          caption: msg.caption,
          sender,
          replyToMessageId: msg.message_id,
          updateId: update.update_id,
          batchJobId
        })
      } catch (err) {
        console.error('[Telegram VideoNote Handler Background Error]', err)
      } finally {
        releaseInFlightMessage(incomingChatId, msg.message_id)
        await finalizeTelegramBatchJob(incomingChatId, batchJobId)
      }
    })
    return NextResponse.json({ ok: true, type: 'video_note' })
  }

  // 4. File Uploaded as Document Attachment
  if (msg?.document) {
    const doc = msg.document
    const docName = (doc.file_name || '').toLowerCase()
    const isMedia =
      doc.mime_type?.startsWith('audio/') ||
      doc.mime_type?.startsWith('video/') ||
      /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|mp4|mov|webm|mkv)$/i.test(docName)

    if (isMedia) {
      if (!claimInFlightMessage(incomingChatId, msg.message_id)) {
        return NextResponse.json({ ok: true, already_processing: true })
      }
      const batchJobId = msg.message_id
      await registerTelegramBatchJob(incomingChatId, batchJobId)
      after(async () => {
        try {
          await handleTelegramAudioUpload({
            chatId: incomingChatId,
            fileId: doc.file_id,
            fileName: doc.file_name || `media-${Date.now()}.mp3`,
            mimeType: doc.mime_type || 'audio/mpeg',
            fileSize: doc.file_size,
            caption: msg.caption,
            sender,
            replyToMessageId: msg.message_id,
            updateId: update.update_id,
            batchJobId
          })
        } catch (err) {
          console.error('[Telegram Document Handler Background Error]', err)
        } finally {
          releaseInFlightMessage(incomingChatId, msg.message_id)
          await finalizeTelegramBatchJob(incomingChatId, batchJobId)
        }
      })
      return NextResponse.json({ ok: true, type: 'document_media' })
    } else {
      await sendTelegramResponse(
        incomingChatId,
        [
          `⚠️ <b>Unsupported file format:</b>`,
          `Please send an audio or video file (e.g. <code>.mp3, .m4a, .wav, .aac, .ogg, .mp4</code>) or a voice note.`,
          '',
          `💡 <i>Voice notes can be recorded by holding the mic button in Telegram.</i>`
        ].join('\n'),
        undefined,
        true,
        msg.message_id
      )
      return NextResponse.json({ ok: true, type: 'document_unsupported' })
    }
  }

  // Handle Standard Message (Text, Caption, or Persistent Bottom Reply Keyboard Button)
  const text = (msg?.text || msg?.caption || '').trim()

  const exactKeyboardButtons = new Set([
    '🎙️ Audio Transcribe',
    '🎯 Mode & Settings',
    '📜 My History',
    '🔎 Search',
    '📖 Khmer Glossary',
    '📊 My Usage',
    '🔗 Link Web Account',
    '🌐 Open Web App',
    '🌐 Open Admin Web',
    '📊 Live Stats',
    '⚙️ Operations',
    '🩺 Health',
    '🩺 System Health',
    '🔑 Keys',
    '🔑 Key Fleet',
    '👥 Users',
    '👥 Active Users',
    '📢 Announce',
    '🔄 Daily Report',
    '🔄 Run Daily Report'
  ])

  // Priority 1: If user is replying to an active button prompt (Announce / Search / Add Word / Add Auto-Fix)
  // and didn't send a slash command or tap another keyboard button, consume the prompt immediately
  // so words like "Khmer Glossary" or URLs inside an announcement never hijack the compose flow.
  if (text && !text.startsWith('/') && !exactKeyboardButtons.has(text)) {
    const pendingAction = await consumeTelegramPendingPrompt(incomingChatId)
    if (pendingAction === 'announce') {
      if (isAdmin) {
        await handleTelegramAnnouncePreview(incomingChatId, text)
      } else {
        await sendTelegramResponse(
          incomingChatId,
          '🔒 <b>Admin Feature Restricted:</b> Broadcast announcements are reserved for administrators.'
        )
      }
      return NextResponse.json({ ok: true, type: 'announce_draft' })
    }
    if (pendingAction === 'search') {
      await handleTelegramSearchCommand(incomingChatId, sender, text)
      return NextResponse.json({ ok: true, type: 'search_prompt' })
    }
    if (pendingAction === 'glossary_add') {
      await handleTelegramGlossaryCommand(incomingChatId, `add ${text}`, sender)
      return NextResponse.json({ ok: true, type: 'glossary_add_prompt' })
    }
    if (pendingAction === 'glossary_fix') {
      await handleTelegramGlossaryCommand(incomingChatId, `fix ${text}`, sender)
      return NextResponse.json({ ok: true, type: 'glossary_fix_prompt' })
    }
  }

  // Match YouTube, TikTok & Facebook video URLs
  const ytMatch = text.match(/(https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\/[^\s]+)/i)
  const socialMatch = !ytMatch ? extractSocialVideoUrl(text) : null

  if (ytMatch) {
    const replyMsgId = msg?.message_id
    if (replyMsgId && !claimInFlightMessage(incomingChatId, replyMsgId)) {
      return NextResponse.json({ ok: true, already_processing: true })
    }
    const batchJobId = replyMsgId ?? update.update_id
    await registerTelegramBatchJob(incomingChatId, batchJobId)
    after(async () => {
      try {
        await handleTelegramYouTubeLink({
          chatId: incomingChatId,
          url: ytMatch[1],
          sender,
          replyToMessageId: replyMsgId,
          updateId: update.update_id,
          batchJobId
        })
      } catch (err) {
        console.error('[Telegram YouTube Handler Background Error]', err)
      } finally {
        if (replyMsgId) releaseInFlightMessage(incomingChatId, replyMsgId)
        await finalizeTelegramBatchJob(incomingChatId, batchJobId)
      }
    })
    return NextResponse.json({ ok: true, type: 'youtube_url' })
  }

  // Match TikTok & Facebook video URLs -> reply with instant 1-tap Video / Audio / Transcribe buttons
  if (socialMatch) {
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramSocialLinkDetected({
      chatId: incomingChatId,
      url: socialMatch.url,
      platform: socialMatch.platform,
      replyToMessageId: msg?.message_id,
      rawText: text
    })
    return NextResponse.json({ ok: true, type: `${socialMatch.platform}_url` })
  }

  // Match normalized slash commands & exact bottom reply keyboard buttons
  const firstToken = text.split(/\s+/)[0] || ''
  const isSlashCommand = text.startsWith('/')
  const cleanCmd = isSlashCommand || (!text.includes('\n') && text.split(/\s+/).length <= 3)
    ? firstToken.toLowerCase().replace(/^\//, '').split('@')[0].trim()
    : ''
  const cmdArgs = text.slice(firstToken.length).trim()

  if (
    cleanCmd === 'mode' ||
    cleanCmd === 'accuracy' ||
    text === '🎯 Mode & Settings'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramModeCommand(incomingChatId, text === '🎯 Mode & Settings' ? '' : cmdArgs, undefined, sender)
  } else if (
    cleanCmd === 'glossary' ||
    cleanCmd === 'vocab' ||
    cleanCmd === 'dict' ||
    text === '📖 Khmer Glossary'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramGlossaryCommand(incomingChatId, text === '📖 Khmer Glossary' ? '' : cmdArgs, sender)
  } else if (
    cleanCmd === 'link' ||
    cleanCmd === 'connect' ||
    text === '🔗 Link Web Account'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramLinkCommand(incomingChatId, sender, false)
  } else if (cleanCmd === 'unlink' || cleanCmd === 'disconnect') {
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramUnlinkCommand(incomingChatId, sender)
  } else if (
    cleanCmd === 'history' ||
    cleanCmd === 'recent' ||
    text === '📜 My History'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramHistoryCommand(incomingChatId, sender, 0)
  } else if (
    cleanCmd === 'search' ||
    cleanCmd === 'find' ||
    text === '🔎 Search'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramSearchCommand(incomingChatId, sender, text === '🔎 Search' ? '' : cmdArgs)
  } else if (
    cleanCmd === 'myusage' ||
    cleanCmd === 'quota' ||
    cleanCmd === 'usage' ||
    text === '📊 My Usage'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramMyUsageCommand(incomingChatId, sender)
  } else if (
    text === '🎙️ Audio Transcribe' ||
    cleanCmd === 'transcribe' ||
    cleanCmd === 'audio' ||
    cleanCmd === 'voice'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramTranscribeHelp(incomingChatId)
  } else if (
    text === '📊 Live Stats' ||
    cleanCmd === 'stats' ||
    cleanCmd === 'status'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    if (isAdmin) {
      await handleTelegramStatsCommand(incomingChatId)
    } else {
      await sendTelegramResponse(
        incomingChatId,
        '🔒 <b>Admin Feature Restricted:</b> Platform statistics are reserved for administrators. Tap <b>📊 My Usage</b> to check your personal quota!'
      )
    }
  } else if (
    text === '🩺 System Health' ||
    text === '🩺 Health' ||
    cleanCmd === 'health' ||
    cleanCmd === 'ping'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    if (isAdmin) {
      await handleTelegramHealthCommand(incomingChatId)
    } else {
      await sendTelegramResponse(
        incomingChatId,
        '🔒 <b>Admin Feature Restricted:</b> System health probes are reserved for administrators.'
      )
    }
  } else if (
    text === '🔑 Key Fleet' ||
    text === '🔑 Keys' ||
    cleanCmd === 'keys' ||
    cleanCmd === 'fleet' ||
    cleanCmd === 'gemini'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    if (isAdmin) {
      await handleTelegramKeysCommand(incomingChatId)
    } else {
      await sendTelegramResponse(
        incomingChatId,
        '🔒 <b>Admin Feature Restricted:</b> Key Fleet telemetry is reserved for administrators.'
      )
    }
  } else if (
    text === '👥 Active Users' ||
    text === '👥 Users' ||
    cleanCmd === 'users' ||
    cleanCmd === 'user' ||
    cleanCmd === 'accounts'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    if (isAdmin) {
      await handleTelegramUsersCommand(incomingChatId)
    } else {
      await sendTelegramResponse(
        incomingChatId,
        '🔒 <b>Admin Feature Restricted:</b> User account management is reserved for administrators.'
      )
    }
  } else if (
    text === '📢 Announce' ||
    cleanCmd === 'announce' ||
    cleanCmd === 'broadcast'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    if (isAdmin) {
      const inlineDraft = text === '📢 Announce' ? '' : cmdArgs
      if (inlineDraft) {
        await handleTelegramAnnouncePreview(incomingChatId, inlineDraft)
      } else {
        await handleTelegramAnnounceStart(incomingChatId)
      }
    } else {
      await sendTelegramResponse(
        incomingChatId,
        '🔒 <b>Admin Feature Restricted:</b> Broadcast announcements are reserved for administrators.'
      )
    }
  } else if (
    text === '🔄 Run Daily Report' ||
    text === '🔄 Daily Report' ||
    cleanCmd === 'report' ||
    cleanCmd === 'digest' ||
    cleanCmd === 'daily'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    if (isAdmin) {
      const loading = await sendTelegramMessage(incomingChatId, '⏳ <i>Generating and dispatching 6:10 PM Daily Digest report...</i>', undefined, false)
      const result = await sendTelegramDailyReport(undefined, true)
      if (loading.messageId) {
        await deleteTelegramMessage(incomingChatId, loading.messageId)
      }
      if (!result.success) {
        await sendTelegramResponse(incomingChatId, `⚠️ <b>Report generation failed:</b>\n<code>${result.error}</code>`)
      }
    } else {
      await sendTelegramResponse(
        incomingChatId,
        '🔒 <b>Admin Feature Restricted:</b> Daily digest report trigger is reserved for administrators.'
      )
    }
  } else if (
    text === '🌐 Open Admin Web' ||
    text === '🌐 Open Web App' ||
    cleanCmd === 'web' ||
    cleanCmd === 'admin' ||
    cleanCmd === 'dashboard' ||
    cleanCmd === 'app'
  ) {
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramWebCommand(incomingChatId)
  } else {
    // /start, /help or unrecognized text -> send welcome card with full bottom button keyboard
    await clearTelegramPendingPrompt(incomingChatId)
    await handleTelegramWelcome(incomingChatId)
  }

  return NextResponse.json({ ok: true })
}
