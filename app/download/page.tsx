'use client'

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { useSession } from 'next-auth/react'
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  Clipboard,
  Copy,
  Download,
  Film,
  Loader2,
  Lock,
  Mic,
  Music,
  Send,
  Sparkles,
  Video
} from 'lucide-react'
import { detectSocialPlatform, type SocialPlatform } from '@/lib/socialUrl'

type SocialFormatOption = {
  id: string
  label: string
  quality: 'hd' | 'sd' | 'audio'
  ext: 'mp4' | 'mp3'
  fileSizeBytes?: number
  resolution?: string
}

type SocialVideoInfo = {
  platform: SocialPlatform
  sourceUrl: string
  title: string
  author?: string
  thumbnail?: string
  durationSeconds?: number
  formats: SocialFormatOption[]
}

type TranscribeSuccess = {
  id: string
  slug: string
  text: string
  language: string
  duration: number
  wordCount: number
  filename: string
  title: string
  platform: SocialPlatform
}

function formatDuration(secs?: number): string {
  if (!secs || !Number.isFinite(secs) || secs <= 0) return ''
  const total = Math.round(secs)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return ''
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function parseFilenameFromHeader(header: string | null, fallback: string): string {
  if (!header) return fallback
  const utf8Match = header.match(/filename\*=UTF-8''([^;]+)/i)
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1])
    } catch {}
  }
  const plainMatch = header.match(/filename="([^"]+)"/i)
  return plainMatch?.[1] || fallback
}

