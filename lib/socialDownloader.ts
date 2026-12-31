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

function runCommandWithOutput(
  bin: string,
  args: string[],
  timeoutMs: number
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true })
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
  for (let hop = 0; hop <= 6; hop += 1) {
    const allowed =
      kind === 'page'
        ? detectSocialPlatform(currentUrl) === platform
        : isAllowedMediaCdnUrl(currentUrl, platform) || detectSocialPlatform(currentUrl) === platform
    if (!allowed) {
      throw new Error('Blocked redirect to non-allowlisted host.')
    }
    const res = await fetch(currentUrl, {
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        'Accept-Language': 'en-US,en;q=0.9',
        ...extraHeaders
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc || hop === 6) {
        throw new Error(`Too many redirects while loading ${platform} video.`)
      }
      currentUrl = new URL(loc, currentUrl).toString()
      continue
    }
    return { response: res, finalUrl: currentUrl }
  }
  throw new Error(`Unable to resolve ${platform} link.`)
}

function unescapeJsonUrl(raw: string): string {
  return raw
    .replace(/\\u0025/gi, '%')
    .replace(/\\u0026/gi, '&')
    .replace(/\\u002F/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
}

async function fallbackExtractHtml(
  url: string,
  platform: SocialPlatform
): Promise<{
  title: string
  author?: string
  thumbnail?: string
  durationSeconds?: number
  hdUrl?: string
  sdUrl?: string
  cookies?: string
} | null> {
  try {
    const { response } = await fetchAllowlistedUrl(url, platform, 'page', 18_000, {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    })
    if (!response.ok) return null
    const html = await response.text()
    const setCookie = response.headers.get('set-cookie') || ''

    const ogTitle =
      html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      html.match(/<title>([^<]+)<\/title>/i)?.[1] ||
      `${platform === 'tiktok' ? 'TikTok' : 'Facebook'} Video`
    const ogImage = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1]

    if (platform === 'facebook') {
      const hdRaw =
        html.match(/"browser_native_hd_url"\s*:\s*"([^"]+)"/)?.[1] ||
        html.match(/"playable_url_quality_hd"\s*:\s*"([^"]+)"/)?.[1]
      const sdRaw =
        html.match(/"browser_native_sd_url"\s*:\s*"([^"]+)"/)?.[1] ||
        html.match(/"playable_url"\s*:\s*"([^"]+)"/)?.[1]
      const hdUrl = hdRaw ? unescapeJsonUrl(hdRaw) : undefined
      const sdUrl = sdRaw ? unescapeJsonUrl(sdRaw) : undefined
      if (!hdUrl && !sdUrl) return null
      return {
        title: ogTitle.replace(/\s*\|\s*Facebook.*$/i, '').trim() || 'Facebook Video',
        thumbnail: ogImage ? unescapeJsonUrl(ogImage) : undefined,
        hdUrl: hdUrl && isAllowedMediaCdnUrl(hdUrl, 'facebook') ? hdUrl : undefined,
        sdUrl: sdUrl && isAllowedMediaCdnUrl(sdUrl, 'facebook') ? sdUrl : undefined
      }
    }

    // TikTok public rehydration JSON
    const rehydrationMatch = html.match(
      /<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i
    )
    if (rehydrationMatch) {
      try {
        const parsed = JSON.parse(rehydrationMatch[1])
        const detail = parsed?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct
        if (detail?.video) {
          const playUrl = detail.video.downloadAddr || detail.video.playAddr
          const cleanPlay = typeof playUrl === 'string' ? unescapeJsonUrl(playUrl) : undefined
          if (cleanPlay && isAllowedMediaCdnUrl(cleanPlay, 'tiktok')) {
            return {
              title: String(detail.desc || ogTitle || 'TikTok Video').trim(),
              author: detail.author?.uniqueId ? `@${detail.author.uniqueId}` : detail.author?.nickname,
              thumbnail: detail.video.cover || ogImage,
              durationSeconds: typeof detail.video.duration === 'number' ? detail.video.duration : undefined,
              hdUrl: cleanPlay,
              cookies: setCookie
            }
          }
        }
      } catch {}
    }
    return null
  } catch {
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

export async function inspectSocialVideo(rawUrl: string): Promise<SocialVideoInfo> {
  const { url, platform } = normalizeSocialUrl(rawUrl)
  const ytDlpBin = await ensureBinaryPath()

  try {
    const args = [
      '--dump-single-json',
      '--no-playlist',
      '--no-warnings',
      '--skip-download',
      '--socket-timeout', '15',
      '--user-agent', BROWSER_USER_AGENT,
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
        title: String(info.title || info.fulltitle || `${platform === 'tiktok' ? 'TikTok' : 'Facebook'} Video`).trim().slice(0, 160),
        author: info.uploader_id
          ? (String(info.uploader_id).startsWith('@') ? String(info.uploader_id) : `@${info.uploader_id}`)
          : (info.uploader || info.channel || undefined),
        thumbnail: typeof info.thumbnail === 'string' ? info.thumbnail : undefined,
        durationSeconds: typeof info.duration === 'number' && Number.isFinite(info.duration) ? Math.round(info.duration) : undefined,
        formats
      }
    }

    // Fallback to lightweight HTML extractor for public TikTok/Facebook links
    const htmlInfo = await fallbackExtractHtml(url, platform)
    if (htmlInfo) {
      const formats: SocialFormatOption[] = [
        {
          id: 'mp4-hd',
          label: platform === 'tiktok' ? 'MP4 Video (No Watermark)' : 'MP4 Video (HD)',
          quality: 'hd',
          ext: 'mp4',
          resolution: 'HD'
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
        title: htmlInfo.title,
        author: htmlInfo.author,
        thumbnail: htmlInfo.thumbnail,
        durationSeconds: htmlInfo.durationSeconds,
        formats
      }
    }

    throw new Error(simplifyYtDlpError(res.stderr, platform))
  } catch (err) {
    const htmlInfo = await fallbackExtractHtml(url, platform)
    if (htmlInfo) {
      return {
        platform,
        sourceUrl: url,
        title: htmlInfo.title,
        author: htmlInfo.author,
        thumbnail: htmlInfo.thumbnail,
        durationSeconds: htmlInfo.durationSeconds,
        formats: [
          {
            id: 'mp4-hd',
            label: platform === 'tiktok' ? 'MP4 Video (HD)' : 'MP4 Video (HD)',
            quality: 'hd',
            ext: 'mp4',
            resolution: 'HD'
          },
          {
            id: 'mp3',
            label: 'Audio Only (MP3 · 128 kbps)',
            quality: 'audio',
            ext: 'mp3'
          }
        ]
      }
    }
    throw err instanceof Error ? err : new Error(`Unable to inspect ${platform} link.`)
  }
}

async function downloadBufferFromCdn(
  mediaUrl: string,
  platform: SocialPlatform,
  maxBytes: number,
  cookies?: string
): Promise<Buffer> {
  const extraHeaders: Record<string, string> = {
    Referer: platform === 'tiktok' ? 'https://www.tiktok.com/' : 'https://www.facebook.com/'
  }
  if (cookies) extraHeaders.Cookie = cookies

  const { response } = await fetchAllowlistedUrl(mediaUrl, platform, 'media', 60_000, extraHeaders)
  if (!response.ok) {
    throw new Error(`CDN media download failed (HTTP ${response.status}).`)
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
    return buf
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
  return Buffer.concat(chunks)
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
  const ytDlpBin = await ensureBinaryPath()
  const hasFfmpeg = typeof ffmpegPath === 'string' && existsSync(ffmpegPath)

  const workDir = await mkdtemp(path.join(tmpdir(), 'signal-social-'))
  try {
    const outputTemplate = path.join(workDir, 'media.%(ext)s')
    const maxMb = Math.max(10, Math.floor(maxBytes / (1024 * 1024)))

    const formatSelector =
      format === 'mp3'
        ? 'bestaudio/best[ext=mp4]/best'
        : quality === 'sd'
          ? 'best[height<=480][ext=mp4]/worst[ext=mp4]/best[ext=mp4]/best'
          : hasFfmpeg
            ? 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best'
            : 'best[ext=mp4]/best'

    const args = [
      '--no-playlist',
      '--no-warnings',
      '--socket-timeout', '20',
      '--max-filesize', `${maxMb}M`,
      '--user-agent', BROWSER_USER_AGENT,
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
        // Parse printed metadata JSON if available
        const lastJsonLine = res.stdout
          .trim()
          .split(/\r?\n/)
          .reverse()
          .find((l) => l.trim().startsWith('{'))
        if (lastJsonLine) {
          try {
            const meta = JSON.parse(lastJsonLine)
            if (meta.title || meta.fulltitle) title = String(meta.title || meta.fulltitle).trim()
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
        // Try HTML fallback before throwing yt-dlp error
        const htmlInfo = await fallbackExtractHtml(url, platform)
        const targetMediaUrl = quality === 'sd' ? (htmlInfo?.sdUrl || htmlInfo?.hdUrl) : (htmlInfo?.hdUrl || htmlInfo?.sdUrl)
        if (htmlInfo && targetMediaUrl) {
          title = htmlInfo.title
          durationSeconds = htmlInfo.durationSeconds
          rawBuffer = await downloadBufferFromCdn(targetMediaUrl, platform, maxBytes, htmlInfo.cookies)
          rawMime = 'video/mp4'
        } else {
          throw new Error(simplifyYtDlpError(res.stderr, platform))
        }
      }
    } catch (dlErr) {
      if (rawBuffer === null) {
        const htmlInfo = await fallbackExtractHtml(url, platform)
        const targetMediaUrl = quality === 'sd' ? (htmlInfo?.sdUrl || htmlInfo?.hdUrl) : (htmlInfo?.hdUrl || htmlInfo?.sdUrl)
        if (htmlInfo && targetMediaUrl) {
          title = htmlInfo.title
          durationSeconds = htmlInfo.durationSeconds
          rawBuffer = await downloadBufferFromCdn(targetMediaUrl, platform, maxBytes, htmlInfo.cookies)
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
