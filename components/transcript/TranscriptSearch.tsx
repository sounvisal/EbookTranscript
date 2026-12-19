'use client'

import { useState, useEffect } from 'react'
import { Search, X, ChevronUp, ChevronDown, Replace, Check } from 'lucide-react'
import type { TranscriptSegment } from '@/lib/transcript'

interface TranscriptSearchProps {
  viewMode: 'paragraphs' | 'timestamps'
  paragraphs: string[]
  segments: TranscriptSegment[]
  onQueryChange?: (query: string) => void
  onJumpTo: (index: number, time?: number) => void
  onClear: () => void
  onReplaceAll?: (find: string, replaceWith: string) => number
}

export function TranscriptSearch({
  viewMode,
  paragraphs,
  segments,
  onQueryChange,
  onJumpTo,
  onClear,
  onReplaceAll
}: TranscriptSearchProps) {
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<Array<{ index: number; time?: number }>>([])
  const [currentMatchIndex, setCurrentMatchIndex] = useState(0)
  const [showReplace, setShowReplace] = useState(false)
  const [replaceText, setReplaceText] = useState('')
  const [replacedCount, setReplacedCount] = useState<number | null>(null)

  useEffect(() => {
    const trimmed = query.trim()
    onQueryChange?.(trimmed)

    if (!trimmed) {
      setMatches([])
      setCurrentMatchIndex(0)
      onClear()
      return
    }

    const lowerQuery = trimmed.toLowerCase()
    const found: Array<{ index: number; time?: number }> = []

    if (viewMode === 'paragraphs') {
      paragraphs.forEach((para, idx) => {
        if (para.toLowerCase().includes(lowerQuery)) {
          found.push({ index: idx })
        }
      })
    } else {
      segments.forEach((seg, idx) => {
        if (seg.text.toLowerCase().includes(lowerQuery)) {
          found.push({ index: idx, time: seg.start })
        }
      })
    }

    setMatches(found)
    setCurrentMatchIndex(0)

    if (found.length > 0) {
      onJumpTo(found[0].index, found[0].time)
    }
  }, [query, viewMode, paragraphs, segments, onQueryChange, onClear, onJumpTo])

  const handleNext = () => {
    if (matches.length === 0) return
    const nextIndex = (currentMatchIndex + 1) % matches.length
    setCurrentMatchIndex(nextIndex)
    onJumpTo(matches[nextIndex].index, matches[nextIndex].time)
  }

  const handlePrev = () => {
    if (matches.length === 0) return
    const prevIndex = (currentMatchIndex - 1 + matches.length) % matches.length
    setCurrentMatchIndex(prevIndex)
    onJumpTo(matches[prevIndex].index, matches[prevIndex].time)
  }

  const handleReplaceAll = () => {
    const trimmed = query.trim()
    if (!trimmed || !onReplaceAll) return
    const count = onReplaceAll(trimmed, replaceText)
    if (count > 0) {
      setReplacedCount(count)
      setTimeout(() => setReplacedCount(null), 2400)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      if (e.shiftKey) {
        handlePrev()
      } else {
        handleNext()
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setQuery('')
      setShowReplace(false)
      onClear()
    }
  }

  return (
    <div className="relative">
      <div className="flex items-center gap-1.5 rounded-xl border border-slate-200/90 dark:border-slate-700/80 bg-white/90 dark:bg-slate-900/90 px-2.5 py-1.5 shadow-2xs backdrop-blur-md transition-all focus-within:ring-2 focus-within:ring-blue-500/20 focus-within:border-blue-500/50">
        <Search className="h-3.5 w-3.5 text-slate-400 shrink-0" />

        <input
          type="text"
          aria-label="Find in transcript"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Find..."
          className="w-24 sm:w-36 text-xs outline-none bg-transparent text-slate-900 dark:text-white placeholder:text-slate-400"
        />

        {query && (
          <div className="flex items-center gap-1 pl-1 border-l border-slate-200 dark:border-slate-800">
            <span className="text-[11px] font-mono font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap">
              {matches.length > 0
                ? `${currentMatchIndex + 1}/${matches.length}`
                : '0'}
            </span>

            {matches.length > 0 && (
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={handlePrev}
                  className="p-1 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-400 transition-colors cursor-pointer"
                  title="Previous match (Shift+Enter)"
                >
                  <ChevronUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={handleNext}
                  className="p-1 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-400 transition-colors cursor-pointer"
                  title="Next match (Enter)"
                >
                  <ChevronDown className="h-3 w-3" />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => {
                setQuery('')
                onClear()
              }}
              className="p-1 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors cursor-pointer"
              title="Clear search (Esc)"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {onReplaceAll && (
          <button
            type="button"
            aria-label="Find and replace"
            aria-expanded={showReplace}
            onClick={() => setShowReplace((open) => !open)}
            className={`rounded-md p-1 transition-colors cursor-pointer ${
              showReplace
                ? 'bg-blue-50 text-blue-600 dark:bg-blue-950/70 dark:text-blue-400'
                : 'text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200'
            }`}
            title="Find & Replace word across transcript"
          >
            <Replace className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {showReplace && onReplaceAll && (
        <div className="absolute left-0 top-full z-30 mt-2 flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-2xl border border-slate-200 bg-white/95 p-3 shadow-xl backdrop-blur-xl dark:border-slate-700 dark:bg-slate-900/95">
          <div className="flex items-center justify-between text-[11px] font-semibold text-slate-600 dark:text-slate-300">
            <span>Find & Replace All</span>
            <button
              type="button"
              onClick={() => setShowReplace(false)}
              aria-label="Close replace"
              className="rounded-md p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <input
            type="text"
            aria-label="Replace with"
            value={replaceText}
            onChange={(e) => setReplaceText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                handleReplaceAll()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setShowReplace(false)
              }
            }}
            placeholder="Replace with..."
            className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/80 px-3 py-1.5 text-xs text-slate-900 dark:text-white outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              {replacedCount !== null ? (
                <span className="inline-flex items-center gap-1 font-semibold text-emerald-600 dark:text-emerald-400">
                  <Check className="h-3 w-3" /> Replaced {replacedCount}
                </span>
              ) : query.trim() ? (
                `${matches.length} matching ${matches.length === 1 ? 'section' : 'sections'}`
              ) : (
                'Type a word in Find first'
              )}
            </span>
            <button
              type="button"
              disabled={!query.trim() || matches.length === 0}
              onClick={handleReplaceAll}
              className="rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-40 transition-colors cursor-pointer"
            >
              Replace all
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
