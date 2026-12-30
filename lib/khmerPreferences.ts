import { prisma } from '@/lib/prisma'
import type { KhmerReplacementRule } from '@/lib/transcript'

export type AccuracyMode = 'fast' | 'accurate'
export type PreferredLanguage = 'auto' | 'khmer' | 'english' | 'bilingual'
export type AutoTranslateTarget = 'none' | 'Khmer' | 'English'

export type KhmerPreferences = {
  accuracyMode: AccuracyMode
  khmerVerifyPass: boolean
  audioClarityFilter: boolean
  defaultLanguage: PreferredLanguage
  defaultSpeakerDiarization: boolean
  defaultTranslateTo: AutoTranslateTarget
  customVocabulary: string[]
  replacements: KhmerReplacementRule[]
  updatedAt: string | null
}

export const DEFAULT_KHMER_PREFERENCES: KhmerPreferences = {
  accuracyMode: 'accurate',
  khmerVerifyPass: true,
  audioClarityFilter: true,
  defaultLanguage: 'auto',
  defaultSpeakerDiarization: false,
  defaultTranslateTo: 'none',
  customVocabulary: [],
  replacements: [],
  updatedAt: null
}

const PREFS_CACHE_TTL_MS = 10_000
const PREFS_EXPIRES_MS = 10 * 365 * 24 * 60 * 60 * 1000 // 10 years
const MAX_VOCAB_TERMS = 100
const MAX_REPLACEMENTS = 100
const MAX_TERM_LENGTH = 80

const prefsCache = new Map<string, { data: KhmerPreferences; expiresAt: number }>()

export function resolveKhmerPrefsScope(input: {
  userId?: string | null
  telegramChatId?: string | number | null
  isAdmin?: boolean
}): string {
  // Owners/admins share a single preferences & glossary scope across Web App and Telegram Bot
  if (input.isAdmin) {
    return 'khmer_prefs:owner'
  }
  if (input.userId) {
    return `khmer_prefs:user:${input.userId}`
  }
  if (input.telegramChatId !== undefined && input.telegramChatId !== null) {
    return `khmer_prefs:tg:${String(input.telegramChatId).trim()}`
  }
  return 'khmer_prefs:guest'
}

export function sanitizeKhmerVocabulary(values?: unknown): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of values) {
    if (typeof item !== 'string') continue
    const clean = item.trim().slice(0, MAX_TERM_LENGTH)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    result.push(clean)
    if (result.length >= MAX_VOCAB_TERMS) break
  }
  return result
}

export function sanitizeKhmerReplacements(values?: unknown): KhmerReplacementRule[] {
  if (!Array.isArray(values)) return []
  const byFrom = new Map<string, string>()
  for (const item of values) {
    if (!item || typeof item !== 'object') continue
    const rawFrom = (item as { from?: unknown }).from
    const rawTo = (item as { to?: unknown }).to
    if (typeof rawFrom !== 'string' || typeof rawTo !== 'string') continue
    const from = rawFrom.trim().slice(0, MAX_TERM_LENGTH)
    const to = rawTo.trim().slice(0, MAX_TERM_LENGTH)
    if (!from || !to || from === to) continue
    byFrom.set(from, to)
    if (byFrom.size >= MAX_REPLACEMENTS) break
  }
  return Array.from(byFrom.entries()).map(([from, to]) => ({ from, to }))
}

function parseStoredPreferences(rawToken: string, scope: string): KhmerPreferences {
  const prefix = `${scope}::`
  const jsonStr = rawToken.startsWith(prefix) ? rawToken.slice(prefix.length) : rawToken
  try {
    const parsed = JSON.parse(jsonStr) as Partial<KhmerPreferences>
    const validLang = parsed.defaultLanguage === 'khmer' || parsed.defaultLanguage === 'english' || parsed.defaultLanguage === 'bilingual'
      ? parsed.defaultLanguage
      : 'auto'
    const validTranslate = parsed.defaultTranslateTo === 'Khmer' || parsed.defaultTranslateTo === 'English'
      ? parsed.defaultTranslateTo
      : 'none'
    return {
      accuracyMode: parsed.accuracyMode === 'fast' ? 'fast' : 'accurate',
      khmerVerifyPass: typeof parsed.khmerVerifyPass === 'boolean' ? parsed.khmerVerifyPass : true,
      audioClarityFilter: typeof parsed.audioClarityFilter === 'boolean' ? parsed.audioClarityFilter : true,
      defaultLanguage: validLang,
      defaultSpeakerDiarization: typeof parsed.defaultSpeakerDiarization === 'boolean' ? parsed.defaultSpeakerDiarization : false,
      defaultTranslateTo: validTranslate,
      customVocabulary: sanitizeKhmerVocabulary(parsed.customVocabulary),
      replacements: sanitizeKhmerReplacements(parsed.replacements),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null
    }
  } catch {
    return { ...DEFAULT_KHMER_PREFERENCES }
  }
}