function DownloaderContent() {
  const { data: session, status: sessionStatus } = useSession()
  const searchParams = useSearchParams()
  const initialUrlParam = searchParams.get('url')?.trim() || ''

  const [urlInput, setUrlInput] = useState(initialUrlParam)
  const [fetchingInfo, setFetchingInfo] = useState(false)
  const [info, setInfo] = useState<SocialVideoInfo | null>(null)
  const [thumbFailed, setThumbFailed] = useState(false)
  const [busyAction, setBusyAction] = useState<null | 'mp4-hd' | 'mp4-sd' | 'mp3' | 'transcribe'>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [transcriptResult, setTranscriptResult] = useState<TranscribeSuccess | null>(null)
  const [copiedTranscript, setCopiedTranscript] = useState(false)
  const autoFetchedRef = useRef(false)

  const detectedPlatform = useMemo(() => detectSocialPlatform(urlInput), [urlInput])

  const fetchVideoInfo = useCallback(async (targetUrl: string) => {
    const clean = targetUrl.trim()
    if (!detectSocialPlatform(clean)) {
      setError('Please paste a valid TikTok or Facebook video link.')
      return
    }
    setFetchingInfo(true)
    setError(null)
    setNotice(null)
    setTranscriptResult(null)
    setThumbFailed(false)
    try {
      const res = await fetch('/api/download/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: clean })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || 'Could not inspect this video link.')
      }
      setInfo(data.info as SocialVideoInfo)
    } catch (err: any) {
      setInfo(null)
      setError(err?.message || 'Unable to load video details.')
    } finally {
      setFetchingInfo(false)
    }
  }, [])

  useEffect(() => {
    if (
      sessionStatus === 'authenticated' &&
      initialUrlParam &&
      !autoFetchedRef.current &&
      detectSocialPlatform(initialUrlParam)
    ) {
      autoFetchedRef.current = true
      setUrlInput(initialUrlParam)
      fetchVideoInfo(initialUrlParam)
    }
  }, [sessionStatus, initialUrlParam, fetchVideoInfo])

  const handlePaste = async () => {
    try {
      const clip = await navigator.clipboard.readText()
      if (clip.trim()) {
        setUrlInput(clip.trim())
        setError(null)
        if (detectSocialPlatform(clip.trim())) {
          fetchVideoInfo(clip.trim())
        }
      }
    } catch {
      setError('Clipboard access was blocked by your browser. Please paste with Ctrl+V.')
    }
  }

  const handleDownloadMedia = async (format: 'mp4' | 'mp3', quality: 'hd' | 'sd' = 'hd') => {
    const targetUrl = info?.sourceUrl || urlInput.trim()
    if (!detectSocialPlatform(targetUrl)) {
      setError('Please paste a valid TikTok or Facebook video URL first.')
      return
    }
    const actionKey = format === 'mp3' ? 'mp3' : quality === 'sd' ? 'mp4-sd' : 'mp4-hd'
    setBusyAction(actionKey)
    setError(null)
    setNotice(null)
    try {
      const res = await fetch('/api/download/media', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetUrl, format, quality })
      })
      if (!res.ok) {
        const errData = await res.json().catch(() => null)
        throw new Error(errData?.error || 'Download failed. Please try again.')
      }

      const blob = await res.blob()
      const headerFilename = res.headers.get('X-Signal-Filename')
      const decodedHeaderName = headerFilename ? decodeURIComponent(headerFilename) : null
      const fileName =
        decodedHeaderName ||
        parseFilenameFromHeader(
          res.headers.get('Content-Disposition'),
          `${info?.platform || 'signal'}-video.${format}`
        )

      const objectUrl = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = objectUrl
      anchor.download = fileName
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000)

      setNotice(
        `Downloaded ${fileName} (${formatBytes(blob.size) || format.toUpperCase()}).`
      )
    } catch (err: any) {
      setError(err?.message || 'Unable to download this media.')
    } finally {
      setBusyAction(null)
    }
  }

  const handleTranscribeDirect = async () => {
    const targetUrl = info?.sourceUrl || urlInput.trim()
    if (!detectSocialPlatform(targetUrl)) {
      setError('Please paste a valid TikTok or Facebook video URL first.')
      return
    }
    setBusyAction('transcribe')
    setError(null)
    setNotice(null)
    setTranscriptResult(null)
    try {
      const res = await fetch('/api/download/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetUrl })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || 'Transcription failed.')
      }
      setTranscriptResult(data as TranscribeSuccess)
      setNotice('Transcription complete and saved to your Web History!')
    } catch (err: any) {
      setError(err?.message || 'Unable to transcribe this video.')
    } finally {
      setBusyAction(null)
    }
  }

  const handleCopyTranscript = async () => {
    if (!transcriptResult?.text) return
    try {
      await navigator.clipboard.writeText(transcriptResult.text)
      setCopiedTranscript(true)
      setTimeout(() => setCopiedTranscript(false), 2000)
    } catch {}
  }

  const callbackUrl = initialUrlParam
    ? `/download?url=${encodeURIComponent(initialUrlParam)}`
    : '/download'

  return (
    <main className="mx-auto max-w-3xl px-4 py-10 sm:px-6 sm:py-14 space-y-6">
      {/* Header */}
      <div className="text-center space-y-3">
        <div className="inline-flex items-center gap-2 rounded-full border border-slate-200/80 dark:border-slate-800 bg-white/80 dark:bg-slate-900/80 px-3.5 py-1 text-xs font-semibold text-slate-700 dark:text-slate-200 shadow-2xs">
          <Download className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
          <span>TikTok &amp; Facebook Media Toolkit</span>
        </div>
        <h1 className="text-2xl sm:text-4xl font-bold tracking-tight text-slate-950 dark:text-white">
          Video Downloader &amp; 1-Click Transcribe
        </h1>
        <p className="mx-auto max-w-xl text-sm sm:text-base text-slate-500 dark:text-slate-400">
          Paste any public TikTok or Facebook Reel / Video link to save clean HD MP4, extract MP3 audio, or transcribe straight into Khmer &amp; English text.
        </p>

        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-900 text-white dark:bg-slate-800 px-3 py-1 text-xs font-medium">
            <Video className="h-3.5 w-3.5 text-pink-400" /> TikTok (No Watermark)
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-600 text-white px-3 py-1 text-xs font-medium">
            <Film className="h-3.5 w-3.5 text-blue-100" /> Facebook Reels &amp; Videos
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-50 text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300 ring-1 ring-indigo-500/20 px-3 py-1 text-xs font-medium">
            <Sparkles className="h-3.5 w-3.5" /> Direct Khmer / English AI Transcript
          </span>
        </div>
      </div>

      {/* Main Card */}
      <section className="apple-glass rounded-3xl border border-slate-200/80 dark:border-slate-800 p-5 sm:p-7 shadow-xl space-y-5">
        {sessionStatus === 'loading' ? (
          <div className="flex items-center justify-center gap-2 py-12 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Checking account session…</span>
          </div>
        ) : !session ? (
          <div className="text-center py-8 space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400">
              <Lock className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white">
                Sign in to use the Video Downloader
              </h2>
              <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Download TikTok &amp; Facebook MP4/MP3 files and sync 1-click AI transcripts directly into your Signal History.
              </p>
            </div>
            <Link
              href={`/login?callbackUrl=${encodeURIComponent(callbackUrl)}`}
              className="apple-btn-primary inline-flex items-center gap-2 rounded-full px-6 py-2.5 text-sm font-semibold text-white transition-transform active:scale-95"
            >
              <span>Sign in to Continue</span>
              <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
        ) : (
          <>
            {/* URL Input Form */}
            <form
              onSubmit={(e) => {
                e.preventDefault()
                fetchVideoInfo(urlInput)
              }}
              className="space-y-3"
            >
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="social-url-input" className="font-semibold text-slate-700 dark:text-slate-200">
                  TikTok or Facebook Video Link
                </label>
                {detectedPlatform ? (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                      detectedPlatform === 'tiktok'
                        ? 'bg-pink-50 text-pink-700 dark:bg-pink-950/50 dark:text-pink-300'
                        : 'bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300'
                    }`}
                  >
                    <CheckCircle2 className="h-3 w-3" />
                    {detectedPlatform === 'tiktok' ? 'TikTok Link Ready' : 'Facebook Link Ready'}
                  </span>
                ) : (
                  <span className="text-slate-400">tiktok.com · vt.tiktok.com · facebook.com · fb.watch</span>
                )}
              </div>

              <div className="flex flex-col sm:flex-row gap-2.5">
                <div className="relative flex-1">
                  <input
                    id="social-url-input"
                    type="url"
                    value={urlInput}
                    onChange={(e) => {
                      setUrlInput(e.target.value)
                      if (error) setError(null)
                    }}
                    placeholder="https://www.tiktok.com/@user/video/... or https://fb.watch/..."
                    className="w-full rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/90 px-4 py-3 pr-20 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                  <button
                    type="button"
                    onClick={handlePaste}
                    className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                  >
                    <Clipboard className="h-3.5 w-3.5" />
                    <span>Paste</span>
                  </button>
                </div>

                <button
                  type="submit"
                  disabled={fetchingInfo || !urlInput.trim()}
                  className="apple-btn-primary inline-flex items-center justify-center gap-2 rounded-2xl px-5 py-3 text-sm font-semibold text-white disabled:opacity-50 transition-all active:scale-95 cursor-pointer shrink-0"
                >
                  {fetchingInfo ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Fetching…</span>
                    </>
                  ) : (
                    <>
                      <Download className="h-4 w-4" />
                      <span>Fetch Video</span>
                    </>
                  )}
                </button>
              </div>
            </form>

            {/* Error / Notice */}
            {error && (
              <div className="flex items-start gap-2.5 rounded-2xl border border-rose-200 dark:border-rose-900/70 bg-rose-50/90 dark:bg-rose-950/40 p-3.5 text-xs sm:text-sm text-rose-700 dark:text-rose-300">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            {notice && !error && (
              <div className="flex items-start gap-2.5 rounded-2xl border border-emerald-200 dark:border-emerald-900/70 bg-emerald-50/90 dark:bg-emerald-950/40 p-3.5 text-xs sm:text-sm text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{notice}</span>
              </div>
            )}

            {/* Video Preview & Actions */}
            {info && (
              <div className="rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/60 p-4 sm:p-5 space-y-5">
                <div className="flex flex-col sm:flex-row gap-4">
                  <div className="relative h-40 sm:h-28 sm:w-44 shrink-0 overflow-hidden rounded-xl bg-slate-200 dark:bg-slate-800 flex items-center justify-center">
                    {info.thumbnail && !thumbFailed ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={info.thumbnail}
                        alt={info.title}
                        referrerPolicy="no-referrer"
                        onError={() => setThumbFailed(true)}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <Film className="h-8 w-8 text-slate-400" />
                    )}
                    {info.durationSeconds ? (
                      <span className="absolute bottom-2 right-2 rounded-md bg-black/75 px-1.5 py-0.5 text-[11px] font-mono font-semibold text-white">
                        {formatDuration(info.durationSeconds)}
                      </span>
                    ) : null}
                  </div>

                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wide ${
                          info.platform === 'tiktok'
                            ? 'bg-slate-900 text-white dark:bg-pink-600'
                            : 'bg-blue-600 text-white'
                        }`}
                      >
                        {info.platform === 'tiktok' ? 'TikTok' : 'Facebook'}
                      </span>
                      {info.author && (
                        <span className="text-xs font-medium text-slate-500 dark:text-slate-400 truncate">
                          {info.author}
                        </span>
                      )}
                    </div>
                    <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white line-clamp-2 leading-snug">
                      {info.title}
                    </h2>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Max web download size: 95 MB video · 40 MB audio
                    </p>
                  </div>
                </div>

                {/* Action Buttons */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => handleDownloadMedia('mp4', 'hd')}
                    className="flex items-center justify-center gap-2 rounded-2xl bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500 px-4 py-3 text-xs sm:text-sm font-semibold text-white shadow-xs disabled:opacity-50 transition-all active:scale-[0.99] cursor-pointer"
                  >
                    {busyAction === 'mp4-hd' ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>Preparing HD MP4…</span>
                      </>
                    ) : (
                      <>
                        <Video className="h-4 w-4" />
                        <span>
                          {info.platform === 'tiktok' ? 'Download Video (HD · No Watermark)' : 'Download Video (HD MP4)'}
                        </span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => handleDownloadMedia('mp3', 'hd')}
                    className="flex items-center justify-center gap-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 px-4 py-3 text-xs sm:text-sm font-semibold text-slate-800 dark:text-slate-100 disabled:opacity-50 transition-all active:scale-[0.99] cursor-pointer"
                  >
                    {busyAction === 'mp3' ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>Extracting MP3…</span>
                      </>
                    ) : (
                      <>
                        <Music className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                        <span>Download Audio Only (MP3)</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => handleDownloadMedia('mp4', 'sd')}
                    className="flex items-center justify-center gap-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 px-4 py-3 text-xs sm:text-sm font-medium text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-all active:scale-[0.99] cursor-pointer"
                  >
                    {busyAction === 'mp4-sd' ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>Preparing Compact MP4…</span>
                      </>
                    ) : (
                      <>
                        <Download className="h-4 w-4 text-slate-500" />
                        <span>Compact MP4 (SD · Smaller Size)</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={handleTranscribeDirect}
                    className="flex items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-indigo-600 to-blue-600 hover:from-indigo-500 hover:to-blue-500 px-4 py-3 text-xs sm:text-sm font-semibold text-white shadow-sm disabled:opacity-50 transition-all active:scale-[0.99] cursor-pointer"
                  >
                    {busyAction === 'transcribe' ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>Extracting &amp; Transcribing…</span>
                      </>
                    ) : (
                      <>
                        <Mic className="h-4 w-4" />
                        <span>Transcribe Directly (Khmer / EN)</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* Quick action shortcut even before fetching info */}
            {!info && detectedPlatform && !fetchingInfo && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-blue-200/70 dark:border-blue-900/60 bg-blue-50/50 dark:bg-blue-950/30 px-4 py-3">
                <span className="text-xs text-slate-600 dark:text-slate-300">
                  Want to skip preview and transcribe this {detectedPlatform === 'tiktok' ? 'TikTok' : 'Facebook'} video right away?
                </span>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handleTranscribeDirect}
                  className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 hover:bg-indigo-500 px-3.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer"
                >
                  {busyAction === 'transcribe' ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>Transcribing…</span>
                    </>
                  ) : (
                    <>
                      <Mic className="h-3.5 w-3.5" />
                      <span>Transcribe Now</span>
                    </>
                  )}
                </button>
              </div>
            )}

            {/* 1-Click Transcript Output Card */}
            {transcriptResult && (
              <div className="rounded-2xl border border-indigo-200/80 dark:border-indigo-900/70 bg-white dark:bg-slate-900/80 p-4 sm:p-5 space-y-3 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                      Transcript Ready
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {transcriptResult.language} · {transcriptResult.wordCount} words · {formatDuration(transcriptResult.duration)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleCopyTranscript}
                      className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      {copiedTranscript ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                      <span>{copiedTranscript ? 'Copied' : 'Copy Text'}</span>
                    </button>
                    <Link
                      href={`/transcribe/${encodeURIComponent(transcriptResult.slug)}`}
                      className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 hover:bg-indigo-500 px-3.5 py-1.5 text-xs font-semibold text-white"
                    >
                      <span>Open in Editor</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                  </div>
                </div>
                <div className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-xl bg-slate-50 dark:bg-slate-950/60 p-3.5 text-sm leading-relaxed text-slate-800 dark:text-slate-200">
                  {transcriptResult.text}
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* Telegram Tip Banner */}
      <div className="flex items-start gap-3 rounded-2xl border border-slate-200/70 dark:border-slate-800 bg-white/70 dark:bg-slate-900/50 p-4 text-xs sm:text-sm text-slate-600 dark:text-slate-300">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-sky-100 dark:bg-sky-950/70 text-sky-600 dark:text-sky-400">
          <Send className="h-4 w-4" />
        </div>
        <div className="space-y-0.5">
          <p className="font-semibold text-slate-900 dark:text-white">Works inside Telegram too</p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Paste any public TikTok or Facebook link directly into the Signal Telegram Bot to get 1-tap buttons for <strong>MP4 Video</strong>, <strong>MP3 Audio</strong>, or <strong>AI Transcription</strong>.
          </p>
        </div>
      </div>
    </main>
  )
}

export default function DownloadPage() {
  return (
    <Suspense
      fallback={
        <main className="mx-auto max-w-3xl px-4 py-14 flex items-center justify-center text-sm text-slate-500 gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading video downloader…</span>
        </main>
      }
    >
      <DownloaderContent />
    </Suspense>
  )
}
