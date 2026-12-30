import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { prisma } from '@/lib/prisma'
import { getKhmerPreferences, mergeKhmerReplacements, mergeKhmerVocabulary, resolveKhmerPrefsScope, saveKhmerPreferences } from '@/lib/khmerPreferences'

const LINK_IDENTIFIER_PREFIX = 'tg_link:'
const LINK_TTL_MS = 15 * 60 * 1000 // 15 minutes

// Rate-limit failed 6-digit code guesses per Web user (max 8 attempts per 15 min)
const codeAttempts = new Map<string, { count: number; resetAt: number }>()

export type TelegramLinkPayload = {
  secret: string
  code: string
  telegramUserId: string
  chatId: string
  username?: string
  displayName: string
}

export function isShadowTelegramEmail(email?: string | null): boolean {
  if (!email) return true
  const lower = email.trim().toLowerCase()
  return lower.endsWith('@telegram.signal.local') || lower.endsWith('@telegram.signal')
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

function parseLinkToken(raw: string): TelegramLinkPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<TelegramLinkPayload>
    if (
      typeof parsed?.secret === 'string' &&
      typeof parsed?.code === 'string' &&
      typeof parsed?.telegramUserId === 'string' &&
      typeof parsed?.chatId === 'string' &&
      typeof parsed?.displayName === 'string'
    ) {
      return {
        secret: parsed.secret,
        code: parsed.code,
        telegramUserId: parsed.telegramUserId,
        chatId: parsed.chatId,
        username: typeof parsed.username === 'string' ? parsed.username : undefined,
        displayName: parsed.displayName
      }
    }
  } catch {}
  return null
}

export function getPublicSiteUrl(): string {
  const configured = (process.env.NEXTAUTH_URL || '').trim().replace(/\/+$/, '')
  if (configured && /^https?:\/\//i.test(configured) && !/localhost|127\.0\.0\.1/i.test(configured)) {
    return configured
  }
  return 'https://ebook-transcript.vercel.app'
}

export async function createTelegramLinkChallenge(input: {
  telegramUserId: string | number
  chatId: string | number
  username?: string
  displayName: string
}): Promise<{ url: string; code: string; expiresMinutes: number }> {
  const telegramUserId = String(input.telegramUserId).trim()
  const chatId = String(input.chatId).trim()
  const identifier = `${LINK_IDENTIFIER_PREFIX}${telegramUserId}`
  const secret = randomBytes(24).toString('base64url')
  const code = String(randomInt(100000, 1000000))
  const expires = new Date(Date.now() + LINK_TTL_MS)

  const payload: TelegramLinkPayload = {
    secret,
    code,
    telegramUserId,
    chatId,
    username: input.username?.trim() || undefined,
    displayName: input.displayName.trim() || `Telegram User (${telegramUserId})`
  }

  await prisma.$transaction(async (tx) => {
    await tx.verificationToken.deleteMany({
      where: {
        OR: [
          { identifier },
          { identifier: { startsWith: LINK_IDENTIFIER_PREFIX }, expires: { lte: new Date() } }
        ]
      }
    })
    await tx.verificationToken.create({
      data: {
        identifier,
        token: JSON.stringify(payload),
        expires
      }
    })
  })

  return {
    url: `${getPublicSiteUrl()}/link-telegram?token=${encodeURIComponent(secret)}`,
    code,
    expiresMinutes: Math.round(LINK_TTL_MS / 60000)
  }
}

async function findMatchingChallenge(input: { token?: string; code?: string }): Promise<{
  rowIdentifier: string
  rowToken: string
  payload: TelegramLinkPayload
  expires: Date
} | null> {
  const cleanToken = input.token?.trim()
  const cleanCode = input.code?.replace(/\D/g, '').trim()
  if (!cleanToken && (!cleanCode || cleanCode.length !== 6)) return null

  const rows = await prisma.verificationToken.findMany({
    where: {
      identifier: { startsWith: LINK_IDENTIFIER_PREFIX },
      expires: { gt: new Date() }
    },
    take: 200
  })

  for (const row of rows) {
    const payload = parseLinkToken(row.token)
    if (!payload) continue
    if (cleanToken && safeEqual(payload.secret, cleanToken)) {
      return { rowIdentifier: row.identifier, rowToken: row.token, payload, expires: row.expires }
    }
    if (cleanCode && safeEqual(payload.code, cleanCode)) {
      return { rowIdentifier: row.identifier, rowToken: row.token, payload, expires: row.expires }
    }
  }
  return null
}

export async function inspectTelegramLinkChallenge(input: { token?: string; code?: string }) {
  const match = await findMatchingChallenge(input)
  if (!match) return null
  return {
    displayName: match.payload.displayName,
    username: match.payload.username || null,
    expiresAt: match.expires.toISOString()
  }
}

export async function getLinkedTelegramForWebUser(webUserId: string) {
  const account = await prisma.account.findFirst({
    where: { userId: webUserId, provider: 'telegram' },
    select: { providerAccountId: true }
  })
  return account ? { telegramUserId: account.providerAccountId } : null
}

export async function getLinkedWebAccountForTelegram(telegramUserId: string | number) {
  const tgId = String(telegramUserId).trim()
  const account = await prisma.account.findUnique({
    where: {
      provider_providerAccountId: {
        provider: 'telegram',
        providerAccountId: tgId
      }
    },
    include: {
      user: {
        select: { id: true, email: true, name: true, role: true }
      }
    }
  })

  if (!account?.user || isShadowTelegramEmail(account.user.email)) {
    return { linked: false as const, user: account?.user || null }
  }
  return { linked: true as const, user: account.user }
}

