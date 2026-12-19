'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useSession } from 'next-auth/react'
import { useDropzone, type FileRejection } from 'react-dropzone'
import HeroSoundwaveVisualizer from '@/components/hero/HeroSoundwaveVisualizer'
import { useTranscriptStore } from '@/store/transcriptStore'
import { formatUploadLimit, MAX_MEDIA_UPLOAD_BYTES, MAX_MEDIA_UPLOAD_MB } from '@/lib/uploadLimits'
import { motion } from 'framer-motion'
import {
  Sparkles,
  Globe2,
  Zap,
  ShieldCheck,
  ArrowRight,
  Bot,
  Cpu,
  FileAudio,
  Users,
  CheckCircle2,
  ChevronDown,
  Radio,
  ExternalLink,
  Play,
  Download,
  Lock,
  Headphones,
  Sliders,
  Check,
  Upload,
  History,
  AlertCircle,
  Clock,
  Layers
} from 'lucide-react'

type PublicStats = {
  live: boolean
  transcriptCount: number
  audioHours: number
  successRate: number | null
  maxUploadMb: number
  dailyFreeQuotaMinutes: number
}

function resetStudioIfFinished() {
  const { status, resetAll } = useTranscriptStore.getState()
  if (status === 'complete' || status === 'error') {
    resetAll()
  }
}

