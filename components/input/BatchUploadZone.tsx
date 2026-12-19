'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useDropzone, type FileRejection } from 'react-dropzone'
import { useSession } from 'next-auth/react'
import { FileAudio, AlertCircle, Check, Copy, Download, Loader2, X, PlayCircle, Layers, Sparkles, RefreshCw, ShieldCheck } from 'lucide-react'
import { motion, AnimatePresence } from 'framer-motion'
import { formatFileSize, formatUploadLimit, MAX_MEDIA_UPLOAD_BYTES, MAX_MEDIA_UPLOAD_MB } from '@/lib/uploadLimits'
import { countTranscriptWords, getPlainTranscriptText, hasKhmerScript, type TranscriptSegment } from '@/lib/transcript'
import { downloadTxt, downloadFile } from '@/lib/download'
import { getTranscriptionRecovery, transcribeWithProgress, transcriptionRetryLabel, type TranscriptionRecovery } from '@/lib/transcribeClient'
import { transcriptionStageLabels, updateTranscriptionActivity, type TranscriptionActivity } from '@/lib/transcriptionActivity'
import MediaProgress from '@/components/processing/MediaProgress'
import ReportErrorButton from '@/components/common/ReportErrorButton'
import AdvancedOptionsDrawer from './AdvancedOptionsDrawer'
import { useTranscriptStore, type BatchJob, type BatchJobStatus, type BatchTranscript } from '@/store/transcriptStore'
import { getMediaBlob, saveMediaBlob } from '@/lib/mediaStorage'

// Role-based batch limits: 30 for standard users, 100 for admins
const USER_BATCH_LIMIT = 30
const ADMIN_BATCH_LIMIT = 100
const STAGGER_MS = 200
// Default concurrent parallel worker streams (matches full 9-key Gemini fleet)
const DEFAULT_CONCURRENT_JOBS = 9

function getWorkerPresets(fleetCount: number): number[] {
  const presets = [3, 5]
  if (fleetCount >= 7) presets.push(7)
  if (fleetCount >= 1) presets.push(fleetCount)
  if (fleetCount >= 6) presets.push(12)
  if (fleetCount >= 8) presets.push(15)
  if (fleetCount >= 9) presets.push(18)
  return Array.from(new Set(presets)).sort((a, b) => a - b)
}

