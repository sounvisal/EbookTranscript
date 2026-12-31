import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import ffmpegPath from 'ffmpeg-static'
import { ensureBinaryPath } from '@/lib/youtube'
import { extractSpeechAudio } from '@/lib/audio'
import {
  buildUtf8ContentDisposition,
  detectSocialPlatform,
  extractSocialVideoUrl,
  isAllowedMediaCdnUrl,
  normalizeSocialUrl,
  sanitizeDownloadFileName,
  type SocialPlatform
} from '@/lib/socialUrl'

export {
  buildUtf8ContentDisposition,
  detectSocialPlatform,
  extractSocialVideoUrl,
  isAllowedMediaCdnUrl,
  normalizeSocialUrl,
  sanitizeDownloadFileName,
  type SocialPlatform
}

export type SocialFormatOption = {
  id: string
  label: string
  quality: 'hd' | 'sd' | 'audio'
  ext: 'mp4' | 'mp3'
  fileSizeBytes?: number
  resolution?: string
}

export type SocialVideoInfo = {
  platform: SocialPlatform
  sourceUrl: string
  title: string
  author?: string
  thumbnail?: string
  durationSeconds?: number
  formats: SocialFormatOption[]
}

export type DownloadedSocialMedia = {
  buffer: Buffer
  mimeType: string
  fileName: string
  title: string
  platform: SocialPlatform
  durationSeconds?: number
}

export const WEB_MAX_VIDEO_BYTES = 95 * 1024 * 1024 // 95 MB
export const WEB_MAX_AUDIO_BYTES = 40 * 1024 * 1024 // 40 MB
export const TELEGRAM_MAX_VIDEO_BYTES = 45 * 1024 * 1024 // 45 MB (safely below Telegram 50 MB Bot API upload cap)

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const FACEBOOK_CRAWLER_UA = 'facebookexternalhit/1.1'

function decodeHtmlEntities(input: string): string {
  if (!input) return ''
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function unescapeJsonUrl(raw: string): string {
  return raw
    .replace(/\\u0025/gi, '%')
    .replace(/\\u0026/gi, '&')
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
}

function cleanFacebookTitleAndAuthor(rawTitle: string): { title: string; author?: string } {
  let text = decodeHtmlEntities(rawTitle)
    .replace(/\s*\|\s*Facebook.*$/i, '')
    .trim()

  // Strip Facebook Reel engagement prefix like "528K views · 22K reactions | Actual Title | Creator"
  text = text.replace(/^\s*[\d.,]+[KMB]?\s+views\s*[·•]\s*[\d.,]+[KMB]?\s+reactions\s*\|\s*/i, '').trim()

  const parts = text.split(/\s*\|\s*/).map((p) => p.trim()).filter(Boolean)
  if (parts.length >= 2) {
    const possibleAuthor = parts[parts.length - 1]
    const cleanTitle = parts.slice(0, -1).join(' | ').trim()
    if (cleanTitle && possibleAuthor.length <= 60) {
      return { title: cleanTitle.slice(0, 160), author: possibleAuthor }
    }
  }
  return { title: (text || 'Facebook Video').slice(0, 160) }
}

function extractCookieHeader(headers: Headers): string {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] }
  const rawList =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : headers.get('set-cookie')
        ? [headers.get('set-cookie') as string]
        : []
  return rawList
    .map((entry) => entry.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ')
}

function runCommandWithOutput(
  bin: string,
  args: string[],
  timeoutMs: number
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      windowsHide: true,
      env: {
        ...process.env,
        HOME: tmpdir(),
        XDG_CACHE_HOME: tmpdir()
      }
    })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill(process.platform === 'win32' ? undefined : 'SIGKILL')
      } catch {}
      reject(new Error(`Media extractor timed out after ${Math.ceil(timeoutMs / 1000)}s.`))
    }, timeoutMs)

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 16384) stderr = stderr.slice(-16384)
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout, stderr, code: code ?? 1 })
    })
  })
}

