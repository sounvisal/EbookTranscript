'use client'

import { useCallback, useState } from 'react'
import { useDropzone, type FileRejection } from 'react-dropzone'
import { FileAudio, AlertCircle, Sparkles, X, Music, Film, CheckCircle2, RefreshCw } from 'lucide-react'
import { useTranscriptStore } from '@/store/transcriptStore'
import { motion, AnimatePresence } from 'framer-motion'
import { formatFileSize, formatUploadLimit, MAX_MEDIA_UPLOAD_BYTES, MAX_MEDIA_UPLOAD_MB } from '@/lib/uploadLimits'
import { getMediaBlob, saveMediaBlob } from '@/lib/mediaStorage'
import { getTranscriptionRecovery, transcribeWithProgress, transcriptionRetryLabel, type TranscriptionRecovery } from '@/lib/transcribeClient'
import { updateTranscriptionActivity } from '@/lib/transcriptionActivity'
import AdvancedOptionsDrawer from './AdvancedOptionsDrawer'
import { useSession, signIn } from 'next-auth/react'
import { loadDemoSample } from '@/lib/demoSample'
import { AudioWaveformPreview } from '@/components/preview/AudioWaveformPreview'
import { VideoThumbnailPreview } from '@/components/preview/VideoThumbnailPreview'

import ReportErrorButton from '@/components/common/ReportErrorButton'