export async function consumeTelegramLinkChallenge(input: {
  webUserId: string
  isAdmin?: boolean
  token?: string
  code?: string
}): Promise<{
  ok: true
  telegramUserId: string
  chatId: string
  username?: string
  displayName: string
  migratedTranscriptsCount: number
}> {
  const now = Date.now()
  if (input.code && !input.token) {
    const tracker = codeAttempts.get(input.webUserId)
    if (tracker && tracker.resetAt > now && tracker.count >= 8) {
      throw new Error('Too many invalid codes. Please wait 15 minutes or generate a fresh /link in Telegram.')
    }
  }

  const match = await findMatchingChallenge({ token: input.token, code: input.code })
  if (!match) {
    if (input.code && !input.token) {
      const prev = codeAttempts.get(input.webUserId)
      if (!prev || prev.resetAt <= now) {
        codeAttempts.set(input.webUserId, { count: 1, resetAt: now + LINK_TTL_MS })
      } else {
        prev.count += 1
      }
    }
    throw new Error('This link or code has expired or is invalid. Send /link in Telegram to generate a new one.')
  }

  codeAttempts.delete(input.webUserId)
  const { payload, rowIdentifier, rowToken } = match

  const migratedTranscriptsCount = await prisma.$transaction(async (tx) => {
    // Atomically consume the single-use challenge token
    const consumed = await tx.verificationToken.deleteMany({
      where: { identifier: rowIdentifier, token: rowToken }
    })
    if (consumed.count === 0) {
      throw new Error('This link has already been used. Send /link in Telegram for a fresh link.')
    }

    const existingAccount = await tx.account.findUnique({
      where: {
        provider_providerAccountId: {
          provider: 'telegram',
          providerAccountId: payload.telegramUserId
        }
      },
      include: {
        user: {
          select: { id: true, email: true }
        }
      }
    })

    // Also remove any previous telegram link attached to this webUserId if switching Telegram accounts
    await tx.account.deleteMany({
      where: {
        userId: input.webUserId,
        provider: 'telegram',
        providerAccountId: { not: payload.telegramUserId }
      }
    })

    let migrated = 0
    const previousUserId = existingAccount?.userId
    const previousIsShadow = existingAccount?.user ? isShadowTelegramEmail(existingAccount.user.email) : false

    if (existingAccount) {
      if (existingAccount.userId !== input.webUserId) {
        await tx.account.update({
          where: { id: existingAccount.id },
          data: { userId: input.webUserId }
        })
      }
    } else {
      await tx.account.create({
        data: {
          userId: input.webUserId,
          type: 'oauth',
          provider: 'telegram',
          providerAccountId: payload.telegramUserId
        }
      })
    }

    // Migrate historical transcripts & metrics from the temporary shadow Telegram account onto the real Web account
    if (previousUserId && previousUserId !== input.webUserId && previousIsShadow) {
      const movedTranscripts = await tx.transcript.updateMany({
        where: { userId: previousUserId },
        data: { userId: input.webUserId }
      })
      migrated = movedTranscripts.count

      await tx.usageMetric.updateMany({
        where: { userId: previousUserId },
        data: { userId: input.webUserId }
      })
      await tx.errorLog.updateMany({
        where: { userId: previousUserId },
        data: { userId: input.webUserId }
      })

      // Delete the now-empty shadow Telegram user if it holds no other auth accounts
      const remainingAccounts = await tx.account.count({ where: { userId: previousUserId } })
      if (remainingAccounts === 0) {
        await tx.user.delete({ where: { id: previousUserId } }).catch(() => {})
      }
    }

    return migrated
  })

  // Merge any Telegram-side Khmer glossary into the Web user's preferences scope
  try {
    const tgScope = resolveKhmerPrefsScope({ telegramChatId: payload.chatId, isAdmin: Boolean(input.isAdmin) })
    const webScope = resolveKhmerPrefsScope({ userId: input.webUserId, isAdmin: Boolean(input.isAdmin) })
    if (tgScope !== webScope) {
      const [tgPrefs, webPrefs] = await Promise.all([
        getKhmerPreferences(tgScope),
        getKhmerPreferences(webScope)
      ])
      if (tgPrefs.customVocabulary.length > 0 || tgPrefs.replacements.length > 0) {
        await saveKhmerPreferences(webScope, {
          customVocabulary: mergeKhmerVocabulary(webPrefs.customVocabulary, tgPrefs.customVocabulary),
          replacements: mergeKhmerReplacements(webPrefs.replacements, tgPrefs.replacements)
        })
      }
    }
  } catch {}

  return {
    ok: true,
    telegramUserId: payload.telegramUserId,
    chatId: payload.chatId,
    username: payload.username,
    displayName: payload.displayName,
    migratedTranscriptsCount
  }
}

export async function unlinkTelegramFromWebUser(webUserId: string): Promise<boolean> {
  const deleted = await prisma.account.deleteMany({
    where: { userId: webUserId, provider: 'telegram' }
  })
  return deleted.count > 0
}

export async function unlinkTelegramByTelegramId(telegramUserId: string | number): Promise<boolean> {
  const tgId = String(telegramUserId).trim()
  const existing = await prisma.account.findUnique({
    where: {
      provider_providerAccountId: { provider: 'telegram', providerAccountId: tgId }
    },
    include: { user: { select: { email: true } } }
  })
  if (!existing || isShadowTelegramEmail(existing.user?.email)) {
    return false
  }
  await prisma.account.delete({ where: { id: existing.id } })
  return true
}