async function fetchAllowlistedUrl(
  initialUrl: string,
  platform: SocialPlatform,
  kind: 'page' | 'media',
  timeoutMs = 25_000,
  extraHeaders: Record<string, string> = {}
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = initialUrl
  const defaultUa = platform === 'facebook' ? FACEBOOK_CRAWLER_UA : BROWSER_USER_AGENT
  for (let hop = 0; hop <= 8; hop += 1) {
    const allowed =
      kind === 'page'
        ? detectSocialPlatform(currentUrl) === platform
        : isAllowedMediaCdnUrl(currentUrl, platform) || detectSocialPlatform(currentUrl) === platform
    if (!allowed) {
      throw new Error('Blocked redirect to non-allowlisted host.')
    }
    const res = await fetch(currentUrl, {
      headers: {
        'User-Agent': defaultUa,
        'Accept-Language': 'en-US,en;q=0.9',
        ...extraHeaders
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc || hop === 8) {
        throw new Error(`Too many redirects while loading ${platform} video.`)
      }
      currentUrl = new URL(loc, currentUrl).toString()
      continue
    }
    return { response: res, finalUrl: currentUrl }
  }
  throw new Error(`Unable to resolve ${platform} link.`)
}

type DirectHtmlExtraction = {
  title: string
  author?: string
  thumbnail?: string
  durationSeconds?: number
  hdUrl?: string
  sdUrl?: string
  hdCandidates?: string[]
  sdCandidates?: string[]
  finalPageUrl?: string
  cookies?: string
}

function parseFacebookHtml(html: string): DirectHtmlExtraction | null {
  const hdRaw =
    html.match(/"browser_native_hd_url"\s*:\s*"([^"]+)"/)?.[1] ||
    html.match(/"playable_url_quality_hd"\s*:\s*"([^"]+)"/)?.[1] ||
    html.match(/"hd_src_no_ratelimit"\s*:\s*"([^"]+)"/)?.[1] ||
    html.match(/"hd_src"\s*:\s*"([^"]+)"/)?.[1]
  const sdRaw =
    html.match(/"browser_native_sd_url"\s*:\s*"([^"]+)"/)?.[1] ||
    html.match(/"playable_url"\s*:\s*"([^"]+)"/)?.[1] ||
    html.match(/"sd_src_no_ratelimit"\s*:\s*"([^"]+)"/)?.[1] ||
    html.match(/"sd_src"\s*:\s*"([^"]+)"/)?.[1]

  const hdUrl = hdRaw ? unescapeJsonUrl(hdRaw) : undefined
  const sdUrl = sdRaw ? unescapeJsonUrl(sdRaw) : undefined
  const safeHd = hdUrl && isAllowedMediaCdnUrl(hdUrl, 'facebook') ? hdUrl : undefined
  const safeSd = sdUrl && isAllowedMediaCdnUrl(sdUrl, 'facebook') ? sdUrl : undefined
  if (!safeHd && !safeSd) return null

  const ogTitleRaw =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    html.match(/<title>([^<]+)<\/title>/i)?.[1] ||
    'Facebook Video'
  const { title, author } = cleanFacebookTitleAndAuthor(ogTitleRaw)

  const ogImageRaw = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1]
  const thumbnail = ogImageRaw ? decodeHtmlEntities(unescapeJsonUrl(ogImageRaw)) : undefined

  const durMsMatch = html.match(/"playable_duration_in_ms"\s*:\s*(\d+)/)?.[1]
  const durationSeconds = durMsMatch ? Math.max(1, Math.round(Number(durMsMatch) / 1000)) : undefined

  return {
    title,
    author,
    thumbnail,
    durationSeconds,
    hdUrl: safeHd,
    sdUrl: safeSd
  }
}

