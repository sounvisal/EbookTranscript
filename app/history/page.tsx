'use client'

import { Fragment, useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  Bot,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  FileAudio,
  FileText,
  Filter,
  Globe,
  Headphones,
  Link2,
  Loader2,
  Search,
  Trash2,
  X
} from 'lucide-react'
import { downloadFile, downloadTxt } from '@/lib/download'
import { getPlainTranscriptText, hasKhmerScript } from '@/lib/transcript'
import { useSession, signIn } from 'next-auth/react'
import { useTranscriptStore } from '@/store/transcriptStore'
import { getMediaBlob, deleteMediaBlob } from '@/lib/mediaStorage'
import { HistoryTableSkeleton } from '@/components/skeletons/HistoryTableSkeleton'
import { createTranscriptSlug } from '@/lib/transcriptSlug'

const PAGE_SIZE = 15

type TranscriptRecord = {
  job?: { id: string } | null
  id: string
  text?: string
  rawText?: string
  source: string
  filename: string | null
  duration: number | null
  wordCount: number | null
  language: string | null
  createdAt: string
}

type HistoryResponse = {
  items: TranscriptRecord[]
  page: number
  pageSize: number
  total: number
  totalPages: number
  languages?: string[]
}

function getPageNumbers(page: number, totalPages: number) {
  const visibleCount = Math.min(5, totalPages)
  const start = Math.max(1, Math.min(page - 2, totalPages - visibleCount + 1))
  return Array.from({ length: visibleCount }, (_, index) => start + index)
}

function getSourceName(item: TranscriptRecord) {
  if (item.filename) return item.filename
  if (item.source && !['file', 'voice_record', 'live_voice'].includes(item.source)) return item.source
  return 'Transcript'
}