export default function Home() {
  const router = useRouter()
  const { data: session } = useSession()
  const [openFaqIdx, setOpenFaqIdx] = useState<number | null>(0)
  const [dropError, setDropError] = useState<string | null>(null)
  const [publicStats, setPublicStats] = useState<PublicStats | null>(null)

  useEffect(() => {
    let active = true
    fetch('/api/public-stats')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: PublicStats | null) => {
        if (active && data) setPublicStats(data)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  const onQuickDrop = useCallback(
    (acceptedFiles: File[]) => {
      const dropped = acceptedFiles[0]
      if (!dropped) return
      setDropError(null)
      const store = useTranscriptStore.getState()
      store.resetAll()
      store.setInputMode('upload')
      store.setFile(dropped)
      router.push('/transcribe')
    },
    [router]
  )

  const onQuickDropRejected = useCallback((rejections: FileRejection[]) => {
    const first = rejections[0]
    if (!first) return
    const limitLabel = formatUploadLimit(MAX_MEDIA_UPLOAD_MB)
    if (first.errors.some((e) => e.code === 'file-too-large')) {
      setDropError(`"${first.file.name}" exceeds the ${limitLabel} file size limit.`)
    } else if (first.errors.some((e) => e.code === 'file-invalid-type')) {
      setDropError(`"${first.file.name}" is not a supported audio or video format.`)
    } else {
      setDropError(first.errors[0]?.message || 'Could not accept that file.')
    }
  }, [])

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop: onQuickDrop,
    onDropRejected: onQuickDropRejected,
    multiple: false,
    accept: {
      'audio/*': ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac'],
      'video/*': ['.mp4', '.webm', '.mov', '.m4v', '.avi', '.mkv']
    },
    maxSize: MAX_MEDIA_UPLOAD_BYTES
  })

  const toggleFaq = (idx: number) => {
    setOpenFaqIdx(openFaqIdx === idx ? null : idx)
  }

  const maxUploadLabel = formatUploadLimit(publicStats?.maxUploadMb || MAX_MEDIA_UPLOAD_MB)
  const dailyQuotaMins = publicStats?.dailyFreeQuotaMinutes || 60
  const hasLiveVolume = Boolean(publicStats?.live && publicStats.transcriptCount >= 10)

  return (
    <div className="mx-auto w-full max-w-5xl px-4 pb-24 pt-10 sm:px-6 sm:pt-14 space-y-14 sm:space-y-20">
      {/* Hero Header */}
      <header className="mx-auto max-w-3xl text-center">
        <motion.div
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          className="mb-4 inline-flex items-center gap-2 rounded-full border border-blue-200/80 bg-white/80 dark:border-blue-900/60 dark:bg-blue-950/40 px-3.5 py-1 text-xs font-semibold text-blue-700 dark:text-blue-300 shadow-xs backdrop-blur-md"
        >
          <Sparkles className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
          <span>Khmer &amp; Multilingual Audio Intelligence</span>
        </motion.div>

        <motion.h1
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.05 }}
          className="text-4xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-5xl lg:text-6xl sm:leading-[1.12]"
        >
          Turn speech into clear,{' '}
          <span className="bg-gradient-to-r from-blue-600 via-indigo-600 to-violet-600 bg-clip-text text-transparent">
            verbatim text.
          </span>
        </motion.h1>

        <motion.p
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.1 }}
          className="mt-5 text-base sm:text-lg leading-relaxed text-slate-600 dark:text-slate-300 max-w-2xl mx-auto"
        >
          Fast transcription &amp; subtitle studio engineered for Khmer, English, and bilingual audio.
          Automatic language detection, speaker labels, inline editing, and synced exports.
        </motion.p>

        {/* Signed-in Aware Primary CTA Buttons */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.15 }}
          className="mt-8 flex flex-col sm:flex-row items-center justify-center gap-3"
        >
          <Link
            href="/transcribe"
            onClick={resetStudioIfFinished}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-blue-600 to-indigo-600 px-6 py-3.5 text-sm font-bold text-white shadow-lg hover:from-blue-700 hover:to-indigo-700 transition-all active:scale-95 cursor-pointer"
          >
            <Sparkles className="h-4 w-4" />
            {session ? 'Open Transcription Studio' : 'Start Transcribing Free'}
            <ArrowRight className="h-4 w-4" />
          </Link>

          {session ? (
            <Link
              href="/history"
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-5 py-3.5 text-sm font-semibold text-slate-800 dark:text-slate-200 shadow-xs hover:bg-slate-50 dark:hover:bg-slate-800/80 transition-all active:scale-95 cursor-pointer"
            >
              <History className="h-4 w-4 text-blue-600 dark:text-blue-400" />
              Open My History
            </Link>
          ) : (
            <Link
              href="/transcribe?demo=1"
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-5 py-3.5 text-sm font-semibold text-slate-800 dark:text-slate-200 shadow-xs hover:bg-slate-50 dark:hover:bg-slate-800/80 transition-all active:scale-95 cursor-pointer"
            >
              <Play className="h-3.5 w-3.5 fill-current text-blue-600 dark:text-blue-400" />
              Try 15s Bilingual Sample
            </Link>
          )}
        </motion.div>

        {/* Quick Drop-to-Transcribe Strip */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2 }}
          className="mt-6 mx-auto max-w-xl"
        >
          <div
            {...getRootProps()}
            className={`group flex items-center justify-center gap-3 rounded-2xl border border-dashed px-4 py-3 text-xs sm:text-sm transition-all cursor-pointer ${
              isDragActive
                ? 'border-blue-500 bg-blue-50/80 dark:bg-blue-950/40 scale-[1.01]'
                : 'border-slate-300/90 dark:border-slate-700/80 bg-white/75 dark:bg-slate-900/60 hover:border-blue-500/70 hover:bg-blue-50/30 dark:hover:bg-blue-950/20'
            }`}
          >
            <input {...getInputProps()} />
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-blue-50 dark:bg-blue-950/70 text-blue-600 dark:text-blue-400">
              <Upload className="h-4 w-4" />
            </span>
            <span className="text-left text-slate-600 dark:text-slate-300">
              {isDragActive ? (
                <strong className="text-blue-600 dark:text-blue-400">Drop file to open directly in Studio…</strong>
              ) : (
                <>
                  <strong className="text-slate-900 dark:text-white">Quick upload:</strong> drop an MP3, WAV, M4A, or MP4 (up to {maxUploadLabel}) or{' '}
                  <span className="font-semibold text-blue-600 dark:text-blue-400 group-hover:underline">browse</span>
                </>
              )}
            </span>
          </div>
          {dropError && (
            <p role="alert" className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-rose-600 dark:text-rose-400">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{dropError}</span>
            </p>
          )}
        </motion.div>

        {/* Feature Badges */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.25 }}
          className="mt-5 flex flex-wrap items-center justify-center gap-2 sm:gap-3 text-xs font-medium text-slate-600 dark:text-slate-300"
        >
          <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100/90 dark:bg-slate-900/90 px-3 py-1 ring-1 ring-slate-200/60 dark:ring-slate-800 shadow-2xs">
            <Globe2 className="h-3.5 w-3.5 text-blue-500" /> Khmer &amp; English Native
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100/90 dark:bg-slate-900/90 px-3 py-1 ring-1 ring-slate-200/60 dark:ring-slate-800 shadow-2xs">
            <Zap className="h-3.5 w-3.5 text-amber-500" /> Up to {maxUploadLabel} Direct Upload
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100/90 dark:bg-slate-900/90 px-3 py-1 ring-1 ring-slate-200/60 dark:ring-slate-800 shadow-2xs">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" /> Tracker-Free &amp; Private
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100/90 dark:bg-slate-900/90 px-3 py-1 ring-1 ring-slate-200/60 dark:ring-slate-800 shadow-2xs">
            <Bot className="h-3.5 w-3.5 text-indigo-500" /> Telegram Companion
          </span>
        </motion.div>
      </header>

      {/* Interactive Hero Live Soundwave & Karaoke Captions Visualizer */}
      <section className="w-full">
        <HeroSoundwaveVisualizer />
      </section>

      {/* Real Platform Metrics & Capacity Bar */}
      <section aria-label="Platform metrics" className="space-y-3 content-visibility-auto">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-4">
          <div className="apple-glass rounded-2xl p-4 sm:p-5 text-center transition-all hover:scale-[1.02]">
            <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-950 dark:text-white tabular-nums">
              {hasLiveVolume ? `${publicStats!.transcriptCount.toLocaleString()}` : '6 Formats'}
            </div>
            <div className="mt-1 text-xs font-semibold text-slate-500 dark:text-slate-400">
              {hasLiveVolume ? 'Transcripts Completed' : 'Ready-to-Use Exports'}
            </div>
            <div className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="h-3 w-3" /> {hasLiveVolume ? 'Live DB Counter' : 'TXT · MD · SRT · VTT · JSON'}
            </div>
          </div>

          <div className="apple-glass rounded-2xl p-4 sm:p-5 text-center transition-all hover:scale-[1.02]">
            <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-950 dark:text-white tabular-nums">
              {hasLiveVolume ? `${publicStats!.audioHours.toLocaleString()}h+` : '50+'}
            </div>
            <div className="mt-1 text-xs font-semibold text-slate-500 dark:text-slate-400">
              {hasLiveVolume ? 'Audio Hours Processed' : 'Supported Languages'}
            </div>
            <div className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 dark:text-blue-400">
              <Clock className="h-3 w-3" /> Khmer &amp; Bilingual Focus
            </div>
          </div>

          <div className="apple-glass rounded-2xl p-4 sm:p-5 text-center transition-all hover:scale-[1.02]">
            <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-950 dark:text-white tabular-nums">
              {hasLiveVolume && publicStats?.successRate !== null ? `${publicStats!.successRate}%` : '30 Files'}
            </div>
            <div className="mt-1 text-xs font-semibold text-slate-500 dark:text-slate-400">
              {hasLiveVolume && publicStats?.successRate !== null ? 'Recorded Success Rate' : 'Parallel Batch Queue'}
            </div>
            <div className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400">
              <Radio className="h-3 w-3" /> Multi-Key Auto Failover
            </div>
          </div>

          <div className="apple-glass rounded-2xl p-4 sm:p-5 text-center transition-all hover:scale-[1.02]">
            <div className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-950 dark:text-white tabular-nums">
              {maxUploadLabel}
            </div>
            <div className="mt-1 text-xs font-semibold text-slate-500 dark:text-slate-400">
              Max Upload Capacity
            </div>
            <div className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-purple-600 dark:text-purple-400">
              <Zap className="h-3 w-3" /> Direct Browser Upload
            </div>
          </div>
        </div>
      </section>

      {/* How It Works (3-Step Visual Workflow) */}
      <section id="how-it-works" className="scroll-mt-20 content-visibility-auto">
        <div className="text-center max-w-xl mx-auto mb-10">
          <span className="rounded-full bg-blue-100 dark:bg-blue-950/60 px-3 py-1 text-xs font-semibold text-blue-700 dark:text-blue-300 ring-1 ring-blue-500/20">
            Seamless Workflow
          </span>
          <h2 className="mt-3 text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 dark:text-white">
            From raw audio to finished transcript in three steps
          </h2>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
            Engineered for creators, students, journalists, and teams in Cambodia and worldwide.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {/* Step 1 */}
          <div className="apple-glass rounded-3xl p-6 relative flex flex-col justify-between group hover:border-blue-500/30 transition-all">
            <div>
              <div className="flex items-center justify-between mb-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-blue-500/10 text-blue-600 dark:text-blue-400 font-bold text-sm">
                  01
                </span>
                <FileAudio className="h-5 w-5 text-slate-400 group-hover:text-blue-500 transition-colors" />
              </div>
              <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                Drop Single or Batch Media
              </h3>
              <p className="mt-2 text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                Upload MP3, WAV, MP4, M4A, MOV, or MKV files up to {maxUploadLabel} — one clip at a time or in parallel batch queues with custom vocabulary hints.
              </p>
            </div>
            <div className="mt-6 pt-4 border-t border-slate-200/60 dark:border-slate-800 flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
              <span>All major codecs supported</span>
              <Link
                href="/transcribe"
                onClick={resetStudioIfFinished}
                className="text-blue-600 dark:text-blue-400 font-semibold hover:underline"
              >
                Open Studio →
              </Link>
            </div>
          </div>

          {/* Step 2 */}
          <div className="apple-glass rounded-3xl p-6 relative flex flex-col justify-between group hover:border-indigo-500/30 transition-all">
            <div>
              <div className="flex items-center justify-between mb-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 font-bold text-sm">
                  02
                </span>
                <Cpu className="h-5 w-5 text-slate-400 group-hover:text-indigo-500 transition-colors" />
              </div>
              <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                Audio Extraction &amp; AI Decoding
              </h3>
              <p className="mt-2 text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                Video tracks are automatically stripped into compact speech audio and routed across a multi-key Gemini AI fleet with Khmer spacing normalization and speaker labels.
              </p>
            </div>
            <div className="mt-6 pt-4 border-t border-slate-200/60 dark:border-slate-800 flex items-center text-[11px] font-medium text-slate-500 dark:text-slate-400">
              <span>Gemini AI self-healing fleet</span>
            </div>
          </div>

          {/* Step 3 */}
          <div className="apple-glass rounded-3xl p-6 relative flex flex-col justify-between group hover:border-emerald-500/30 transition-all">
            <div>
              <div className="flex items-center justify-between mb-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-bold text-sm">
                  03
                </span>
                <Download className="h-5 w-5 text-slate-400 group-hover:text-emerald-500 transition-colors" />
              </div>
              <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                Review, Edit &amp; Export
              </h3>
              <p className="mt-2 text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                Listen with synced audio scrubbing, fix words inline with Find &amp; Replace, and export .TXT, .MD, .SRT, .VTT, or .JSON — all saved in Cloud History.
              </p>
            </div>
            <div className="mt-6 pt-4 border-t border-slate-200/60 dark:border-slate-800 flex items-center text-[11px] font-medium text-slate-500 dark:text-slate-400">
              <span>6 export formats + Cloud History</span>
            </div>
          </div>
        </div>
      </section>

      {/* Feature Bento Grid */}
      <section id="features" className="scroll-mt-20 content-visibility-auto">
        <div className="text-center max-w-xl mx-auto mb-10">
          <span className="rounded-full bg-indigo-100 dark:bg-indigo-950/60 px-3 py-1 text-xs font-semibold text-indigo-700 dark:text-indigo-300 ring-1 ring-indigo-500/20">
            Engineered for Precision
          </span>
          <h2 className="mt-3 text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 dark:text-white">
            Built for real Khmer &amp; bilingual media
          </h2>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
            Practical tools designed around how creators and teams actually transcribe, edit, and export audio.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          {/* Bento Item 1: Bilingual Engine */}
          <div className="apple-glass rounded-3xl p-7 md:col-span-2 relative overflow-hidden flex flex-col justify-between group">
            <div className="relative z-10">
              <div className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 dark:bg-blue-950/60 px-3 py-1 text-xs font-semibold text-blue-700 dark:text-blue-300 ring-1 ring-blue-500/20 mb-3">
                <Globe2 className="h-3.5 w-3.5" />
                Khmer Script + Code-Switching
              </div>
              <h3 className="text-xl sm:text-2xl font-bold text-slate-950 dark:text-white">
                Bilingual Khmer &amp; English Recognition
              </h3>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 max-w-xl leading-relaxed">
                Tuned for natural Khmer script (អក្សរខ្មែរ), subscript consonants (ជើងអក្សរ), phrase-level spacing, and mixed Khmer-English speech — plus custom vocabulary hints for names and niche terms.
              </p>

              {/* Sample Visual Snippet */}
              <div className="mt-5 rounded-2xl bg-white/70 dark:bg-slate-900/70 p-4 ring-1 ring-slate-200/80 dark:ring-slate-800 backdrop-blur-xs text-xs text-slate-800 dark:text-slate-200 space-y-1.5">
                <div className="flex items-center gap-2 text-slate-400 text-[11px] font-mono">
                  <span className="text-emerald-500 font-semibold">[00:03.20]</span> Speaker 1:
                </div>
                <div className="text-slate-900 dark:text-slate-100 text-sm khmer-reading">
                  « សួស្តីបងប្អូនទាំងអស់គ្នា! ថ្ងៃនេះយើងនឹងមក share ពី technique ក្នុងការ transcribe audio ឱ្យបានច្បាស់លាស់។ »
                </div>
              </div>
            </div>
            <div className="mt-6 flex items-center gap-2 text-xs font-medium text-blue-600 dark:text-blue-400">
              <Check className="h-4 w-4" /> Noto Sans Khmer typography &amp; phrase spacing
            </div>
          </div>

          {/* Bento Item 2: Multi-Key Gemini Fleet */}
          <div className="apple-glass rounded-3xl p-7 relative overflow-hidden flex flex-col justify-between group">
            <div>
              <div className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 dark:bg-amber-950/60 px-3 py-1 text-xs font-semibold text-amber-700 dark:text-amber-300 ring-1 ring-amber-500/20 mb-3">
                <Radio className="h-3.5 w-3.5" />
                High Availability
              </div>
              <h3 className="text-xl font-bold text-slate-950 dark:text-white">
                Multi-Key Self-Healing Fleet
              </h3>
              <p className="mt-2 text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Adaptive router distributes batch jobs across rotating Gemini API keys and automatically fails over between models when rate limits or traffic spikes occur.
              </p>
            </div>
            <div className="mt-6 rounded-xl bg-slate-100/80 dark:bg-slate-900/80 p-3 ring-1 ring-slate-200/70 dark:ring-slate-800 text-[11px] font-mono text-slate-600 dark:text-slate-300 flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-emerald-500" />
                Auto-Failover Router
              </span>
              <span className="text-emerald-600 dark:text-emerald-400 font-semibold">Active</span>
            </div>
          </div>

          {/* Bento Item 3: Speaker Diarization */}
          <div className="apple-glass rounded-3xl p-7 relative overflow-hidden flex flex-col justify-between group">
            <div>
              <div className="inline-flex items-center gap-1.5 rounded-full bg-purple-50 dark:bg-purple-950/60 px-3 py-1 text-xs font-semibold text-purple-700 dark:text-purple-300 ring-1 ring-purple-500/20 mb-3">
                <Users className="h-3.5 w-3.5" />
                Diarization
              </div>
              <h3 className="text-xl font-bold text-slate-950 dark:text-white">
                Speaker Identification
              </h3>
              <p className="mt-2 text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Separates multi-speaker interviews and meetings with color-coded speaker badges and clickable timestamps.
              </p>
            </div>
            <div className="mt-4 flex flex-wrap gap-1.5">
              <span className="rounded-full bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200/80 dark:border-indigo-800 px-2.5 py-0.5 text-[11px] font-semibold">
                Speaker 1
              </span>
              <span className="rounded-full bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200/80 dark:border-emerald-800 px-2.5 py-0.5 text-[11px] font-semibold">
                Speaker 2
              </span>
              <span className="rounded-full bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200/80 dark:border-amber-800 px-2.5 py-0.5 text-[11px] font-semibold">
                Host
              </span>
            </div>
          </div>

          {/* Bento Item 4: Smart Audio Extraction */}
          <div className="apple-glass rounded-3xl p-7 relative overflow-hidden flex flex-col justify-between group">
            <div>
              <div className="inline-flex items-center gap-1.5 rounded-full bg-rose-50 dark:bg-rose-950/60 px-3 py-1 text-xs font-semibold text-rose-700 dark:text-rose-300 ring-1 ring-rose-500/20 mb-3">
                <Sliders className="h-3.5 w-3.5" />
                Fast Media Pipeline
              </div>
              <h3 className="text-xl font-bold text-slate-950 dark:text-white">
                Smart Audio Extraction
              </h3>
              <p className="mt-2 text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Automatically strips heavy video tracks into compact mono speech audio before uploading — cutting upload size up to 10–20× for faster results.
              </p>
            </div>
            <div className="mt-6 flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
              <Headphones className="h-4 w-4 text-rose-500" />
              <span>Resumable uploads up to {maxUploadLabel}</span>
            </div>
          </div>

          {/* Bento Item 5: Private & Tracker-Free */}
          <div className="apple-glass rounded-3xl p-7 relative overflow-hidden flex flex-col justify-between group">
            <div>
              <div className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-3 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-300 ring-1 ring-emerald-500/20 mb-3">
                <Lock className="h-3.5 w-3.5" />
                Private by Design
              </div>
              <h3 className="text-xl font-bold text-slate-950 dark:text-white">
                Tracker-Free &amp; Account-Scoped
              </h3>
              <p className="mt-2 text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Zero ad trackers or marketing cookies. Saved transcripts and audio links stay private to your signed-in account.
              </p>
            </div>
            <div className="mt-6 flex items-center gap-2 text-xs font-medium text-emerald-600 dark:text-emerald-400">
              <ShieldCheck className="h-4 w-4" />
              <span>Private account storage</span>
            </div>
          </div>
        </div>
      </section>

      {/* Clear Tier & Usage Limits Comparison */}
      <section id="limits" className="scroll-mt-20 content-visibility-auto">
        <div className="text-center max-w-xl mx-auto mb-10">
          <span className="rounded-full bg-emerald-100 dark:bg-emerald-950/60 px-3 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-300 ring-1 ring-emerald-500/20">
            Transparent Limits
          </span>
          <h2 className="mt-3 text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 dark:text-white">
            Start free — upgrade your workflow with sign-in
          </h2>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
            No credit card required. Choose how you want to transcribe on web or mobile.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          {/* Tier 1: Guest */}
          <div className="apple-glass rounded-3xl p-6 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-slate-950 dark:text-white">Free Guest</h3>
                <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  No Sign-In
                </span>
              </div>
              <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                Try Signal immediately in your browser.
              </p>
              <ul className="mt-5 space-y-2.5 text-xs text-slate-700 dark:text-slate-300">
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-emerald-500 shrink-0" /> Up to 3 single files free</li>
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-emerald-500 shrink-0" /> Instant 15s bilingual demo sample</li>
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-emerald-500 shrink-0" /> Up to {maxUploadLabel} per upload</li>
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-emerald-500 shrink-0" /> Copy &amp; export all 6 formats</li>
              </ul>
            </div>
            <Link
              href="/transcribe"
              onClick={resetStudioIfFinished}
              className="mt-6 w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 py-2.5 text-xs font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
            >
              Try as Guest
            </Link>
          </div>

          {/* Tier 2: Free Account */}
          <div className="apple-glass rounded-3xl p-6 flex flex-col justify-between ring-2 ring-blue-500/30 dark:ring-blue-500/40 relative">
            <div>
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-slate-950 dark:text-white">Free Account</h3>
                <span className="rounded-full bg-blue-50 dark:bg-blue-950/70 px-2.5 py-0.5 text-[11px] font-semibold text-blue-700 dark:text-blue-300">
                  Recommended
                </span>
              </div>
              <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                Sign in with Google or email for full studio power.
              </p>
              <ul className="mt-5 space-y-2.5 text-xs text-slate-700 dark:text-slate-300">
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-blue-500 shrink-0" /> {dailyQuotaMins} mins/day free quota (resets midnight ICT)</li>
                <li className="flex items-center gap-2"><Layers className="h-3.5 w-3.5 text-blue-500 shrink-0" /> Parallel Batch Queue (up to 30 files)</li>
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-blue-500 shrink-0" /> Permanent Cloud History &amp; inline editing</li>
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-blue-500 shrink-0" /> Bulk export &amp; auto-synced Telegram transcripts</li>
              </ul>
            </div>
            <Link
              href={session ? '/transcribe' : '/login'}
              onClick={session ? resetStudioIfFinished : undefined}
              className="mt-6 w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 py-2.5 text-xs font-bold text-white shadow-xs transition-colors"
            >
              {session ? 'Open Studio' : 'Sign In Free'}
            </Link>
          </div>

          {/* Tier 3: Telegram Bot */}
          <div className="apple-glass rounded-3xl p-6 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-slate-950 dark:text-white">Telegram Bot</h3>
                <span className="rounded-full bg-sky-50 dark:bg-sky-950/70 px-2.5 py-0.5 text-[11px] font-semibold text-sky-700 dark:text-sky-300">
                  Mobile
                </span>
              </div>
              <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                Forward media straight from your phone chat.
              </p>
              <ul className="mt-5 space-y-2.5 text-xs text-slate-700 dark:text-slate-300">
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-sky-500 shrink-0" /> Voice notes, MP3 &amp; MP4 up to 20 MB</li>
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-sky-500 shrink-0" /> Clean copy-ready blockquote replies</li>
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-sky-500 shrink-0" /> Replies directly to each dropped file</li>
                <li className="flex items-center gap-2"><Check className="h-3.5 w-3.5 text-sky-500 shrink-0" /> Auto-synced to Web History for editing</li>
              </ul>
            </div>
            <a
              href="https://t.me/transcript_signal_bot"
              target="_blank"
              rel="noopener noreferrer"
              className="mt-6 w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 py-2.5 text-xs font-bold text-white transition-colors"
            >
              <Bot className="h-3.5 w-3.5 text-sky-400" />
              Open @transcript_signal_bot
            </a>
          </div>
        </div>
      </section>

      {/* Telegram Bot Showcase */}
      <section id="telegram-bot" className="scroll-mt-20 content-visibility-auto">
        <div className="relative overflow-hidden rounded-3xl border border-indigo-200/70 dark:border-indigo-900/60 bg-gradient-to-br from-indigo-900/90 via-slate-900 to-slate-950 p-8 sm:p-12 text-white shadow-xl">
          <div className="absolute top-0 right-0 -mr-16 -mt-16 w-80 h-80 rounded-full bg-blue-500/10 blur-xl pointer-events-none" />
          <div className="absolute bottom-0 left-0 -ml-16 -mb-16 w-80 h-80 rounded-full bg-violet-500/10 blur-xl pointer-events-none" />

          <div className="relative z-10 grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
            <div className="lg:col-span-7 space-y-4">
              <div className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3.5 py-1 text-xs font-semibold text-blue-200 backdrop-blur-md">
                <Bot className="h-4 w-4 text-blue-300" />
                <span>Mobile Companion Bot</span>
              </div>

              <h2 className="text-2xl sm:text-3xl lg:text-4xl font-bold tracking-tight text-white leading-tight">
                Transcribe voice notes on the fly with Telegram
              </h2>

              <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
                On your phone? Forward voice messages, audio tracks, or video clips to{' '}
                <strong className="text-white">@transcript_signal_bot</strong>.
                Each result replies directly to its source file in a clean copy-ready blockquote and syncs automatically to your Web History for .TXT, .MD, .SRT, .VTT, and .JSON export.
              </p>

              <div className="pt-2 flex flex-wrap items-center gap-4">
                <a
                  href="https://t.me/transcript_signal_bot"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 rounded-2xl bg-white px-5 py-3 text-sm font-bold text-slate-950 shadow-md hover:bg-slate-100 transition-all active:scale-95 cursor-pointer"
                >
                  <Bot className="h-4 w-4 text-blue-600" />
                  Open @transcript_signal_bot
                  <ExternalLink className="h-3.5 w-3.5 text-slate-500" />
                </a>

                <Link
                  href="/transcribe"
                  onClick={resetStudioIfFinished}
                  className="inline-flex items-center gap-2 rounded-2xl bg-white/10 hover:bg-white/15 px-5 py-3 text-sm font-semibold text-white transition-all backdrop-blur-md cursor-pointer"
                >
                  Open Web Studio
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </div>

              <div className="pt-4 flex flex-wrap items-center gap-4 text-xs text-slate-400">
                <span className="flex items-center gap-1.5">
                  <Check className="h-3.5 w-3.5 text-emerald-400" /> Direct media up to 20 MB
                </span>
                <span className="flex items-center gap-1.5">
                  <Check className="h-3.5 w-3.5 text-emerald-400" /> Auto-sync to Web History
                </span>
                <span className="flex items-center gap-1.5">
                  <Check className="h-3.5 w-3.5 text-emerald-400" /> 1-tap Web Upload for larger files
                </span>
              </div>
            </div>

            {/* Authentic Telegram Reply-Threaded Blockquote Mockup */}
            <div className="lg:col-span-5">
              <div className="rounded-2xl border border-white/10 bg-slate-900/90 p-5 shadow-2xl backdrop-blur-md space-y-3 font-sans text-xs">
                <div className="flex items-center gap-2.5 pb-3 border-b border-white/10">
                  <div className="h-8 w-8 rounded-full bg-blue-500 flex items-center justify-center font-bold text-white text-xs">
                    ST
                  </div>
                  <div>
                    <div className="font-semibold text-white flex items-center gap-1.5">
                      Signal Transcript Bot
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                    </div>
                    <div className="text-[10px] text-slate-400">@transcript_signal_bot · bot</div>
                  </div>
                </div>

                {/* User Message */}
                <div className="flex justify-end">
                  <div className="rounded-2xl rounded-tr-xs bg-blue-600 px-3.5 py-2 text-white max-w-[85%]">
                    <div className="flex items-center gap-2 text-[11px] font-medium">
                      <FileAudio className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">Voice_Message_04.ogg (1:14)</span>
                    </div>
                  </div>
                </div>

                {/* Bot Reply with Quoted Source & Clean Blockquote */}
                <div className="flex justify-start">
                  <div className="rounded-2xl rounded-tl-xs bg-slate-800/90 border border-white/10 p-3 text-slate-200 max-w-[94%] space-y-2">
                    <div className="border-l-2 border-sky-400 pl-2 text-[10px] text-slate-400">
                      <div className="font-semibold text-sky-300">Reply to Voice_Message_04.ogg</div>
                    </div>
                    <blockquote className="rounded-lg border-l-2 border-blue-400 bg-slate-900/70 px-2.5 py-2 text-[11px] text-slate-100 khmer-reading">
                      អរគុណសម្រាប់ការទាក់ទងមក! Welcome to the meeting. We are reviewing the quarterly report today.
                    </blockquote>
                  </div>
                </div>

                {/* Batch Complete Confirmation */}
                <div className="flex justify-start">
                  <div className="rounded-2xl bg-slate-800/70 border border-white/10 px-3 py-1.5 text-[11px] text-emerald-300 font-medium">
                    ✅ Transcription complete! Synced to Web History.
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Interactive FAQ Accordion */}
      <section id="faq" className="scroll-mt-20 content-visibility-auto">
        <div className="text-center max-w-xl mx-auto mb-10">
          <span className="rounded-full bg-slate-200 dark:bg-slate-800 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 ring-1 ring-slate-300 dark:ring-slate-700">
            Frequently Asked Questions
          </span>
          <h2 className="mt-3 text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 dark:text-white">
            Everything you need to know
          </h2>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
            Clear answers about Khmer accuracy, free quotas, privacy, and file compatibility.
          </p>
        </div>

        <div className="max-w-3xl mx-auto space-y-3">
          {[
            {
              q: 'How does Khmer script transcription work?',
              a: 'Signal uses Gemini multimodal speech models paired with Khmer phrase-spacing normalization and optional custom vocabulary hints (for book titles, names, and technical terms). You can also lock language to Khmer in Advanced Options and fix any word across the whole file with inline Find & Replace.'
            },
            {
              q: 'Can I transcribe files for free without creating an account?',
              a: `Yes! Visitors can transcribe up to 3 files or try the 15-second bilingual sample with no sign-in. Sign in free with Google or email to get ${dailyQuotaMins} minutes/day, parallel Batch Queue (up to 30 files), persistent Cloud History, and Telegram sync.`
            },
            {
              q: 'What media formats and file sizes are supported?',
              a: `We support MP3, WAV, MP4, M4A, AAC, FLAC, OGG, WebM, MOV, AVI, and MKV. On the Web Studio you can upload files up to ${maxUploadLabel} directly from your browser. In Telegram, direct bot uploads support up to 20 MB (with a 1-tap button to upload larger files on the web).`
            },
            {
              q: 'Do you use tracking cookies or share my transcripts?',
              a: 'No. We only use strictly necessary signed session cookies for authentication — zero ad trackers and zero marketing cookies. Saved transcripts in your Cloud History are private to your account.'
            },
            {
              q: 'How does the Telegram bot companion work?',
              a: 'Open @transcript_signal_bot in Telegram, tap Start, and forward any voice note, audio file, or video clip. The bot replies directly to each media message with clean, copy-ready paragraphs and automatically saves everything to your Web History for editing and .TXT/.MD/.SRT/.VTT/.JSON export.'
            }
          ].map((item, idx) => (
            <div
              key={idx}
              className="apple-glass rounded-2xl overflow-hidden transition-all duration-200"
            >
              <button
                type="button"
                onClick={() => toggleFaq(idx)}
                className="w-full flex items-center justify-between p-5 text-left text-sm sm:text-base font-semibold text-slate-900 dark:text-white hover:text-blue-600 dark:hover:text-blue-400 transition-colors cursor-pointer"
              >
                <span>{item.q}</span>
                <ChevronDown
                  className={`h-4 w-4 shrink-0 text-slate-400 transition-transform duration-200 ${
                    openFaqIdx === idx ? 'rotate-180 text-blue-600 dark:text-blue-400' : ''
                  }`}
                />
              </button>
              {openFaqIdx === idx && (
                <div className="px-5 pb-5 text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed border-t border-slate-200/50 dark:border-slate-800 pt-3">
                  {item.a}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Bottom Conversion CTA */}
      <section className="relative overflow-hidden rounded-3xl border border-blue-200/60 dark:border-blue-900/40 bg-gradient-to-r from-blue-600 via-indigo-600 to-violet-600 p-8 sm:p-12 text-white text-center shadow-lg">
        <div className="max-w-2xl mx-auto space-y-4">
          <div className="inline-flex items-center gap-2 rounded-full bg-white/20 px-3.5 py-1 text-xs font-semibold text-white backdrop-blur-md">
            <Sparkles className="h-3.5 w-3.5" />
            <span>Ready when you are</span>
          </div>

          <h2 className="text-2xl sm:text-3xl lg:text-4xl font-extrabold tracking-tight text-white">
            Start transcribing with clear Khmer &amp; English output
          </h2>

          <p className="text-sm sm:text-base text-blue-100 max-w-xl mx-auto leading-relaxed">
            Try 3 files free without signing in, or sign in free for {dailyQuotaMins} mins/day, batch uploads, and Cloud History.
          </p>

          <div className="pt-2 flex flex-col sm:flex-row items-center justify-center gap-3">
            <Link
              href="/transcribe"
              onClick={resetStudioIfFinished}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-2xl bg-white px-6 py-3.5 text-sm font-bold text-slate-950 shadow-md hover:bg-slate-100 transition-all active:scale-95 cursor-pointer"
            >
              {session ? 'Open Transcription Studio' : 'Start Transcribing Free'}
              <ArrowRight className="h-4 w-4 text-indigo-600" />
            </Link>

            <a
              href="https://t.me/transcript_signal_bot"
              target="_blank"
              rel="noopener noreferrer"
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-2xl bg-white/15 hover:bg-white/20 px-6 py-3.5 text-sm font-semibold text-white transition-all backdrop-blur-md cursor-pointer"
            >
              <Bot className="h-4 w-4" />
              Try Telegram Bot
            </a>
          </div>
        </div>
      </section>
    </div>
  )
}