export async function getKhmerPreferences(scope: string): Promise<KhmerPreferences> {
  if (!scope || scope === 'khmer_prefs:guest') {
    return { ...DEFAULT_KHMER_PREFERENCES }
  }

  const now = Date.now()
  const cached = prefsCache.get(scope)
  if (cached && cached.expiresAt > now) {
    return cached.data
  }

  try {
    const record = await prisma.verificationToken.findFirst({
      where: { identifier: scope },
      orderBy: { expires: 'desc' }
    })
    const data = record ? parseStoredPreferences(record.token, scope) : { ...DEFAULT_KHMER_PREFERENCES }
    prefsCache.set(scope, { data, expiresAt: now + PREFS_CACHE_TTL_MS })
    return data
  } catch (err) {
    console.warn('[KhmerPreferences] Failed to load preferences; using defaults:', err instanceof Error ? err.message : err)
    return cached?.data || { ...DEFAULT_KHMER_PREFERENCES }
  }
}

export async function saveKhmerPreferences(
  scope: string,
  patch: Partial<Omit<KhmerPreferences, 'updatedAt'>>
): Promise<KhmerPreferences> {
  const current = await getKhmerPreferences(scope)
  const next: KhmerPreferences = {
    accuracyMode: patch.accuracyMode === 'fast' || patch.accuracyMode === 'accurate'
      ? patch.accuracyMode
      : current.accuracyMode,
    khmerVerifyPass: typeof patch.khmerVerifyPass === 'boolean' ? patch.khmerVerifyPass : current.khmerVerifyPass,
    audioClarityFilter: typeof patch.audioClarityFilter === 'boolean' ? patch.audioClarityFilter : current.audioClarityFilter,
    defaultLanguage:
      patch.defaultLanguage === 'auto' || patch.defaultLanguage === 'khmer' || patch.defaultLanguage === 'english' || patch.defaultLanguage === 'bilingual'
        ? patch.defaultLanguage
        : current.defaultLanguage,
    defaultSpeakerDiarization: typeof patch.defaultSpeakerDiarization === 'boolean'
      ? patch.defaultSpeakerDiarization
      : current.defaultSpeakerDiarization,
    defaultTranslateTo:
      patch.defaultTranslateTo === 'none' || patch.defaultTranslateTo === 'Khmer' || patch.defaultTranslateTo === 'English'
        ? patch.defaultTranslateTo
        : current.defaultTranslateTo,
    customVocabulary: patch.customVocabulary !== undefined
      ? sanitizeKhmerVocabulary(patch.customVocabulary)
      : current.customVocabulary,
    replacements: patch.replacements !== undefined
      ? sanitizeKhmerReplacements(patch.replacements)
      : current.replacements,
    updatedAt: new Date().toISOString()
  }

  const tokenPayload = `${scope}::${JSON.stringify(next)}`
  const expires = new Date(Date.now() + PREFS_EXPIRES_MS)

  await prisma.$transaction(async (tx) => {
    await tx.verificationToken.deleteMany({ where: { identifier: scope } })
    await tx.verificationToken.create({
      data: {
        identifier: scope,
        token: tokenPayload,
        expires
      }
    })
  })

  prefsCache.set(scope, { data: next, expiresAt: Date.now() + PREFS_CACHE_TTL_MS })
  return next
}

export async function addKhmerVocabularyTerm(scope: string, term: string): Promise<KhmerPreferences> {
  const current = await getKhmerPreferences(scope)
  const clean = term.trim().slice(0, MAX_TERM_LENGTH)
  if (!clean) return current
  const nextVocab = sanitizeKhmerVocabulary([...current.customVocabulary, clean])
  return saveKhmerPreferences(scope, { customVocabulary: nextVocab })
}

export async function addKhmerReplacementRule(scope: string, from: string, to: string): Promise<KhmerPreferences> {
  const current = await getKhmerPreferences(scope)
  const cleanFrom = from.trim().slice(0, MAX_TERM_LENGTH)
  const cleanTo = to.trim().slice(0, MAX_TERM_LENGTH)
  if (!cleanFrom || !cleanTo || cleanFrom === cleanTo) return current
  const filtered = current.replacements.filter((r) => r.from !== cleanFrom)
  return saveKhmerPreferences(scope, { replacements: [...filtered, { from: cleanFrom, to: cleanTo }] })
}

export async function removeKhmerGlossaryEntry(scope: string, key: string): Promise<{ prefs: KhmerPreferences; removed: boolean }> {
  const current = await getKhmerPreferences(scope)
  const clean = key.trim()
  const nextVocab = current.customVocabulary.filter((t) => t !== clean)
  const nextRules = current.replacements.filter((r) => r.from !== clean && r.to !== clean)
  const removed = nextVocab.length !== current.customVocabulary.length || nextRules.length !== current.replacements.length
  if (!removed) return { prefs: current, removed: false }
  const prefs = await saveKhmerPreferences(scope, {
    customVocabulary: nextVocab,
    replacements: nextRules
  })
  return { prefs, removed: true }
}

export function mergeKhmerVocabulary(
  base?: ReadonlyArray<string> | null,
  extra?: ReadonlyArray<string> | null
): string[] {
  return sanitizeKhmerVocabulary([...(base || []), ...(extra || [])])
}

export function mergeKhmerReplacements(
  base?: ReadonlyArray<KhmerReplacementRule> | null,
  extra?: ReadonlyArray<KhmerReplacementRule> | null
): KhmerReplacementRule[] {
  return sanitizeKhmerReplacements([...(base || []), ...(extra || [])])
}