export default function MediaUploadZone() {
  const { data: session } = useSession()
  const {
    file,
    setFile,
    status,
    setStatus,
    setTranscript,
    errorMessage,
    setErrorMessage,
    transcriptionRecovery,
    advancedOptions
  } = useTranscriptStore()

  const [dropWarning, setDropWarning] = useState<string | null>(null)

  const onDrop = useCallback((acceptedFiles: File[]) => {
    if (acceptedFiles?.length) {
      setFile(acceptedFiles[0])
      setErrorMessage(null)
      setDropWarning(null)
      if (status === 'error') setStatus('idle')
    }
  }, [setErrorMessage, setFile, status, setStatus])

  const onDropRejected = useCallback((rejections: FileRejection[]) => {
    const first = rejections[0]
    if (!first) return
    const tooLarge = first.errors.some((err) => err.code === 'file-too-large')
    const badType = first.errors.some((err) => err.code === 'file-invalid-type')
    if (tooLarge) {
      setDropWarning(`"${first.file.name}" exceeds the ${formatUploadLimit(MAX_MEDIA_UPLOAD_MB)} maximum file size.`)
    } else if (badType) {
      setDropWarning(`"${first.file.name}" is not a supported audio or video format (MP3, WAV, M4A, AAC, OGG, FLAC, MP4, MOV, WEBM, MKV).`)
    } else {
      setDropWarning(first.errors[0]?.message || `Could not accept "${first.file.name}".`)
    }
  }, [])

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    onDropRejected,
    accept: {
      'audio/*': ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac'],
      'video/*': ['.mp4', '.webm', '.mov', '.m4v', '.avi', '.mkv']
    },
    maxSize: MAX_MEDIA_UPLOAD_BYTES
  })

  const submitRequest = async (file: File, recovery?: TranscriptionRecovery | null) => {
    if (!session && !recovery && typeof window !== 'undefined') {
      const guestCount = Number(localStorage.getItem('signal_guest_count') || '0')
      if (guestCount >= 3) {
        setDropWarning('You have used all 3 free guest transcriptions. Sign in free to continue with cloud history and batch uploads.')
        return
      }
    }

    const store = useTranscriptStore
    const accountId = session?.user?.id ?? null
    const isCurrent = () => store.getState().accountId === accountId && store.getState().file === file
    if (!isCurrent() || ['uploading', 'processing'].includes(store.getState().status)) return
    store.setState({ status: 'uploading', errorMessage: null, transcriptionRecovery: null, transcriptionActivity: { stage: 'preparing' } })

    try {
      // Real progress streamed from the direct-to-Gemini transcribe client.
      const data = await transcribeWithProgress(
        { file },
        (event) => {
          if (!isCurrent()) return
          const previous = store.getState().transcriptionActivity
          const activity = updateTranscriptionActivity(previous, event)
          if (activity !== previous) store.setState({ transcriptionActivity: activity })
        },
        advancedOptions,
        undefined,
        recovery
      )

      if (!isCurrent()) return
      if (data.id && accountId) {
        try {
          if (!await getMediaBlob(accountId, data.id)) await saveMediaBlob(accountId, data.id, file)
        } catch { /* The transcript is ready even if local audio storage fails. */ }
      }
      if (!isCurrent()) return
      if (!session && typeof window !== 'undefined') {
        const guestCount = Number(localStorage.getItem('signal_guest_count') || '0')
        localStorage.setItem('signal_guest_count', String(guestCount + 1))
      }
      setTranscript({
        id: data.id,
        alreadySaved: data.alreadySaved,
        text: data.text,
        segments: data.segments,
        source: data.source || file.name,
        language: data.language,
        duration: data.duration,
        cacheId: data.cacheId,
        kind: 'transcript'
      })
    } catch (error) {
      if (!isCurrent()) return
      const errorMsg = error instanceof Error ? error.message : 'Transcription failed.'
      store.setState({ errorMessage: errorMsg, status: 'error', transcriptionRecovery: getTranscriptionRecovery(error) })

      // Automatically dispatch error incident alert in background
      fetch('/api/report-error', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          errorMessage: errorMsg,
          filename: file.name,
          fileSizeBytes: file.size,
          inputType: 'file',
          userComment: 'Automated failure detection alert'
        })
      }).catch(() => {})
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {dropWarning && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/90 dark:bg-rose-950/40 px-4 py-3 text-xs sm:text-sm text-rose-800 dark:text-rose-200">
          <div className="flex items-center gap-2.5 min-w-0">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
            <span className="break-words">{dropWarning}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {!session && dropWarning.includes('free guest') && (
              <button
                type="button"
                onClick={() => signIn()}
                className="rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 cursor-pointer"
              >
                Sign in Free
              </button>
            )}
            <button
              type="button"
              onClick={() => setDropWarning(null)}
              aria-label="Dismiss warning"
              className="rounded-lg p-1 text-rose-500 hover:bg-rose-100 dark:hover:bg-rose-900/50 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {status === 'error' && file && (
        <div role="alert" className="flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 rounded-2xl border border-amber-200/80 dark:border-amber-900/60 bg-amber-50/90 dark:bg-amber-950/40 p-4 text-sm text-amber-900 dark:text-amber-200 backdrop-blur-md">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-100 dark:bg-amber-900/60 text-amber-700 dark:text-amber-300">
              <AlertCircle className="h-5 w-5" />
            </div>
            <div>
              <p className="break-all font-semibold text-slate-900 dark:text-white">{file.name}</p>
              <p className="text-xs text-slate-600 dark:text-slate-400">{errorMessage || 'Transcription failed.'}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
            <button
              type="button"
              onClick={() => submitRequest(file, transcriptionRecovery)}
              className="flex items-center gap-1.5 rounded-xl bg-amber-600 dark:bg-amber-500 px-3.5 py-2 text-xs font-bold text-white shadow-xs transition-all hover:bg-amber-700 active:scale-95 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{transcriptionRetryLabel(transcriptionRecovery)}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setFile(null)
                setStatus('idle')
                setErrorMessage(null)
              }}
              className="rounded-xl border border-slate-200/80 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
            >
              Remove file
            </button>
          </div>
        </div>
      )}

      <AnimatePresence mode="wait">
        {!file ? (
          <motion.div key="dropzone" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex flex-col gap-6">
            {/* Apple Drag & Drop Zone */}
            <div
              {...getRootProps()}
              className={`group relative flex cursor-pointer flex-col items-center justify-center rounded-3xl border-2 border-dashed p-8 text-center transition-all duration-300 sm:py-14 ${
                isDragActive
                  ? 'border-blue-500 bg-blue-50/60 dark:bg-blue-950/40 scale-[1.01]'
                  : 'border-slate-300/80 dark:border-slate-800 bg-gradient-to-b from-white/80 to-slate-50/50 dark:from-slate-900/60 dark:to-slate-950/40 hover:border-blue-500/70 hover:bg-blue-50/20 dark:hover:bg-blue-950/20 shadow-xs'
              }`}
            >
              <input {...getInputProps()} />
              <div className="relative mb-4">
                <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-b from-blue-50 to-blue-100/80 dark:from-blue-950/80 dark:to-blue-900/40 text-blue-600 dark:text-blue-400 shadow-xs ring-1 ring-blue-500/20 transition-transform duration-300 group-hover:scale-110">
                  <FileAudio className="h-7 w-7" strokeWidth={1.75} />
                </span>
                <span className="absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full bg-white dark:bg-slate-900 shadow-xs ring-1 ring-black/5 dark:ring-white/10 text-slate-500 dark:text-slate-400">
                  <Music className="h-3 w-3" />
                </span>
              </div>
              <h2 className="text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-white">
                {isDragActive ? 'Drop your audio or video file here' : 'Drop audio or video here'}
              </h2>
              <p className="mt-1.5 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
                or <span className="font-semibold text-blue-600 dark:text-blue-400 underline-offset-2 group-hover:underline">browse files</span> from your computer
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5 text-[11px] font-medium text-slate-400 dark:text-slate-500">
                <span className="rounded-md bg-slate-100/90 dark:bg-slate-800 px-2 py-0.5 text-slate-600 dark:text-slate-300">MP3</span>
                <span className="rounded-md bg-slate-100/90 dark:bg-slate-800 px-2 py-0.5 text-slate-600 dark:text-slate-300">WAV</span>
                <span className="rounded-md bg-slate-100/90 dark:bg-slate-800 px-2 py-0.5 text-slate-600 dark:text-slate-300">M4A</span>
                <span className="rounded-md bg-slate-100/90 dark:bg-slate-800 px-2 py-0.5 text-slate-600 dark:text-slate-300">MP4</span>
                <span className="rounded-md bg-slate-100/90 dark:bg-slate-800 px-2 py-0.5 text-slate-600 dark:text-slate-300">WEBM</span>
                <span className="rounded-md bg-slate-100/90 dark:bg-slate-800 px-2 py-0.5 text-slate-600 dark:text-slate-300">MOV</span>
                <span className="text-slate-400 dark:text-slate-500">· up to {formatUploadLimit(MAX_MEDIA_UPLOAD_MB)}</span>
              </div>

              {/* Instant Interactive Demo Sample Button */}
              <div className="mt-5 flex items-center justify-center">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    loadDemoSample()
                  }}
                  className="inline-flex items-center gap-2 rounded-full border border-blue-200/90 dark:border-blue-800/80 bg-white/90 dark:bg-slate-900/90 px-4 py-2 text-xs font-semibold text-blue-600 dark:text-blue-400 shadow-xs hover:bg-blue-50/80 dark:hover:bg-blue-950/60 hover:scale-[1.02] transition-all active:scale-95 cursor-pointer ring-1 ring-blue-500/10"
                >
                  <Sparkles className="h-3.5 w-3.5 text-blue-500 animate-pulse" />
                  <span>Try 15s Bilingual Sample (No sign-in)</span>
                </button>
              </div>
            </div>

            {/* Advanced Options Drawer (Custom Vocabulary, Speaker Diarization, Language) */}
            <AdvancedOptionsDrawer />
          </motion.div>
        ) : (
          <motion.div
            key="preview"
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.98 }}
            className="flex flex-col gap-5 rounded-3xl border border-blue-200/80 dark:border-blue-900/60 bg-gradient-to-b from-blue-50/50 via-white to-white dark:from-slate-900/90 dark:via-slate-900/60 dark:to-slate-950/90 p-6 sm:p-7 shadow-sm"
          >
            <div className="flex items-center justify-between gap-4 border-b border-blue-100/80 dark:border-slate-800 pb-5">
              <div className="flex min-w-0 items-center gap-4">
                <div className="flex h-13 w-13 shrink-0 items-center justify-center rounded-2xl bg-blue-600 text-white shadow-md shadow-blue-500/20">
                  {file.type.startsWith('video/') ? (
                    <Film className="h-6 w-6 text-white" />
                  ) : (
                    <FileAudio className="h-6 w-6 text-white" />
                  )}
                </div>
                <div className="min-w-0">
                  <p className="truncate text-base font-bold text-slate-950 dark:text-white" title={file.name}>
                    {file.name}
                  </p>
                  <div className="mt-1 flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <span className="rounded-md bg-white dark:bg-slate-800 px-2 py-0.5 ring-1 ring-slate-200/80 dark:ring-slate-700 font-mono text-slate-700 dark:text-slate-300">
                      {formatFileSize(file.size)}
                    </span>
                    <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-semibold">
                      <CheckCircle2 className="h-3.5 w-3.5" /> Ready for AI Analysis
                    </span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => { setFile(null); setErrorMessage(null); setStatus('idle') }}
                className="flex items-center gap-1.5 rounded-full border border-slate-200/80 dark:border-slate-700 bg-white/90 dark:bg-slate-800 px-3.5 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 transition-all hover:bg-red-50 dark:hover:bg-red-950/40 hover:border-red-200 hover:text-red-600 active:scale-95 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
                <span>Change</span>
              </button>
            </div>

            {/* Media Preview (Audio Waveform or Video Frame Thumbnail) */}
            <div className="w-full">
              {file.type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(file.name) ? (
                <AudioWaveformPreview file={file} />
              ) : file.type.startsWith('video/') || /\.(mp4|webm|mov|m4v|avi|mkv)$/i.test(file.name) ? (
                <VideoThumbnailPreview file={file} />
              ) : null}
            </div>

            {/* Advanced Options Drawer in File Preview */}
            <AdvancedOptionsDrawer defaultOpen={status === 'error'} />

            {/* Apple Primary Action Button */}
            {status !== 'error' && <button
              type="button"
              onClick={() => submitRequest(file)}
              className="apple-btn-primary flex w-full items-center justify-center gap-2.5 rounded-2xl py-4 text-base font-bold text-white transition-all cursor-pointer"
            >
              <Sparkles className="h-5 w-5 animate-pulse text-white" />
              <span className="tracking-tight text-white">Start Transcription Now</span>
            </button>}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
