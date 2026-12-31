export type SocialPlatform = 'tiktok' | 'facebook'

const TIKTOK_PAGE_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  'vt.tiktok.com',
  'vm.tiktok.com',
  't.tiktok.com'
])

const FACEBOOK_PAGE_HOSTS = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'mbasic.facebook.com',
  'web.facebook.com',
  'fb.watch',
  'www.fb.watch',
  'fb.com',
  'www.fb.com',
  'l.facebook.com'
])

const TIKTOK_MEDIA_CDN_SUFFIXES = [
  '.tiktokcdn.com',
  '.tiktokcdn-us.com',
  '.tiktokcdn-eu.com',
  '.tiktokcdn-in.com',
  '.tiktokv.com',
  '.tiktokv.us',
  '.tiktokv.eu',
  '.byteoversea.com',
  '.byteicdn.com',
  '.bytedance.net',
  '.ibytedtos.com',
  '.muscdn.com',
  '.ttwstatic.com',
  '.akamaized.net',
  '.tiktok.com'
]

const FACEBOOK_MEDIA_CDN_SUFFIXES = [
  '.fbcdn.net',
  '.fbsbx.com',
  '.facebook.com',
  '.cdninstagram.com',
  '.akamaihd.net'
]

export function isUnsafeHost(host: string): boolean {
  const lower = host.toLowerCase().trim()
  if (!lower) return true
  if (
    lower === 'localhost' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.localhost')
  ) {
    return true
  }
  // Reject IPv6 brackets/colons, IPv4 dotted quads, or raw integer/hex hostnames
  if (lower.includes(':') || lower.startsWith('[') || lower.endsWith(']')) return true
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) return true
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(lower)) return true
  return false
}

export function detectSocialPlatform(rawUrl?: string | null): SocialPlatform | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 2048) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (parsed.username || parsed.password) return null
    const host = parsed.hostname.toLowerCase()
    if (isUnsafeHost(host)) return null
    if (TIKTOK_PAGE_HOSTS.has(host) || host.endsWith('.tiktok.com')) return 'tiktok'
    if (FACEBOOK_PAGE_HOSTS.has(host) || host.endsWith('.facebook.com') || host.endsWith('.fb.watch')) return 'facebook'
    return null
  } catch {
    return null
  }
}

export function normalizeSocialUrl(rawUrl: string): { url: string; platform: SocialPlatform } {
  const trimmed = rawUrl.trim()
  const platform = detectSocialPlatform(trimmed)
  if (!platform) {
    throw new Error('Please provide a valid TikTok or Facebook video URL.')
  }
  const parsed = new URL(trimmed)
  parsed.protocol = 'https:'
  return { url: parsed.toString(), platform }
}

/**
 * Extracts the first valid TikTok or Facebook URL from arbitrary message text (e.g. shared from mobile app).
 */
export function extractSocialVideoUrl(text?: string | null): { url: string; platform: SocialPlatform } | null {
  if (!text || typeof text !== 'string') return null
  const matches = text.match(/https?:\/\/[^\s<>()]+/gi)
  if (!matches) return null
  for (const candidate of matches) {
    const cleaned = candidate.replace(/[.,!?;:)\]]+$/, '')
    const platform = detectSocialPlatform(cleaned)
    if (platform) {
      const parsed = new URL(cleaned)
      parsed.protocol = 'https:'
      return { url: parsed.toString(), platform }
    }
  }
  return null
}

export function isAllowedMediaCdnUrl(rawUrl: string, platform: SocialPlatform): boolean {
  if (!rawUrl || rawUrl.length > 4096) return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase()
    if (isUnsafeHost(host)) return false
    const suffixes = platform === 'tiktok' ? TIKTOK_MEDIA_CDN_SUFFIXES : FACEBOOK_MEDIA_CDN_SUFFIXES
    return suffixes.some((s) => host === s.slice(1) || host.endsWith(s))
  } catch {
    return false
  }
}

export function sanitizeDownloadFileName(title: string, ext: 'mp4' | 'mp3', platform: SocialPlatform): string {
  const clean = (title || '')
    .replace(/[<>:"/\\|?*\u0000-\u001F\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72)
  const base = clean || `${platform}-video-${Date.now()}`
  return `${base}.${ext}`
}

/**
 * Builds an RFC 5987 Content-Disposition header with safe ASCII fallback and full UTF-8 filename*
 * so Khmer and international titles download cleanly across all browsers.
 */
export function buildUtf8ContentDisposition(fileName: string): string {
  const asciiFallback =
    fileName
      .replace(/[^\x20-\x7E]/g, '_')
      .replace(/["\\;]/g, '_')
      .replace(/_+/g, '_')
      .trim() || 'signal-download.mp4'
  const encoded = encodeURIComponent(fileName).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
}