async function extractDirectHtml(
  url: string,
  platform: SocialPlatform
): Promise<DirectHtmlExtraction | null> {
  try {
    if (platform === 'facebook') {
      const fbHeaders = {
        'User-Agent': FACEBOOK_CRAWLER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Mode': 'navigate'
      }

      const { response, finalUrl } = await fetchAllowlistedUrl(url, 'facebook', 'page', 18_000, fbHeaders)
      if (response.ok) {
        const html = await response.text()
        const parsed = parseFacebookHtml(html)
        if (parsed) return parsed
      }

      // Secondary attempt: rewrite reel/video numeric ID to canonical watch URL
      const idMatch = (finalUrl || url).match(/\/(?:reel|videos)\/(\d{6,})|[?&]v=(\d{6,})/i)
      const videoId = idMatch?.[1] || idMatch?.[2]
      if (videoId) {
        const watchUrl = `https://www.facebook.com/watch/?v=${videoId}`
        const retry = await fetchAllowlistedUrl(watchUrl, 'facebook', 'page', 18_000, fbHeaders)
        if (retry.response.ok) {
          const retryHtml = await retry.response.text()
          const parsedRetry = parseFacebookHtml(retryHtml)
          if (parsedRetry) return parsedRetry
        }
      }
      return null
    }

    // TikTok direct public page extraction
    const { response, finalUrl } = await fetchAllowlistedUrl(url, 'tiktok', 'page', 18_000, {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Mode': 'navigate'
    })
    if (!response.ok) return null
    const html = await response.text()
    const cookies = extractCookieHeader(response.headers)

    const ogTitleRaw =
      html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      html.match(/<title>([^<]+)<\/title>/i)?.[1] ||
      'TikTok Video'
    const ogImageRaw = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1]

    const rehydrationMatch = html.match(
      /<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i
    )
    if (rehydrationMatch) {
      try {
        const parsed = JSON.parse(rehydrationMatch[1])
        const detail = parsed?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct
        if (detail?.video) {
          const bitrateUrls: string[] = Array.isArray(detail.video.bitrateInfo)
            ? detail.video.bitrateInfo.flatMap((b: any) =>
                Array.isArray(b?.PlayAddr?.UrlList) ? b.PlayAddr.UrlList : []
              )
            : []
          const seen = new Set<string>()
          const candidates = [detail.video.playAddr, ...bitrateUrls, detail.video.downloadAddr]
            .filter((u): u is string => typeof u === 'string' && u.length > 0)
            .map((u) => unescapeJsonUrl(u))
            .filter((u) => {
              if (seen.has(u) || !isAllowedMediaCdnUrl(u, 'tiktok')) return false
              seen.add(u)
              return true
            })

          if (candidates.length > 0) {
            return {
              title: decodeHtmlEntities(String(detail.desc || ogTitleRaw || 'TikTok Video')).trim().slice(0, 160),
              author: detail.author?.uniqueId ? `@${detail.author.uniqueId}` : detail.author?.nickname,
              thumbnail: detail.video.cover || (ogImageRaw ? decodeHtmlEntities(unescapeJsonUrl(ogImageRaw)) : undefined),
              durationSeconds: typeof detail.video.duration === 'number' ? Math.round(detail.video.duration) : undefined,
              hdUrl: candidates[0],
              sdUrl: candidates[candidates.length - 1],
              hdCandidates: candidates,
              sdCandidates: [...candidates].reverse(),
              finalPageUrl: finalUrl,
              cookies
            }
          }
        }
      } catch {}
    }
    return null
  } catch (err) {
    console.warn(`[SocialDownloader] Direct HTML extract failed for ${platform}:`, err instanceof Error ? err.message : err)
    return null
  }
}

function simplifyYtDlpError(stderr: string, platform: SocialPlatform): string {
  const lower = stderr.toLowerCase()
  const label = platform === 'tiktok' ? 'TikTok' : 'Facebook'
  if (/private|login required|must be logged in|registered users|unavailable for certain audiences|friends only/.test(lower)) {
    return `This ${label} video is private or requires login. Only public videos can be downloaded.`
  }
  if (/not found|404|video unavailable|removed|deleted|status 404/.test(lower)) {
    return `This ${label} video was removed or the link is no longer available.`
  }
  if (/file is larger than max-filesize|max-filesize/.test(lower)) {
    return `This ${label} video exceeds the maximum download size limit.`
  }
  if (/live event|is_live|premiere/.test(lower)) {
    return `Live streams cannot be downloaded while still live.`
  }
  if (/captcha|403|blocked|rate.?limit|429/.test(lower)) {
    return `${label} temporarily blocked automated access for this link. Please try again in a moment.`
  }
  return `Unable to fetch this ${label} video. Make sure the link is public and valid.`
}