function createId() {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export default function BatchUploadZone() {
  const { data: session } = useSession()
  const accountId = session?.user?.id
  const isAdmin = session?.user?.role === 'admin'
  const maxBatchFiles = isAdmin ? ADMIN_BATCH_LIMIT : USER_BATCH_LIMIT

  const jobs = useTranscriptStore((state) => state.batchJobs)
  const setJobs = useTranscriptStore((state) => state.setBatchJobs)
  const [running, setRunning] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [totalFleetKeys, setTotalFleetKeys] = useState<number>(9)
  const [concurrency, setConcurrency] = useState<number>(DEFAULT_CONCURRENT_JOBS)
  const savedRef = useRef<Set<string>>(new Set(jobs.filter((j) => j.status === 'complete' && j.transcript?.alreadySaved).map((j) => j.id)))
  const batchLock = useRef(false)

  // Detect total configured keys in the Gemini Fleet on mount
  useEffect(() => {
    fetch('/api/upload-session')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.totalKeys && data.totalKeys > 0) {
          setTotalFleetKeys(data.totalKeys)
          // Default to the fleet size so each worker gets its own key
          setConcurrency((current) => (current === DEFAULT_CONCURRENT_JOBS || current < data.totalKeys ? data.totalKeys : current))
        }
      })
      .catch(() => {})
  }, [])

  const updateJob = useCallback((id: string, patch: Partial<BatchJob>) => {
    setJobs((current) => current.map((job) => (job.id === id ? { ...job, ...patch } : job)))
  }, [])

  const [dropWarning, setDropWarning] = useState<string | null>(null)

  const onDrop = useCallback((acceptedFiles: File[]) => {
    if (!acceptedFiles?.length) return
    setDropWarning(null)
    setJobs((current) => {
      const remainingSlots = maxBatchFiles - current.length
      if (remainingSlots <= 0) {
        setDropWarning(`Batch queue is full (${maxBatchFiles} files max). Remove a file or finish this batch first.`)
        return current
      }
      if (acceptedFiles.length > remainingSlots) {
        setDropWarning(`Added ${remainingSlots} of ${acceptedFiles.length} files (limit: ${maxBatchFiles} per batch).`)
      }
      const incoming = acceptedFiles.slice(0, remainingSlots).map((file) => ({
        id: createId(),
        file,
        status: 'queued' as const
      }))
      return [...current, ...incoming]
    })
  }, [maxBatchFiles])

  const onDropRejected = useCallback((rejections: FileRejection[]) => {
    if (!rejections.length) return
    const limitLabel = formatUploadLimit(MAX_MEDIA_UPLOAD_MB)
    const count = rejections.length
    const first = rejections[0]
    const tooLarge = first.errors.some((err) => err.code === 'file-too-large')
    const badType = first.errors.some((err) => err.code === 'file-invalid-type')
    if (tooLarge) {
      setDropWarning(
        count === 1
          ? `"${first.file.name}" exceeds the ${limitLabel} file size limit.`
          : `${count} files were skipped because they exceed the ${limitLabel} limit or are unsupported.`
      )
    } else if (badType) {
      setDropWarning(
        count === 1
          ? `"${first.file.name}" is not a supported audio or video format.`
          : `${count} unsupported files were skipped. Drop audio or video files (MP3, WAV, M4A, MP4, MOV, etc.).`
      )
    } else {
      setDropWarning(first.errors[0]?.message || `${count} file(s) could not be added.`)
    }
  }, [])

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    onDropRejected,
    multiple: true,
    accept: {
      'audio/*': ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac'],
      'video/*': ['.mp4', '.webm', '.mov', '.m4v', '.avi', '.mkv']
    },
    maxSize: MAX_MEDIA_UPLOAD_BYTES,
    disabled: running
  })

  const removeJob = (id: string) => {
    if (running) return
    // Revoke Object URL to prevent memory leak
    setJobs((current) => current.filter((job) => job.id !== id))
  }

  const clearAll = () => {
    if (running) return
    setJobs([])
    savedRef.current = new Set()
  }

  const saveToHistory = useCallback(async (job: BatchJob, plainText: string) => {
    if (!accountId || useTranscriptStore.getState().accountId !== accountId || savedRef.current.has(job.id)) return
    savedRef.current.add(job.id)
    try {
      const res = await fetch('/api/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: plainText,
          segments: job.transcript?.segments,
          expectedUserId: accountId,
          cacheId: job.transcript?.cacheId,
          source: 'file',
          filename: job.file.name,
          duration: job.transcript?.duration || 0,
          wordCount: countTranscriptWords(plainText),
          language: job.transcript?.language || 'auto'
        })
      })
      if (res.ok) {
        const data = await res.json().catch(() => null)
        if (data?.id && job.transcript) {
          job.transcript.id = data.id
          job.transcript.alreadySaved = true
          if (res.status === 201 || !await getMediaBlob(accountId, data.id)) {
            await saveMediaBlob(accountId, data.id, job.file).catch(() => {})
          }
        }
      }
    } catch (error) {
      console.error('Batch autosave failed:', error)
      savedRef.current.delete(job.id)
    }
  }, [accountId])

  const runJob = useCallback(
    async (job: BatchJob, workerIndex: number = 0) => {
      const assignedKeyIndex = totalFleetKeys > 0 ? workerIndex % totalFleetKeys : workerIndex
      updateJob(job.id, {
        status: 'processing',
        activity: { stage: 'preparing' },
        recovery: undefined,
        error: undefined,
        message: undefined,
        assignedKeyIndex
      })

      try {
        const advancedOptions = useTranscriptStore.getState().advancedOptions
        const data = await transcribeWithProgress(
          { file: job.file },
          (event) => {
            if (event.type === 'progress' && !event.sections) return
            setJobs(current => current.map(item => item.id !== job.id ? item : {
              ...item,
              activity: updateTranscriptionActivity(item.activity || { stage: 'preparing' }, event),
              message: event.type === 'status' ? event.message : item.message
            }))
          },
          advancedOptions,
          assignedKeyIndex,
          job.recovery
        )

        const transcript: BatchTranscript = {
          id: data.id,
          alreadySaved: data.alreadySaved,
          cacheId: data.cacheId,
          text: data.text,
          segments: data.segments,
          language: data.language,
          duration: data.duration
        }
        updateJob(job.id, { status: 'complete', transcript })

        if (transcript.id && accountId && useTranscriptStore.getState().accountId === accountId) {
          try {
            if (!await getMediaBlob(accountId, transcript.id)) await saveMediaBlob(accountId, transcript.id, job.file)
          } catch { /* A local audio storage error does not invalidate the finished transcript. */ }
        } else if (!transcript.id) {
          const plainText = getPlainTranscriptText(transcript.text || '', transcript.segments)
          await saveToHistory({ ...job, transcript }, plainText)
        }
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : 'Transcription failed'
        updateJob(job.id, {
          status: 'error',
          recovery: getTranscriptionRecovery(error),
          error: errorMsg
        })

        fetch('/api/report-error', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            errorMessage: errorMsg,
            filename: job.file.name,
            fileSizeBytes: job.file.size,
            inputType: 'batch',
            userComment: `Automated batch failure alert (Key #${assignedKeyIndex + 1})`
          })
        }).catch(() => {})
      }
    },
    [updateJob, totalFleetKeys, saveToHistory, accountId]
  )

  const runBatch = async (pending: BatchJob[]) => {
    if (!pending.length || batchLock.current) return
    batchLock.current = true
    setRunning(true)

    let cursor = 0
    const activeWorkers = Math.min(concurrency, pending.length)
    const workers = Array.from(
      { length: activeWorkers },
      async (_unused, workerIndex) => {
        await delay(workerIndex * STAGGER_MS)
        while (true) {
          const index = cursor
          cursor += 1
          if (index >= pending.length) break
          await runJob(pending[index], workerIndex)
        }
      }
    )

    try {
      await Promise.all(workers)
    } finally {
      batchLock.current = false
      setRunning(false)
    }
  }

  const handleCopy = (job: BatchJob) => {
    if (!job.transcript) return
    const plainText = getPlainTranscriptText(job.transcript.text || '', job.transcript.segments)
    navigator.clipboard.writeText(plainText)
    setCopiedId(job.id)
    setTimeout(() => setCopiedId((current) => (current === job.id ? null : current)), 2000)
  }

  const handleDownload = (job: BatchJob) => {
    if (!job.transcript) return
    const plainText = getPlainTranscriptText(job.transcript.text || '', job.transcript.segments)
    downloadTxt(plainText, job.file.name)
  }

  const handleDownloadAll = () => {
    const completed = jobs.filter((job) => job.status === 'complete' && job.transcript)
    if (!completed.length) return
    const combinedText = completed
      .map((job) => {
        const plainText = getPlainTranscriptText(job.transcript?.text || '', job.transcript?.segments)
        return `========================================\nFILE: ${job.file.name}\nLANGUAGE: ${job.transcript?.language || 'Auto'}\n========================================\n\n${plainText}\n\n`
      })
      .join('\n')
    downloadFile(
      combinedText,
      `batch_transcripts_combined_${new Date().toISOString().split('T')[0]}.txt`,
      'text/plain;charset=utf-8'
    )
  }

  const completedCount = jobs.filter((job) => job.status === 'complete').length
  const waiting = jobs.filter(job => job.status === 'queued')
  const failed = jobs.filter(job => job.status === 'error')
  const activeCount = jobs.filter(job => job.status === 'processing').length

  return (
    <div className="flex flex-col gap-6">
      {/* Apple Drag & Drop Card */}
      <div
        {...getRootProps()}
        className={`group relative flex cursor-pointer flex-col items-center justify-center rounded-3xl border-2 border-dashed p-8 text-center transition-all duration-300 sm:py-12 ${
          isDragActive
            ? 'border-purple-500 bg-purple-50/60 dark:bg-purple-950/40 scale-[1.01]'
            : 'border-slate-300/80 dark:border-slate-800 bg-gradient-to-b from-white/80 to-slate-50/50 dark:from-slate-900/60 dark:to-slate-950/40 hover:border-purple-500/70 hover:bg-purple-50/20 dark:hover:bg-purple-950/20 shadow-xs'
        } ${running ? 'pointer-events-none opacity-50' : ''}`}
      >
        <input {...getInputProps()} />
        <span className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-b from-purple-50 to-purple-100/80 dark:from-purple-950/80 dark:to-purple-900/40 text-purple-600 dark:text-purple-400 shadow-xs ring-1 ring-purple-500/20 transition-transform duration-300 group-hover:scale-110">
          <Layers className="h-7 w-7" strokeWidth={1.75} />
        </span>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <h2 className="text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-white">
            {isDragActive ? 'Drop batch files here' : `Queue up to ${maxBatchFiles} files`}
          </h2>
          {isAdmin ? (
            <span className="flex items-center gap-1 rounded-full bg-purple-100 dark:bg-purple-950/80 border border-purple-300/60 dark:border-purple-800 px-2.5 py-0.5 text-[11px] font-bold text-purple-700 dark:text-purple-300 shadow-xs">
              <ShieldCheck className="h-3 w-3" />
              <span>Admin Limit: {maxBatchFiles}</span>
            </span>
          ) : (
            <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:text-slate-400">
              Standard: {maxBatchFiles}
            </span>
          )}
        </div>
        <p className="mt-1.5 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
          Drag and drop multiple audio or video files to transcribe in parallel
        </p>
        <p className="mt-3 text-[11px] font-medium text-slate-400 dark:text-slate-500">
          Up to {formatUploadLimit(MAX_MEDIA_UPLOAD_MB)} per file · {concurrency} parallel streams
        </p>
      </div>

      {dropWarning && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border border-amber-200/80 dark:border-amber-900/60 bg-amber-50/90 dark:bg-amber-950/40 px-4 py-3 text-xs sm:text-sm text-amber-900 dark:text-amber-200">
          <div className="flex items-center gap-2.5 min-w-0">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="break-words">{dropWarning}</span>
          </div>
          <button
            type="button"
            onClick={() => setDropWarning(null)}
            aria-label="Dismiss warning"
            className="rounded-lg p-1 text-amber-600 hover:bg-amber-100 dark:hover:bg-amber-900/50 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {jobs.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-1 text-xs font-semibold text-slate-600 dark:text-slate-400">
          <div className="flex flex-wrap items-center gap-2.5">
            <span>
              {jobs.length} of {maxBatchFiles} files · {completedCount} completed
            </span>
            {failed.length > 0 && (
              <button type="button" disabled={running} onClick={() => void runBatch(failed)}
                className="rounded-lg border border-amber-300 px-2.5 py-2 text-xs font-semibold text-amber-900 disabled:opacity-50 dark:border-amber-800 dark:text-amber-300">
                Retry failed ({failed.length})
              </button>
            )}
            {completedCount > 1 && (
              <button
                type="button"
                onClick={handleDownloadAll}
                className="flex items-center gap-1.5 rounded-lg bg-purple-50 dark:bg-purple-950/60 border border-purple-200/80 dark:border-purple-800/60 px-2.5 py-1 text-[11px] font-semibold text-purple-700 dark:text-purple-300 hover:bg-purple-100 dark:hover:bg-purple-900/60 transition-colors cursor-pointer"
                title="Download all completed transcripts as a single combined file"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Download All ({completedCount})</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-slate-800/80 p-1 border border-slate-200/60 dark:border-slate-700/60 shadow-xs">
              <span className="px-2 text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1">
                <Layers className="h-3 w-3 text-purple-500" />
                <span>Workers:</span>
              </span>
              {getWorkerPresets(totalFleetKeys).map((count) => (
                <button
                  key={count}
                  type="button"
                  disabled={running}
                  onClick={() => setConcurrency(count)}
                  className={`rounded-lg px-2.5 py-0.5 text-[11px] font-bold transition-all cursor-pointer ${
                    concurrency === count
                      ? 'bg-purple-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                  title={`Run ${count} parallel worker streams simultaneously`}
                >
                  {count}x
                </button>
              ))}

              <div className="mx-1 h-3.5 w-px bg-slate-300 dark:bg-slate-700" />

              {/* Fine-tune Stepper */}
              <div className="flex items-center gap-0.5 pr-1">
                <button
                  type="button"
                  disabled={running || concurrency <= 1}
                  onClick={() => setConcurrency((c) => Math.max(1, c - 1))}
                  className="rounded-md px-1.5 py-0.5 text-[11px] font-bold text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-30 cursor-pointer"
                  title="Decrease worker count"
                >
                  -
                </button>
                <span className="min-w-[28px] text-center font-mono text-[11px] font-extrabold text-purple-600 dark:text-purple-400" title={`Current worker concurrency: ${concurrency} parallel streams`}>
                  {concurrency}w
                </span>
                <button
                  type="button"
                  disabled={running || concurrency >= 25}
                  onClick={() => setConcurrency((c) => Math.min(25, c + 1))}
                  className="rounded-md px-1.5 py-0.5 text-[11px] font-bold text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-30 cursor-pointer"
                  title="Increase worker count (up to 25 parallel streams)"
                >
                  +
                </button>
              </div>
            </div>

            <button
              onClick={clearAll}
              disabled={running}
              className="rounded-full px-3 py-1 text-xs font-medium text-slate-500 hover:bg-slate-200/60 dark:hover:bg-slate-800 hover:text-red-600 dark:hover:text-red-400 transition-colors disabled:opacity-40 cursor-pointer"
            >
              Clear all
            </button>
          </div>
        </div>
      )}

      {/* Queue items */}
      <div className={`flex flex-col gap-3 ${jobs.length > 5 ? 'max-h-[640px] overflow-y-auto pr-1' : ''}`}>
        <AnimatePresence>
          {jobs.map((job) => (
            <motion.div
              key={job.id}
              layout
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, height: 0 }}
              className="apple-glass-card rounded-2xl p-4 sm:p-5 transition-all"
            >
              <div className="flex items-center justify-between gap-4">
                <div className="flex min-w-0 items-center gap-3.5">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-purple-50 dark:bg-purple-950/60 text-purple-600 dark:text-purple-400 ring-1 ring-purple-500/10">
                    <FileAudio className="h-5 w-5" />
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-bold text-slate-900 dark:text-white" title={job.file.name}>
                      {job.file.name}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] text-slate-400 dark:text-slate-500">
                      {formatFileSize(job.file.size)}
                    </p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <StatusBadge status={job.status} label={job.status === 'processing' && job.activity ? transcriptionStageLabels[job.activity.stage] : undefined} />
                  {job.status !== 'processing' && !running && (
                    <button
                      onClick={() => removeJob(job.id)}
                      className="rounded-full p-1.5 text-slate-400 hover:bg-red-50 dark:hover:bg-red-950/50 hover:text-red-600 transition-colors cursor-pointer"
                      aria-label={`Remove ${job.file.name}`}
                      title="Remove from queue"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>

              {job.status === 'processing' && job.activity && (
                <MediaProgress activity={job.activity} fileName={job.file.name} />
              )}

              {job.status === 'processing' && job.message && (
                <p role="status" className="mt-2 text-xs text-slate-600 dark:text-slate-400">{job.message}</p>
              )}

              {job.status === 'error' && (
                <div className="mt-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 rounded-xl bg-amber-50/90 dark:bg-amber-950/40 p-3 text-xs text-amber-900 dark:text-amber-200 border border-amber-200/60 dark:border-amber-900/50">
                  <div className="flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span className="font-medium text-slate-900 dark:text-white">{job.error || 'Unable to transcribe media'}</span>
                  </div>
                  <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
                    <button
                      onClick={() => void runBatch([job])}
                      disabled={running}
                      className="flex items-center gap-1 rounded-lg bg-amber-600 dark:bg-amber-500 px-2.5 py-1 text-xs font-bold text-white shadow-xs transition-all hover:bg-amber-700 active:scale-95 disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>{transcriptionRetryLabel(job.recovery)}</span>
                    </button>
                  </div>
                </div>
              )}

              {job.status === 'complete' && job.transcript && (
                <div className="mt-3 flex flex-col gap-3 border-t border-slate-100/80 dark:border-slate-800 pt-3">
                  {(() => {
                    const plain = getPlainTranscriptText(job.transcript.text || '', job.transcript.segments)
                    return (
                      <div className={`max-h-36 overflow-y-auto whitespace-pre-wrap rounded-xl bg-slate-50/80 dark:bg-slate-900/80 p-3 text-xs text-slate-700 dark:text-slate-300 font-normal ${hasKhmerScript(plain) ? 'khmer-reading' : 'leading-relaxed'}`}>
                        {plain}
                      </div>
                    )
                  })()}
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => handleCopy(job)}
                      className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                        copiedId === job.id
                          ? 'bg-emerald-600 text-white'
                          : 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/60'
                      }`}
                    >
                      {copiedId === job.id ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      <span>{copiedId === job.id ? 'Copied' : 'Copy'}</span>
                    </button>
                    <button
                      onClick={() => handleDownload(job)}
                      className="flex items-center gap-1.5 rounded-lg border border-slate-200/80 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                    >
                      <Download className="h-3.5 w-3.5 text-slate-400" />
                      <span>TXT</span>
                    </button>
                      <button
                        disabled={running}
                        onClick={() => {
                          const store = useTranscriptStore.getState()
                          store.setInputMode('batch')
                          store.setTranscriptWithAudio(
                            {
                              id: job.transcript?.id,
                              text: job.transcript!.text,
                              segments: job.transcript!.segments,
                              language: job.transcript!.language,
                              duration: job.transcript!.duration,
                              source: job.file.name,
                              kind: 'transcript',
                              alreadySaved: true
                            },
                            null,
                            job.file
                          )
                        }}
                        className="flex items-center gap-1.5 rounded-lg border border-purple-200 dark:border-purple-800/80 bg-purple-50 dark:bg-purple-950/50 px-3 py-1.5 text-xs font-semibold text-purple-700 dark:text-purple-300 hover:bg-purple-100 dark:hover:bg-purple-900/60 disabled:opacity-40 transition-colors cursor-pointer"
                        title={running ? 'Wait for the current batch to finish before opening in player' : 'Open in synchronized audio player & review panel'}
                      >
                      <PlayCircle className="h-3.5 w-3.5 text-purple-600 dark:text-purple-400" />
                      <span>Review in Player</span>
                    </button>
                  </div>
                </div>
              )}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>

      {/* Advanced Options Drawer */}
      <AdvancedOptionsDrawer />

      {(running || waiting.length > 0) && (
        <button
          onClick={() => void runBatch(waiting)}
          disabled={running || waiting.length === 0}
          className={`apple-btn-primary mt-2 flex w-full items-center justify-center gap-2.5 rounded-2xl py-4 text-base font-bold text-white transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed`}
        >
          {running ? (
            <>
              <Loader2 className="h-5 w-5 animate-spin" />
              <span>Running batch · {activeCount} active · {waiting.length} waiting</span>
            </>
          ) : (
            <>
              <Sparkles className="h-5 w-5 animate-pulse" />
              <span>
                Transcribe {waiting.length} {waiting.length === 1 ? 'file' : 'files'}
              </span>
            </>
          )}
        </button>
      )}
    </div>
  )
}

function StatusBadge({ status, label }: { status: BatchJobStatus; label?: string }) {
  const config: Record<BatchJobStatus, { label: string; className: string }> = {
    queued: { label: 'Queued', className: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400' },
    processing: { label: 'Processing', className: 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 ring-1 ring-blue-500/20' },
    complete: { label: 'Complete', className: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 ring-1 ring-emerald-500/20' },
    error: { label: 'Failed', className: 'bg-red-50 dark:bg-red-950/60 text-red-700 dark:text-red-400 ring-1 ring-red-500/20' }
  }
  const badge = config[status]
  return <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${badge.className}`}>{label || badge.label}</span>
}