export default function HistoryPage() {
  const router = useRouter()
  const { status, data: session } = useSession()
  const accountId = session?.user?.id
  const [history, setHistory] = useState<TranscriptRecord[]>([])
  const [details, setDetails] = useState<Record<string, string>>({})
  const [rawDetails, setRawDetails] = useState<Record<string, string>>({})
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [totalPages, setTotalPages] = useState(1)
  const [loading, setLoading] = useState(true)
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null)
  const [copiedDetailId, setCopiedDetailId] = useState<string | null>(null)
  const [copiedLinkId, setCopiedLinkId] = useState<string | null>(null)
  const [localAudioMap, setLocalAudioMap] = useState<Record<string, boolean>>({})
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Bulk selection state
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [bulkBusy, setBulkBusy] = useState<'export' | 'delete' | null>(null)
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false)

  // Search & Filter State
  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [selectedLanguage, setSelectedLanguage] = useState<string>('all')
  const [selectedSource, setSelectedSource] = useState<'all' | 'web' | 'telegram'>('all')
  const [availableLanguages, setAvailableLanguages] = useState<string[]>([])

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchQuery.trim())
    }, 300)
    return () => clearTimeout(timer)
  }, [searchQuery])

  const fetchHistory = useCallback(async (
    pageToLoad: number,
    search = debouncedSearch,
    lang = selectedLanguage,
    source = selectedSource
  ) => {
    setLoading(true)
    setError(null)

    try {
      const params = new URLSearchParams()
      params.set('page', pageToLoad.toString())
      if (search) params.set('q', search)
      if (lang && lang !== 'all') params.set('lang', lang)
      if (source && source !== 'all') params.set('source', source)

      const response = await fetch(`/api/history?${params.toString()}`, { cache: 'no-store' })
      if (!response.ok) throw new Error('Unable to load transcript history.')

      const data: HistoryResponse = await response.json()
      setHistory(data.items)
      setTotal(data.total)
      setTotalPages(data.totalPages)
      if (data.languages) setAvailableLanguages(data.languages)
      setExpandedId(null)
      setSelectedIds([])
      setConfirmBulkDelete(false)
      setConfirmDeleteId(null)

      if (data.page !== pageToLoad) setPage(data.page)
    } catch (fetchError) {
      console.error('Failed to fetch history', fetchError)
      setError(fetchError instanceof Error ? fetchError.message : 'Unable to load transcript history.')
    } finally {
      setLoading(false)
    }
  }, [debouncedSearch, selectedLanguage, selectedSource])

  useEffect(() => {
    if (status === 'authenticated') {
      void fetchHistory(page, debouncedSearch, selectedLanguage, selectedSource)
    } else if (status === 'unauthenticated') {
      setLoading(false)
    }
  }, [status, page, debouncedSearch, selectedLanguage, selectedSource, fetchHistory])

  // Check local audio availability in IndexedDB
  useEffect(() => {
    if (!accountId || history.length === 0) return
    let isCancelled = false

    const checkAudioAvailability = async () => {
      const results: Record<string, boolean> = {}
      await Promise.all(
        history.map(async (item) => {
          results[item.id] = Boolean(await getMediaBlob(accountId, item.id, item.job?.id))
        })
      )
      if (!isCancelled) {
        setLocalAudioMap(results)
      }
    }

    checkAudioAvailability()
    return () => {
      isCancelled = true
    }
  }, [history, accountId])

  const loadTranscriptRecord = async (id: string) => {
    if (details[id] !== undefined) {
      return { text: details[id], rawText: rawDetails[id] || details[id] }
    }

    setLoadingDetailId(id)
    try {
      const response = await fetch(`/api/history?id=${encodeURIComponent(id)}`, { cache: 'no-store' })
      if (!response.ok) throw new Error('Unable to load this transcript.')

      const item: TranscriptRecord = await response.json()
      const text = getPlainTranscriptText(item.text || '')
      const rawText = item.rawText || item.text || ''
      setDetails((current) => ({ ...current, [id]: text }))
      setRawDetails((current) => ({ ...current, [id]: rawText }))
      return { text, rawText }
    } catch (detailError) {
      console.error('Failed to load transcript', detailError)
      setError(detailError instanceof Error ? detailError.message : 'Unable to load this transcript.')
      return null
    } finally {
      setLoadingDetailId(null)
    }
  }

  const loadTranscriptText = async (id: string) => {
    const record = await loadTranscriptRecord(id)
    return record ? record.text : null
  }

  const handleReviewInPlayer = async (item: TranscriptRecord, event: React.MouseEvent) => {
    event.stopPropagation()
    const record = await loadTranscriptRecord(item.id)
    if (!record || !accountId) return

    const sourceName = getSourceName(item)

    const mediaBlob = await getMediaBlob(accountId, item.id, item.job?.id)
    if (useTranscriptStore.getState().accountId !== accountId) return

    useTranscriptStore.getState().setTranscriptWithAudio(
      {
        id: item.id,
        text: record.rawText || record.text,
        source: sourceName,
        duration: item.duration || 0,
        language: item.language || 'auto',
        alreadySaved: true
      },
      null,
      null,
      mediaBlob
    )

    const slug = createTranscriptSlug(sourceName, item.id)
    router.push('/transcribe/' + encodeURIComponent(slug))
  }

  
  const handleCopyLink = (item: TranscriptRecord, event: React.MouseEvent) => {
    event.stopPropagation()
    const sourceName = getSourceName(item)
    const slug = createTranscriptSlug(sourceName, item.id)
    const fullUrl = `${window.location.origin}/transcribe/${encodeURIComponent(slug)}`
    navigator.clipboard.writeText(fullUrl)
    setCopiedLinkId(item.id)
    setTimeout(() => setCopiedLinkId(null), 2000)
  }

  const togglePreview = async (item: TranscriptRecord) => {
    if (expandedId === item.id) {
      setExpandedId(null)
      return
    }

    setExpandedId(item.id)
    await loadTranscriptText(item.id)
  }

  const handleCopy = async (id: string, event: React.MouseEvent) => {
    event.stopPropagation()
    const text = await loadTranscriptText(id)
    if (text === null) return

    try {
      await navigator.clipboard.writeText(text)
      setCopiedDetailId(id)
      setTimeout(() => setCopiedDetailId(null), 2000)
    } catch (copyError) {
      console.error('Failed to copy', copyError)
      setError('Unable to copy transcript to clipboard.')
    }
  }

  const handleDownload = async (item: TranscriptRecord, event: React.MouseEvent) => {
    event.stopPropagation()
    const text = await loadTranscriptText(item.id)
    if (text !== null) downloadTxt(text, getSourceName(item))
  }

  const toggleSelectItem = (id: string, event: React.MouseEvent | React.ChangeEvent) => {
    event.stopPropagation()
    setConfirmBulkDelete(false)
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((itemId) => itemId !== id) : [...prev, id]))
  }

  const allSelectedOnPage = history.length > 0 && history.every((item) => selectedIds.includes(item.id))

  const toggleSelectAllOnPage = () => {
    setConfirmBulkDelete(false)
    if (allSelectedOnPage) {
      setSelectedIds([])
    } else {
      setSelectedIds(history.map((item) => item.id))
    }
  }

  const handleBulkExport = async () => {
    if (!selectedIds.length || bulkBusy) return
    setBulkBusy('export')
    setError(null)
    try {
      const selectedItems = history.filter((item) => selectedIds.includes(item.id))
      const sections: string[] = []
      for (const item of selectedItems) {
        const text = await loadTranscriptText(item.id)
        if (text !== null) {
          sections.push(`=== ${getSourceName(item)} ===\n\n${text}`)
        }
      }
      if (sections.length > 0) {
        const dateStamp = new Date().toISOString().slice(0, 10)
        downloadFile(
          sections.join('\n\n' + '─'.repeat(40) + '\n\n'),
          `signal-transcripts-${dateStamp}.txt`,
          'text/plain;charset=utf-8'
        )
      }
    } catch (exportError) {
      console.error('Bulk export failed', exportError)
      setError('Unable to export selected transcripts.')
    } finally {
      setBulkBusy(null)
    }
  }

  const handleBulkDelete = async () => {
    if (!selectedIds.length || !accountId || bulkBusy) return
    setBulkBusy('delete')
    setError(null)
    try {
      const toDelete = [...selectedIds]
      const results = await Promise.all(
        toDelete.map(async (id) => {
          const response = await fetch(`/api/history?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
          if (!response.ok) return false
          if (useTranscriptStore.getState().transcript?.id === id) useTranscriptStore.getState().resetAll()
          const jobId = history.find((item) => item.id === id)?.job?.id
          await deleteMediaBlob(accountId, id, jobId).catch(() => {})
          return true
        })
      )
      const failedCount = results.filter((ok) => !ok).length
      setDetails((current) => {
        const next = { ...current }
        toDelete.forEach((id) => delete next[id])
        return next
      })
      setSelectedIds([])
      setConfirmBulkDelete(false)
      if (toDelete.length >= history.length && page > 1) {
        setPage((current) => current - 1)
      } else {
        await fetchHistory(page, debouncedSearch, selectedLanguage, selectedSource)
      }
      if (failedCount > 0) {
        setError(`${failedCount} transcript(s) could not be deleted.`)
      }
    } catch (bulkError) {
      console.error('Bulk delete failed', bulkError)
      setError('Unable to delete selected transcripts.')
    } finally {
      setBulkBusy(null)
    }
  }

  const handleDelete = async (id: string, event: React.MouseEvent) => {
    event.stopPropagation()
    if (!accountId) return
    setDeletingId(id)
    setConfirmDeleteId(null)
    setError(null)

    try {
      const response = await fetch(`/api/history?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
      if (!response.ok) throw new Error('Unable to delete this transcript.')

      if (useTranscriptStore.getState().transcript?.id === id) useTranscriptStore.getState().resetAll()
      const jobId = history.find((item) => item.id === id)?.job?.id
      const localDeleteFailed = await deleteMediaBlob(accountId, id, jobId).then(() => false, () => true)

      setDetails((current) => {
        const next = { ...current }
        delete next[id]
        return next
      })
      setSelectedIds((prev) => prev.filter((itemId) => itemId !== id))

      if (history.length === 1 && page > 1) {
        setPage((current) => current - 1)
      } else {
        await fetchHistory(page, debouncedSearch, selectedLanguage, selectedSource)
      }
      if (localDeleteFailed) setError('Transcript deleted. This browser could not remove its local recording.')
    } catch (deleteError) {
      console.error('Failed to delete transcript', deleteError)
      setError(deleteError instanceof Error ? deleteError.message : 'Unable to delete this transcript.')
    } finally {
      setDeletingId(null)
    }
  }

  if (status === 'unauthenticated') {
    return (
      <div className="mx-auto flex min-h-[60vh] max-w-md flex-col items-center justify-center px-6 text-center">
        <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-b from-blue-50 to-blue-100/70 text-blue-600 shadow-xs ring-1 ring-blue-500/15">
          <FileText className="h-7 w-7" />
        </div>
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 dark:text-white">Transcript History</h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
          Sign in to view, download, search, and manage transcripts saved to your account.
        </p>
        <button
          onClick={() => signIn()}
          className="apple-btn-primary mt-6 rounded-full px-6 py-3 text-sm font-semibold text-white transition-all active:scale-95 cursor-pointer"
        >
          Sign in
        </button>
      </div>
    )
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-4 pb-24 pt-10 sm:px-6 sm:pt-14">
      {/* Header */}
      <div className="mb-8 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-slate-950 dark:text-white">
            Transcript History
          </h1>
          <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400">
            Search past transcripts, inspect audio duration, and export text files.
          </p>
        </div>
        <span className="w-fit rounded-full border border-slate-200/80 bg-white/90 dark:border-slate-800 dark:bg-slate-900/90 px-3.5 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 shadow-2xs backdrop-blur-md">
          {error ? 'History unavailable' : loading ? 'Loading history…' : `${total.toLocaleString()} Saved Jobs`}
        </span>
      </div>

      {/* Search & Filter Controls */}
      <div className="mb-5 flex flex-col gap-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          {/* Search Bar */}
          <div className="relative flex-1 max-w-md">
            <Search className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value)
                setPage(1)
              }}
              placeholder="Search by keywords, filename, or source..."
              className="w-full rounded-2xl border border-slate-200/80 bg-white/90 py-2.5 pl-10 pr-9 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 dark:border-slate-800 dark:bg-slate-900/80 dark:text-white dark:placeholder:text-slate-500 transition-all shadow-xs"
            />
            {searchQuery && (
              <button
                onClick={() => {
                  setSearchQuery('')
                  setPage(1)
                }}
                aria-label="Clear search"
                className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Source Filter Pills */}
          <div className="inline-flex w-fit items-center rounded-2xl bg-slate-100/90 dark:bg-slate-900/90 p-1 ring-1 ring-slate-200/60 dark:ring-slate-800">
            {([
              { id: 'all', label: 'All sources', icon: null },
              { id: 'web', label: 'Web App', icon: Globe },
              { id: 'telegram', label: 'Telegram', icon: Bot }
            ] as const).map((src) => {
              const Icon = src.icon
              return (
                <button
                  key={src.id}
                  type="button"
                  onClick={() => {
                    setSelectedSource(src.id)
                    setPage(1)
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                    selectedSource === src.id
                      ? 'bg-white dark:bg-slate-800 text-slate-950 dark:text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-950 dark:hover:text-white'
                  }`}
                >
                  {Icon && <Icon className={`h-3.5 w-3.5 ${src.id === 'telegram' ? 'text-sky-500' : 'text-blue-500'}`} />}
                  <span>{src.label}</span>
                </button>
              )
            })}
          </div>
        </div>

        {/* Language Filter */}
        {availableLanguages.length > 0 && (
          <div className="flex items-center gap-2 overflow-x-auto pb-1 sm:pb-0">
            <span className="text-xs font-semibold text-slate-500 flex items-center gap-1 shrink-0">
              <Filter className="h-3.5 w-3.5" /> Language:
            </span>
            <button
              onClick={() => {
                setSelectedLanguage('all')
                setPage(1)
              }}
              className={`rounded-full px-3 py-1 text-xs font-medium transition-all shrink-0 cursor-pointer ${
                selectedLanguage === 'all'
                  ? 'bg-slate-900 text-white dark:bg-blue-600'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              All
            </button>
            {availableLanguages.map((lang) => (
              <button
                key={lang}
                onClick={() => {
                  setSelectedLanguage(lang)
                  setPage(1)
                }}
                className={`rounded-full px-3 py-1 text-xs font-medium capitalize transition-all shrink-0 cursor-pointer ${
                  selectedLanguage === lang
                    ? 'bg-slate-900 text-white dark:bg-blue-600'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {lang}
              </button>
            ))}
          </div>
        )}

        {/* Bulk Action Bar */}
        {selectedIds.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-blue-200/80 dark:border-blue-900/60 bg-blue-50/90 dark:bg-blue-950/40 px-4 py-2.5 text-xs">
            <div className="flex items-center gap-2 font-semibold text-blue-900 dark:text-blue-200">
              <span>{selectedIds.length} selected</span>
              <button
                type="button"
                onClick={() => {
                  setSelectedIds([])
                  setConfirmBulkDelete(false)
                }}
                className="text-blue-600 dark:text-blue-400 underline hover:opacity-80 cursor-pointer"
              >
                Clear
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={bulkBusy !== null}
                onClick={() => void handleBulkExport()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-3 py-1.5 font-semibold text-white disabled:opacity-50 transition-colors cursor-pointer"
              >
                {bulkBusy === 'export' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                <span>Export Selected (.txt)</span>
              </button>
              {confirmBulkDelete ? (
                <div className="inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={bulkBusy !== null}
                    onClick={() => void handleBulkDelete()}
                    className="inline-flex items-center gap-1 rounded-xl bg-rose-600 hover:bg-rose-700 px-3 py-1.5 font-semibold text-white disabled:opacity-50 cursor-pointer"
                  >
                    {bulkBusy === 'delete' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>Confirm delete ({selectedIds.length})</span>
                  </button>
                  <button
                    type="button"
                    disabled={bulkBusy !== null}
                    onClick={() => setConfirmBulkDelete(false)}
                    className="rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-medium text-slate-700 dark:text-slate-300 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={bulkBusy !== null}
                  onClick={() => setConfirmBulkDelete(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 dark:border-rose-900/70 bg-white dark:bg-slate-900 px-3 py-1.5 font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Delete Selected</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="mb-4 flex items-center justify-between rounded-2xl border border-red-200/80 bg-red-50/90 dark:border-red-900/50 dark:bg-red-950/50 px-4 py-3 text-sm text-red-700 dark:text-red-400 backdrop-blur-md">
          <span>{error}</span>
          <button onClick={() => fetchHistory(page)} className="font-semibold underline hover:text-red-900 cursor-pointer">
            Try again
          </button>
        </div>
      )}

      {/* macOS Style Table Card */}
      <div className="apple-glass-card overflow-hidden rounded-3xl transition-all">
        {loading ? (
          <HistoryTableSkeleton />
        ) : error && history.length === 0 ? (
          <div className="p-20 text-center" role="status">
            <h2 className="text-lg font-bold text-slate-800 dark:text-slate-200">History could not be loaded</h2>
            <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
              We could not retrieve your saved transcripts. Try loading them again.
            </p>
          </div>
        ) : history.length === 0 ? (
          <div className="flex flex-col items-center p-20 text-center">
            <span className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-400">
              <FileText className="h-7 w-7" />
            </span>
            <h2 className="text-lg font-bold text-slate-800 dark:text-slate-200">
              {searchQuery || selectedSource !== 'all' || selectedLanguage !== 'all'
                ? 'No matching transcripts found'
                : 'No transcripts yet'}
            </h2>
            <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
              {searchQuery || selectedSource !== 'all' || selectedLanguage !== 'all'
                ? 'Try adjusting your search keywords or active filters.'
                : 'Transcripts you generate will automatically be saved and organized here.'}
            </p>
            {(searchQuery || selectedSource !== 'all' || selectedLanguage !== 'all') && (
              <button
                onClick={() => {
                  setSearchQuery('')
                  setSelectedSource('all')
                  setSelectedLanguage('all')
                  setPage(1)
                }}
                className="mt-4 text-xs font-semibold text-blue-600 hover:underline cursor-pointer"
              >
                Reset filters
              </button>
            )}
          </div>
        ) : (
          <>
            {/* Mobile Card List (< md) — all actions visible without sideways scrolling */}
            <div className="md:hidden">
              <div className="flex items-center justify-between border-b border-slate-200/60 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/60 px-4 py-3 text-xs font-semibold text-slate-600 dark:text-slate-300">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    aria-label="Select all transcripts on this page"
                    checked={allSelectedOnPage}
                    onChange={toggleSelectAllOnPage}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                  />
                  <span>Select all on page</span>
                </label>
                <span className="text-[11px] font-medium text-slate-400">{history.length} shown</span>
              </div>

              <div className="divide-y divide-slate-100/80 dark:divide-slate-800/80">
                {history.map((item) => {
                  const sourceName = getSourceName(item)
                  const isTelegram = item.source?.toLowerCase().startsWith('telegram')
                  const isLink = !isTelegram && !item.filename && item.source !== 'file'
                  const isExpanded = expandedId === item.id
                  const isSelected = selectedIds.includes(item.id)
                  const detailText = details[item.id]

                  return (
                    <div
                      key={item.id}
                      className={`p-4 transition-colors ${
                        isSelected
                          ? 'bg-blue-50/50 dark:bg-blue-950/30'
                          : isExpanded
                          ? 'bg-blue-50/20 dark:bg-blue-950/15'
                          : ''
                      }`}
                    >
                      <div className="flex items-start gap-3" onClick={() => togglePreview(item)}>
                        <div className="pt-1" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={`Select ${sourceName}`}
                            checked={isSelected}
                            onChange={(event) => toggleSelectItem(item.id, event)}
                            className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                          />
                        </div>

                        <span
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                            isTelegram
                              ? 'bg-sky-50 text-sky-600 dark:bg-sky-950/50 dark:text-sky-400 ring-1 ring-sky-500/15'
                              : isLink
                              ? 'bg-purple-50 text-purple-600 dark:bg-purple-950/50 dark:text-purple-400 ring-1 ring-purple-500/10'
                              : 'bg-blue-50 text-blue-600 dark:bg-blue-950/50 dark:text-blue-400 ring-1 ring-blue-500/10'
                          }`}
                        >
                          {isTelegram ? (
                            <Bot className="h-4 w-4" />
                          ) : isLink ? (
                            <Link2 className="h-4 w-4" />
                          ) : (
                            <FileAudio className="h-4 w-4" />
                          )}
                        </span>

                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-bold text-slate-900 dark:text-white" title={sourceName}>
                            {sourceName}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                            <span>{isTelegram ? 'Telegram' : isLink ? 'Link' : 'Web'}</span>
                            <span>·</span>
                            <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-300">
                              {item.language || 'Auto'}
                            </span>
                            {item.wordCount != null && (
                              <>
                                <span>·</span>
                                <span className="font-mono">{item.wordCount.toLocaleString()}w</span>
                              </>
                            )}
                            <span>·</span>
                            <span>
                              {new Date(item.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                            </span>
                            {localAudioMap[item.id] && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                                Audio Ready
                              </span>
                            )}
                          </div>
                        </div>

                        <button
                          type="button"
                          aria-label={isExpanded ? 'Collapse preview' : 'Expand preview'}
                          className="shrink-0 p-1 text-slate-400 cursor-pointer"
                        >
                          {isExpanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                        </button>
                      </div>

                      {/* Always-reachable mobile action row */}
                      <div className="mt-3 flex flex-wrap items-center gap-1.5 pl-7">
                        <button
                          type="button"
                          onClick={(event) => handleReviewInPlayer(item, event)}
                          className="inline-flex items-center gap-1 rounded-full bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-700 cursor-pointer"
                        >
                          <Headphones className="h-3.5 w-3.5" /> Open
                        </button>
                        <button
                          type="button"
                          onClick={(event) => handleCopy(item.id, event)}
                          className="inline-flex items-center gap-1 rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
                        >
                          {copiedDetailId === item.id ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                          <span>{copiedDetailId === item.id ? 'Copied' : 'Copy'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={(event) => handleDownload(item, event)}
                          className="inline-flex items-center gap-1 rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
                        >
                          <Download className="h-3.5 w-3.5" /> TXT
                        </button>
                        <button
                          type="button"
                          onClick={(event) => handleCopyLink(item, event)}
                          className="inline-flex items-center gap-1 rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
                          title="Copy private link"
                        >
                          {copiedLinkId === item.id ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Link2 className="h-3.5 w-3.5" />}
                        </button>

                        {confirmDeleteId === item.id ? (
                          <div className="ml-auto inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={(event) => void handleDelete(item.id, event)}
                              disabled={deletingId === item.id}
                              className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-semibold text-white cursor-pointer"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1 text-xs text-slate-600 dark:text-slate-300 cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation()
                              setConfirmDeleteId(item.id)
                            }}
                            disabled={deletingId === item.id}
                            aria-label={`Delete ${sourceName}`}
                            className="ml-auto rounded-full p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/50 dark:hover:text-red-400 cursor-pointer"
                          >
                            {deletingId === item.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                          </button>
                        )}
                      </div>

                      {isExpanded && (
                        <div className={`mt-3 rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5 text-sm text-slate-800 dark:text-slate-200 max-h-60 overflow-y-auto whitespace-pre-wrap ${hasKhmerScript(detailText) ? 'khmer-reading' : 'leading-relaxed'}`}>
                          {loadingDetailId === item.id ? (
                            <div className="flex items-center justify-center p-4 text-xs text-slate-400">
                              <Loader2 className="h-4 w-4 animate-spin mr-2" /> Loading transcript...
                            </div>
                          ) : (
                            detailText || 'No transcript text available.'
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>

            {/* Desktop Table (>= md) */}
            <div className="hidden md:block overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left">
              <thead className="border-b border-slate-200/60 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/60 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <tr>
                  <th className="w-10 pl-5 pr-2 py-4">
                    <input
                      type="checkbox"
                      aria-label="Select all transcripts on this page"
                      checked={allSelectedOnPage}
                      onChange={toggleSelectAllOnPage}
                      className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                    />
                  </th>
                  <th className="px-4 py-4">Source / File Name</th>
                  <th className="w-32 px-4 py-4">Language</th>
                  <th className="w-28 px-4 py-4 text-right">Words</th>
                  <th className="w-40 px-4 py-4">Date</th>
                  <th className="w-40 px-6 py-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100/80 dark:divide-slate-800/80">
                {history.map((item) => {
                  const sourceName = getSourceName(item)
                  const isTelegram = item.source?.toLowerCase().startsWith('telegram')
                  const isLink = !isTelegram && !item.filename && item.source !== 'file'
                  const isExpanded = expandedId === item.id
                  const isSelected = selectedIds.includes(item.id)
                  const detailText = details[item.id]

                  return (
                    <Fragment key={item.id}>
                      <tr
                        onClick={() => togglePreview(item)}
                        className={`group cursor-pointer transition-colors duration-150 ${
                          isSelected
                            ? 'bg-blue-50/50 dark:bg-blue-950/30'
                            : isExpanded
                            ? 'bg-blue-50/30 dark:bg-blue-950/20'
                            : 'hover:bg-slate-50/60 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <td className="pl-5 pr-2 py-4" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={`Select ${sourceName}`}
                            checked={isSelected}
                            onChange={(event) => toggleSelectItem(item.id, event)}
                            className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                          />
                        </td>
                        <td className="max-w-md px-4 py-4">
                          <div className="flex min-w-0 items-center gap-3.5">
                            <span
                              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-transform duration-200 group-hover:scale-105 ${
                                isTelegram
                                  ? 'bg-sky-50 text-sky-600 dark:bg-sky-950/50 dark:text-sky-400 ring-1 ring-sky-500/15'
                                  : isLink
                                  ? 'bg-purple-50 text-purple-600 dark:bg-purple-950/50 dark:text-purple-400 ring-1 ring-purple-500/10'
                                  : 'bg-blue-50 text-blue-600 dark:bg-blue-950/50 dark:text-blue-400 ring-1 ring-blue-500/10'
                              }`}
                            >
                              {isTelegram ? (
                                <Bot className="h-4 w-4" />
                              ) : isLink ? (
                                <Link2 className="h-4 w-4" />
                              ) : (
                                <FileAudio className="h-4 w-4" />
                              )}
                            </span>
                            <div className="min-w-0">
                              <p className="truncate text-sm font-bold text-slate-900 dark:text-white" title={sourceName}>
                                {sourceName}
                              </p>
                              <div className="flex items-center gap-2 mt-0.5">
                                <p className="text-[11px] text-slate-400 dark:text-slate-500">
                                  {isTelegram ? 'Telegram Bot' : isLink ? 'Web / Video link' : 'Uploaded media'}
                                </p>
                                {localAudioMap[item.id] ? (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 ring-1 ring-emerald-500/20" title="Original recording available in browser storage">
                                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                    Audio Ready
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-500 dark:text-slate-400" title="Voice playback available via AI speech">
                                    AI Voice
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-4">
                          <span className="inline-flex rounded-full bg-slate-100/90 dark:bg-slate-800 px-2.5 py-0.5 text-[11px] font-semibold text-slate-700 dark:text-slate-300 ring-1 ring-slate-200/60 dark:ring-slate-700">
                            {item.language || 'Auto'}
                          </span>
                        </td>
                        <td className="px-4 py-4 text-right text-xs font-mono text-slate-600 dark:text-slate-400">
                          {item.wordCount?.toLocaleString() ?? '—'}
                        </td>
                        <td className="px-4 py-4 text-xs font-medium text-slate-500 dark:text-slate-400">
                          {new Date(item.createdAt).toLocaleDateString(undefined, {
                            year: 'numeric',
                            month: 'short',
                            day: 'numeric'
                          })}
                        </td>
                        <td className="px-6 py-4">
                          <div className="flex items-center justify-end gap-1">
                            <button
                              onClick={(event) => handleReviewInPlayer(item, event)}
                              className="rounded-full p-2 text-slate-400 hover:bg-purple-50 hover:text-purple-600 dark:hover:bg-purple-950/50 dark:hover:text-purple-400 transition-colors cursor-pointer"
                              title="Review in Audio Player & Karaoke Sync"
                            >
                              <Headphones className="h-4 w-4" />
                            </button>
                            <button
                              onClick={(event) => handleCopyLink(item, event)}
                              className="rounded-full p-2 text-slate-400 hover:bg-emerald-50 hover:text-emerald-600 dark:hover:bg-emerald-950/50 dark:hover:text-emerald-400 transition-colors cursor-pointer"
                              title="Copy private link to this transcript"
                            >
                              {copiedLinkId === item.id ? (
                                <Check className="h-4 w-4 text-emerald-500" />
                              ) : (
                                <Link2 className="h-4 w-4" />
                              )}
                            </button>
                            <button
                              onClick={(event) => handleDownload(item, event)}
                              className="rounded-full p-2 text-slate-400 hover:bg-blue-50 hover:text-blue-600 dark:hover:bg-blue-950/50 dark:hover:text-blue-400 transition-colors cursor-pointer"
                              title="Download TXT"
                            >
                              <Download className="h-4 w-4" />
                            </button>
                            {confirmDeleteId === item.id ? (
                              <div className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                                <button
                                  type="button"
                                  onClick={(event) => void handleDelete(item.id, event)}
                                  disabled={deletingId === item.id}
                                  className="rounded-lg bg-rose-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                                >
                                  Delete
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                onClick={(event) => {
                                  event.stopPropagation()
                                  setConfirmDeleteId(item.id)
                                }}
                                disabled={deletingId === item.id}
                                className="rounded-full p-2 text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/50 dark:hover:text-red-400 transition-colors disabled:opacity-40 cursor-pointer"
                                title="Delete"
                              >
                                {deletingId === item.id ? (
                                  <Loader2 className="h-4 w-4 animate-spin" />
                                ) : (
                                  <Trash2 className="h-4 w-4" />
                                )}
                              </button>
                            )}
                            <span className="ml-1 p-1 text-slate-400">
                              {isExpanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                            </span>
                          </div>
                        </td>
                      </tr>

                      {/* Expandable Preview */}
                      {isExpanded && (
                        <tr>
                          <td colSpan={6} className="bg-slate-50/50 dark:bg-slate-900/40 px-6 py-5 border-t border-slate-100 dark:border-slate-800">
                            <div className="flex flex-col gap-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                                  Transcript Preview
                                </span>
                                <div className="flex flex-wrap items-center gap-2">
                                  <button
                                    onClick={(event) => handleReviewInPlayer(item, event)}
                                    className="flex items-center gap-1.5 rounded-full bg-gradient-to-r from-blue-600 to-indigo-600 px-3 py-1 text-xs font-semibold text-white shadow-xs hover:from-blue-700 hover:to-indigo-700 transition-all active:scale-95 cursor-pointer"
                                    title="Open in player with sync highlighter"
                                  >
                                    <Headphones className="h-3.5 w-3.5" /> Review in Player
                                  </button>
                                  <button
                                    onClick={(event) => handleCopyLink(item, event)}
                                    className="flex items-center gap-1 rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                                    title="Copy private link to this transcript"
                                  >
                                    {copiedLinkId === item.id ? (
                                      <>
                                        <Check className="h-3.5 w-3.5 text-emerald-500" /> Private Link Copied
                                      </>
                                    ) : (
                                      <>
                                        <Link2 className="h-3.5 w-3.5 text-slate-500" /> Copy Private Link
                                      </>
                                    )}
                                  </button>
                                  <button
                                    onClick={(event) => handleCopy(item.id, event)}
                                    className="flex items-center gap-1 rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                                  >
                                    {copiedDetailId === item.id ? (
                                      <>
                                        <Check className="h-3.5 w-3.5 text-emerald-500" /> Copied
                                      </>
                                    ) : (
                                      <>
                                        <Copy className="h-3.5 w-3.5" /> Copy
                                      </>
                                    )}
                                  </button>
                                  <button
                                    onClick={(event) => handleDownload(item, event)}
                                    className="flex items-center gap-1 rounded-full bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-700 transition-colors cursor-pointer"
                                  >
                                    <Download className="h-3.5 w-3.5" /> Download TXT
                                  </button>
                                </div>
                              </div>
                              <div className={`rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-sm text-slate-800 dark:text-slate-200 max-h-64 overflow-y-auto whitespace-pre-wrap ${hasKhmerScript(detailText) ? 'khmer-reading' : 'leading-relaxed'}`}>
                                {loadingDetailId === item.id ? (
                                  <div className="flex items-center justify-center p-6 text-slate-400">
                                    <Loader2 className="h-4 w-4 animate-spin mr-2" /> Loading full transcript...
                                  </div>
                                ) : (
                                  detailText || 'No transcript text available.'
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
          </>
        )}

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-slate-200/60 dark:border-slate-800 px-6 py-4">
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Page {page} of {totalPages} ({total} items)
            </span>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                className="rounded-full p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              {getPageNumbers(page, totalPages).map((p) => (
                <button
                  key={p}
                  onClick={() => setPage(p)}
                  className={`h-7 w-7 rounded-full text-xs font-semibold transition-colors ${
                    p === page
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {p}
                </button>
              ))}
              <button
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page === totalPages}
                className="rounded-full p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