function buildInfoFromDirectHtml(url: string, platform: SocialPlatform, htmlInfo: DirectHtmlExtraction): SocialVideoInfo {
  const formats: SocialFormatOption[] = [
    {
      id: 'mp4-hd',
      label: platform === 'tiktok' ? 'MP4 Video (HD · No Watermark)' : 'MP4 Video (HD)',
      quality: 'hd',
      ext: 'mp4',
      resolution: 'HD'
    }
  ]
  if (htmlInfo.sdUrl) {
    formats.push({
      id: 'mp4-sd',
      label: 'MP4 Video (Compact SD · Faster)',
      quality: 'sd',
      ext: 'mp4',
      resolution: 'SD'
    })
  }
  formats.push({
    id: 'mp3',
    label: 'Audio Only (MP3 · 128 kbps)',
    quality: 'audio',
    ext: 'mp3'
  })

  return {
    platform,
    sourceUrl: url,
    title: htmlInfo.title,
    author: htmlInfo.author,
    thumbnail: htmlInfo.thumbnail,
    durationSeconds: htmlInfo.durationSeconds,
    formats
  }
}

export async function inspectSocialVideo(rawUrl: string): Promise<SocialVideoInfo> {
  const { url, platform } = normalizeSocialUrl(rawUrl)

  // Fast path for Facebook: direct crawler HTML extraction works in <1s on Vercel without spawning yt-dlp
  if (platform === 'facebook') {
    const directFb = await extractDirectHtml(url, 'facebook')
    if (directFb) {
      return buildInfoFromDirectHtml(url, 'facebook', directFb)
    }
  }

  const ytDlpBin = await ensureBinaryPath()
  try {
    // Do NOT override --user-agent so yt-dlp uses its native per-site extractor headers
    const args = [
      '--dump-single-json',
      '--no-playlist',
      '--no-warnings',
      '--no-cache-dir',
      '--skip-download',
      '--socket-timeout', '15',
      url
    ]
    const res = await runCommandWithOutput(ytDlpBin, args, 28_000)
    if (res.code === 0 && res.stdout.trim()) {
      const info = JSON.parse(res.stdout.trim()) as Record<string, any>
      const rawFormats = Array.isArray(info.formats) ? info.formats : []
      const mp4Formats = rawFormats.filter(
        (f: any) => f && (f.ext === 'mp4' || f.video_ext === 'mp4') && f.vcodec && f.vcodec !== 'none'
      )
      const maxHeight = mp4Formats.reduce((max: number, f: any) => Math.max(max, Number(f.height) || 0), 0)
      const estHdSize = mp4Formats
        .filter((f: any) => (Number(f.height) || 0) >= Math.min(720, maxHeight))
        .map((f: any) => Number(f.filesize || f.filesize_approx || 0))
        .find((s: number) => s > 0)

      const rawTitle = String(info.title || info.fulltitle || `${platform === 'tiktok' ? 'TikTok' : 'Facebook'} Video`).trim()
      const cleanedFb = platform === 'facebook' ? cleanFacebookTitleAndAuthor(rawTitle) : { title: rawTitle.slice(0, 160) }

      const formats: SocialFormatOption[] = [
        {
          id: 'mp4-hd',
          label: platform === 'tiktok' ? 'MP4 Video (HD · No Watermark)' : `MP4 Video (HD${maxHeight ? ` ${Math.min(1080, maxHeight)}p` : ''})`,
          quality: 'hd',
          ext: 'mp4',
          fileSizeBytes: estHdSize || undefined,
          resolution: maxHeight ? `${Math.min(1080, maxHeight)}p` : 'HD'
        },
        {
          id: 'mp4-sd',
          label: 'MP4 Video (Compact SD · Faster)',
          quality: 'sd',
          ext: 'mp4',
          resolution: '480p'
        },
        {
          id: 'mp3',
          label: 'Audio Only (MP3 · 128 kbps)',
          quality: 'audio',
          ext: 'mp3'
        }
      ]

      return {
        platform,
        sourceUrl: url,
        title: cleanedFb.title,
        author:
          info.uploader ||
          cleanedFb.author ||
          (info.uploader_id
            ? (String(info.uploader_id).startsWith('@') ? String(info.uploader_id) : `@${info.uploader_id}`)
            : info.channel || undefined),
        thumbnail: typeof info.thumbnail === 'string' ? info.thumbnail : undefined,
        durationSeconds: typeof info.duration === 'number' && Number.isFinite(info.duration) ? Math.round(info.duration) : undefined,
        formats
      }
    }

    console.error(`[SocialDownloader] yt-dlp inspect failed (code=${res.code}) for ${platform}:`, res.stderr.slice(0, 500))
    const htmlInfo = await extractDirectHtml(url, platform)
    if (htmlInfo) {
      return buildInfoFromDirectHtml(url, platform, htmlInfo)
    }

    throw new Error(simplifyYtDlpError(res.stderr, platform))
  } catch (err) {
    console.error(`[SocialDownloader] inspectSocialVideo exception for ${platform}:`, err instanceof Error ? err.message : err)
    const htmlInfo = await extractDirectHtml(url, platform)
    if (htmlInfo) {
      return buildInfoFromDirectHtml(url, platform, htmlInfo)
    }
    throw err instanceof Error ? err : new Error(`Unable to inspect ${platform} link.`)
  }
}

async function downloadBufferFromCdn(
  mediaUrls: string | string[],
  platform: SocialPlatform,
  maxBytes: number,
  cookies?: string,
  referer?: string
): Promise<Buffer> {
  const candidates = (Array.isArray(mediaUrls) ? mediaUrls : [mediaUrls]).filter(Boolean)
  let lastError: Error | null = null

  for (const mediaUrl of candidates.slice(0, 6)) {
    const extraHeaders: Record<string, string> = {
      'User-Agent': platform === 'facebook' ? FACEBOOK_CRAWLER_UA : BROWSER_USER_AGENT,
      Referer: referer || (platform === 'tiktok' ? 'https://www.tiktok.com/' : 'https://www.facebook.com/')
    }
    if (platform === 'tiktok') {
      extraHeaders.Origin = 'https://www.tiktok.com'
      extraHeaders.Accept = '*/*'
      extraHeaders.Range = 'bytes=0-'
      extraHeaders['Sec-Fetch-Dest'] = 'video'
      extraHeaders['Sec-Fetch-Mode'] = 'no-cors'
      extraHeaders['Sec-Fetch-Site'] = 'same-site'
    }
    if (cookies) extraHeaders.Cookie = cookies

    try {
      const { response } = await fetchAllowlistedUrl(mediaUrl, platform, 'media', 60_000, extraHeaders)
      if (!response.ok) {
        lastError = new Error(`CDN media download failed (HTTP ${response.status}).`)
        continue
      }
      const declaredLen = Number(response.headers.get('content-length') || 0)
      if (declaredLen > maxBytes) {
        throw new Error(`Video is ${(declaredLen / 1024 / 1024).toFixed(1)} MB, which exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`)
      }
      if (!response.body) {
        const buf = Buffer.from(await response.arrayBuffer())
        if (buf.byteLength > maxBytes) {
          throw new Error(`Video exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`)
        }
        if (buf.byteLength > 0) return buf
        lastError = new Error('CDN returned empty media body.')
        continue
      }

      const reader = response.body.getReader()
      const chunks: Buffer[] = []
      let total = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        total += chunk.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`Video exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`)
        }
        chunks.push(chunk)
      }
      const fullBuf = Buffer.concat(chunks)
      if (fullBuf.byteLength > 0) return fullBuf
      lastError = new Error('CDN returned empty media stream.')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/exceeds the .* MB limit/i.test(msg)) throw err
      lastError = err instanceof Error ? err : new Error(msg)
    }
  }

  throw lastError || new Error(`CDN media download failed for ${platform}.`)
}

export async function downloadSocialMedia(
  rawUrl: string,
  options: {
    format: 'mp4' | 'mp3'
    quality?: 'hd' | 'sd'
    maxBytes?: number
    enhanceSpeechClarity?: boolean
  }
): Promise<DownloadedSocialMedia> {
  const { url, platform } = normalizeSocialUrl(rawUrl)
  const format = options.format
  const quality = options.quality || 'hd'
  const maxBytes = options.maxBytes ?? (format === 'mp3' ? WEB_MAX_AUDIO_BYTES : WEB_MAX_VIDEO_BYTES)

  // Fast direct path for Facebook (progressive MP4 with muxed audio; uses SD for MP3/transcribe for 4x speed)
  if (platform === 'facebook') {
    const directFb = await extractDirectHtml(url, 'facebook')
    const targetUrl =
      format === 'mp3' || quality === 'sd'
        ? (directFb?.sdUrl || directFb?.hdUrl)
        : (directFb?.hdUrl || directFb?.sdUrl)
    if (directFb && targetUrl) {
      try {
        const directMaxBytes = format === 'mp3' ? Math.max(maxBytes, WEB_MAX_VIDEO_BYTES) : maxBytes
        const rawBuf = await downloadBufferFromCdn(targetUrl, 'facebook', directMaxBytes, directFb.cookies)
        if (rawBuf.byteLength > 0) {
          if (format === 'mp3') {
            const extracted = await extractSpeechAudio({
              buffer: rawBuf,
              mimeType: 'video/mp4',
              displayName: sanitizeDownloadFileName(directFb.title, 'mp3', 'facebook'),
              enhanceSpeechClarity: Boolean(options.enhanceSpeechClarity)
            })
            return {
              buffer: extracted.buffer,
              mimeType: extracted.mimeType,
              fileName: sanitizeDownloadFileName(directFb.title, 'mp3', 'facebook'),
              title: directFb.title,
              platform: 'facebook',
              durationSeconds: extracted.durationSeconds || directFb.durationSeconds
            }
          }
          return {
            buffer: rawBuf,
            mimeType: 'video/mp4',
            fileName: sanitizeDownloadFileName(directFb.title, 'mp4', 'facebook'),
            title: directFb.title,
            platform: 'facebook',
            durationSeconds: directFb.durationSeconds
          }
        }
      } catch (directErr) {
        const msg = directErr instanceof Error ? directErr.message : String(directErr)
        // Propagate size limit error immediately rather than retrying larger streams
        if (/exceeds the .* MB limit/i.test(msg)) {
          throw directErr
        }
        console.warn('[SocialDownloader] Facebook direct CDN download failed, falling back to yt-dlp:', msg)
      }
    }
  }

  const ytDlpBin = await ensureBinaryPath()
  const hasFfmpeg = typeof ffmpegPath === 'string' && existsSync(ffmpegPath)

  const workDir = await mkdtemp(path.join(tmpdir(), 'signal-social-'))
  try {
    const outputTemplate = path.join(workDir, 'media.%(ext)s')
    const maxMb = Math.max(10, Math.floor(maxBytes / (1024 * 1024)))

    const formatSelector =
      format === 'mp3'
        ? platform === 'tiktok'
          // On TikTok, bestaudio may be only the background music track without creator voiceover; extract from video stream instead
          ? 'best[ext=mp4]/bestaudio/best'
          : 'bestaudio/sd/best[ext=mp4]/best'
        : quality === 'sd'
          ? 'sd/best[height<=480][ext=mp4]/worst[ext=mp4]/best[ext=mp4]/best'
          : hasFfmpeg
            ? 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/hd/best[ext=mp4]/best'
            : 'hd/best[ext=mp4]/best'

    // Do NOT override --user-agent so yt-dlp uses its native per-site extractor headers
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--no-cache-dir',
      '--socket-timeout', '20',
      '--max-filesize', `${maxMb}M`,
      '--print-json',
      '-f', formatSelector,
      ...(format === 'mp4' && hasFfmpeg ? ['--merge-output-format', 'mp4', '--ffmpeg-location', ffmpegPath as string] : []),
      '-o', outputTemplate,
      url
    ]

    let rawBuffer: Buffer | null = null
    let rawMime = 'video/mp4'
    let title = `${platform === 'tiktok' ? 'TikTok' : 'Facebook'} Video`
    let durationSeconds: number | undefined

    try {
      const res = await runCommandWithOutput(ytDlpBin, args, 75_000)
      if (res.code === 0) {
        const lastJsonLine = res.stdout
          .trim()
          .split(/\r?\n/)
          .reverse()
          .find((l) => l.trim().startsWith('{'))
        if (lastJsonLine) {
          try {
            const meta = JSON.parse(lastJsonLine)
            if (meta.title || meta.fulltitle) {
              const rawT = String(meta.title || meta.fulltitle).trim()
              title = platform === 'facebook' ? cleanFacebookTitleAndAuthor(rawT).title : rawT.slice(0, 160)
            }
            if (typeof meta.duration === 'number' && Number.isFinite(meta.duration)) {
              durationSeconds = Math.round(meta.duration)
            }
          } catch {}
        }

        const files = (await readdir(workDir)).filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'))
        if (files.length > 0) {
          const downloadedPath = path.join(workDir, files[0])
          const fileInfo = await stat(downloadedPath)
          if (fileInfo.size > maxBytes) {
            throw new Error(`Video is ${(fileInfo.size / 1024 / 1024).toFixed(1)} MB, which exceeds the ${maxMb} MB limit.`)
          }
          if (fileInfo.size > 0) {
            rawBuffer = await readFile(downloadedPath)
            const ext = path.extname(files[0]).toLowerCase()
            if (ext === '.m4a') rawMime = 'audio/mp4'
            else if (ext === '.mp3') rawMime = 'audio/mpeg'
            else if (ext === '.webm') rawMime = 'video/webm'
            else rawMime = 'video/mp4'
          }
        }
      } else {
        console.error(`[SocialDownloader] yt-dlp download failed (code=${res.code}) for ${platform}:`, res.stderr.slice(0, 500))
        const htmlInfo = await extractDirectHtml(url, platform)
        const targetCandidates =
          format === 'mp3' || quality === 'sd'
            ? (htmlInfo?.sdCandidates?.length ? htmlInfo.sdCandidates : [htmlInfo?.sdUrl, htmlInfo?.hdUrl].filter(Boolean) as string[])
            : (htmlInfo?.hdCandidates?.length ? htmlInfo.hdCandidates : [htmlInfo?.hdUrl, htmlInfo?.sdUrl].filter(Boolean) as string[])
        if (htmlInfo && targetCandidates.length > 0) {
          title = htmlInfo.title
          durationSeconds = htmlInfo.durationSeconds
          rawBuffer = await downloadBufferFromCdn(targetCandidates, platform, maxBytes, htmlInfo.cookies, htmlInfo.finalPageUrl)
          rawMime = 'video/mp4'
        } else {
          throw new Error(simplifyYtDlpError(res.stderr, platform))
        }
      }
    } catch (dlErr) {
      if (rawBuffer === null) {
        const htmlInfo = await extractDirectHtml(url, platform)
        const targetCandidates =
          format === 'mp3' || quality === 'sd'
            ? (htmlInfo?.sdCandidates?.length ? htmlInfo.sdCandidates : [htmlInfo?.sdUrl, htmlInfo?.hdUrl].filter(Boolean) as string[])
            : (htmlInfo?.hdCandidates?.length ? htmlInfo.hdCandidates : [htmlInfo?.hdUrl, htmlInfo?.sdUrl].filter(Boolean) as string[])
        if (htmlInfo && targetCandidates.length > 0) {
          title = htmlInfo.title
          durationSeconds = htmlInfo.durationSeconds
          rawBuffer = await downloadBufferFromCdn(targetCandidates, platform, maxBytes, htmlInfo.cookies, htmlInfo.finalPageUrl)
          rawMime = 'video/mp4'
        } else {
          throw dlErr
        }
      }
    }

    if (!rawBuffer || rawBuffer.byteLength === 0) {
      throw new Error(`Downloaded ${platform} media file was empty.`)
    }

    if (format === 'mp3') {
      const extracted = await extractSpeechAudio({
        buffer: rawBuffer,
        mimeType: rawMime,
        displayName: sanitizeDownloadFileName(title, 'mp3', platform),
        enhanceSpeechClarity: Boolean(options.enhanceSpeechClarity)
      })
      return {
        buffer: extracted.buffer,
        mimeType: extracted.mimeType,
        fileName: sanitizeDownloadFileName(title, 'mp3', platform),
        title,
        platform,
        durationSeconds: extracted.durationSeconds || durationSeconds
      }
    }

    return {
      buffer: rawBuffer,
      mimeType: 'video/mp4',
      fileName: sanitizeDownloadFileName(title, 'mp4', platform),
      title,
      platform,
      durationSeconds
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}
