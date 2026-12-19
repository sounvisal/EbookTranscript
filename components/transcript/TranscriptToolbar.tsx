'use client'

import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Download, Undo2, Redo2, Plus, MoreHorizontal, Type, SlidersHorizontal } from 'lucide-react'
import {
  downloadTxt,
  downloadTimestampedTxt,
  downloadMarkdown,
  downloadSrt,
  downloadVtt,
  downloadJson,
  formatTimestampedText
} from '@/lib/download'
import type { TranscriptSegment } from '@/lib/transcript'
import { TranscriptSearch } from './TranscriptSearch'
import ReportErrorButton from '@/components/common/ReportErrorButton'

export type ReadingFontSize = 'sm' | 'base' | 'lg'

type Props = {
  viewMode: 'paragraphs' | 'timestamps'
  setViewMode: (mode: 'paragraphs' | 'timestamps') => void
  paragraphs: string[]
  segments: TranscriptSegment[]
  text: string
  sourceName: string
  language?: string
  onSearchQueryChange: (query: string) => void
  onSearchJump: (index: number, time?: number) => void
  onSearchClear: () => void
  onReplaceAll: (find: string, replaceWith: string) => number
  onUndo: () => void
  onRedo: () => void
  canUndo: boolean
  canRedo: boolean
  copied: boolean
  onCopy: () => void
  onReset: () => void
  wordSync: boolean
  setWordSync: (enabled: boolean) => void
  follow: boolean
  setFollow: (enabled: boolean) => void
  followPaused: boolean
  onReturn: () => void
  editing: boolean
  hasAudio: boolean
  estimated: boolean
  offset: number
  setOffset: (value: number) => void
  fontSize: ReadingFontSize
  setFontSize: (size: ReadingFontSize) => void
}

export default function TranscriptToolbar(props: Props) {
  const [exportOpen, setExportOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [copiedTimed, setCopiedTimed] = useState(false)
  const exportRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!exportOpen && !moreOpen) return
    const outside = (event: PointerEvent) => {
      if (exportOpen && !exportRef.current?.contains(event.target as Node)) setExportOpen(false)
      if (moreOpen && !moreRef.current?.contains(event.target as Node)) setMoreOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (exportOpen) {
          setExportOpen(false)
          exportRef.current?.querySelector('button')?.focus()
        }
        if (moreOpen) {
          setMoreOpen(false)
          moreRef.current?.querySelector('button')?.focus()
        }
      }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [exportOpen, moreOpen])

  const exports = [
    { label: 'Text (.txt)', download: downloadTxt },
    { label: 'Text with timestamps (.txt)', download: downloadTimestampedTxt },
    { label: 'Markdown (.md)', download: downloadMarkdown },
    { label: 'Subtitles (.srt)', download: downloadSrt },
    { label: 'Web captions (.vtt)', download: downloadVtt },
    { label: 'Structured JSON (.json)', download: downloadJson }
  ]

  const handleCopyWithTimestamps = () => {
    const timed = formatTimestampedText(props.text, props.segments)
    navigator.clipboard.writeText(timed)
    setCopiedTimed(true)
    setTimeout(() => {
      setCopiedTimed(false)
      setExportOpen(false)
    }, 900)
  }

  return (
    <div className="relative border-b border-slate-200 p-2.5 dark:border-slate-800 sm:p-3 sm:px-5">
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="flex rounded-xl bg-slate-100 p-1 dark:bg-slate-800" aria-label="Transcript view">
          {(['paragraphs', 'timestamps'] as const).map(mode => (
            <button
              key={mode}
              type="button"
              aria-pressed={props.viewMode === mode}
              onClick={() => props.setViewMode(mode)}
              className={
                'min-h-9 rounded-lg px-2.5 sm:px-3 text-xs sm:text-sm font-medium transition-colors cursor-pointer ' +
                (props.viewMode === mode
                  ? 'bg-white text-slate-950 shadow-sm dark:bg-slate-700 dark:text-white'
                  : 'text-slate-600 dark:text-slate-300')
              }
            >
              {mode === 'paragraphs' ? 'Read' : 'Timestamps'}
            </button>
          ))}
        </div>

        <TranscriptSearch
          viewMode={props.viewMode}
          paragraphs={props.paragraphs}
          segments={props.segments}
          onQueryChange={props.onSearchQueryChange}
          onJumpTo={props.onSearchJump}
          onClear={props.onSearchClear}
          onReplaceAll={props.onReplaceAll}
        />

        <div className="flex items-center">
          <button
            type="button"
            onClick={props.onUndo}
            disabled={!props.canUndo}
            aria-label="Undo edit"
            title="Undo (Ctrl+Z)"
            className="min-h-9 min-w-9 rounded-lg p-2 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30 cursor-pointer"
          >
            <Undo2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={props.onRedo}
            disabled={!props.canRedo}
            aria-label="Redo edit"
            title="Redo (Ctrl+Shift+Z)"
            className="min-h-9 min-w-9 rounded-lg p-2 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-30 cursor-pointer"
          >
            <Redo2 className="h-4 w-4" />
          </button>
        </div>

        <button
          type="button"
          onClick={props.onCopy}
          className="ml-auto inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 px-3 sm:px-3.5 text-xs sm:text-sm font-semibold text-white transition-colors cursor-pointer"
        >
          {props.copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
          {props.copied ? 'Copied' : 'Copy'}
        </button>

        <div ref={exportRef} className="relative">
          <button
            type="button"
            aria-expanded={exportOpen}
            aria-controls="transcript-exports"
            onClick={() => {
              setMoreOpen(false)
              setExportOpen(open => !open)
            }}
            className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-slate-300 px-2.5 sm:px-3 text-xs sm:text-sm hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800 cursor-pointer"
          >
            <Download className="h-4 w-4" />Export
          </button>
          {exportOpen && (
            <div
              id="transcript-exports"
              role="group"
              aria-label="Export formats"
              className="absolute right-0 top-full z-30 mt-2 w-56 rounded-xl border border-slate-200 bg-white p-1 shadow-xl dark:border-slate-700 dark:bg-slate-900"
            >
              {exports.map(item => (
                <button
                  key={item.label}
                  type="button"
                  className="block min-h-10 w-full rounded-lg px-3 text-left text-sm hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  onClick={() => {
                    item.download(props.text, props.sourceName, props.segments)
                    setExportOpen(false)
                  }}
                >
                  {item.label}
                </button>
              ))}
              <div className="my-1 border-t border-slate-100 dark:border-slate-800" />
              <button
                type="button"
                onClick={handleCopyWithTimestamps}
                className="flex min-h-10 w-full items-center gap-2 rounded-lg px-3 text-left text-sm font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 cursor-pointer"
              >
                {copiedTimed ? <Check className="h-4 w-4 text-emerald-500" /> : <Copy className="h-4 w-4" />}
                <span>{copiedTimed ? 'Copied with timestamps' : 'Copy with timestamps'}</span>
              </button>
            </div>
          )}
        </div>

        <div ref={moreRef} className="relative">
          <button
            type="button"
            aria-expanded={moreOpen}
            aria-controls="transcript-more-menu"
            aria-label="More options"
            title="Display & sync settings"
            onClick={() => {
              setExportOpen(false)
              setMoreOpen(open => !open)
            }}
            className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-xl border border-slate-300 px-2 text-xs sm:text-sm hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800 cursor-pointer"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
          {moreOpen && (
            <div
              id="transcript-more-menu"
              className="absolute right-0 top-full z-30 mt-2 w-64 max-w-[calc(100vw-2rem)] space-y-3 rounded-xl border border-slate-200 bg-white p-3.5 shadow-xl dark:border-slate-700 dark:bg-slate-900"
            >
              <div className="space-y-1.5">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  <Type className="h-3.5 w-3.5 text-blue-500" /> Reading text size
                </span>
                <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-800">
                  {([
                    { id: 'sm', label: 'Small' },
                    { id: 'base', label: 'Normal' },
                    { id: 'lg', label: 'Large' }
                  ] as const).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => props.setFontSize(opt.id)}
                      className={`rounded-lg py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                        props.fontSize === opt.id
                          ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-700 dark:text-white'
                          : 'text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {props.viewMode === 'timestamps' && (
                <div className="border-t border-slate-100 pt-2.5 dark:border-slate-800 space-y-2 text-xs">
                  <span className="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
                    <SlidersHorizontal className="h-3.5 w-3.5 text-blue-500" /> Playback sync
                  </span>
                  <label className="flex min-h-7 items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={props.wordSync}
                      disabled={!props.hasAudio}
                      onChange={event => props.setWordSync(event.target.checked)}
                    />
                    <span className={!props.hasAudio ? 'text-slate-400' : ''}>Highlight words</span>
                  </label>
                  <label className="flex min-h-7 items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={props.follow}
                      onChange={event => props.setFollow(event.target.checked)}
                    />
                    <span>Follow playback</span>
                  </label>
                  {props.hasAudio && (
                    <p className="text-[11px] text-slate-500">
                      {props.estimated ? 'Using estimated word timing.' : 'Using exact word timestamps.'}
                    </p>
                  )}
                </div>
              )}

              {props.hasAudio && (
                <div className="border-t border-slate-100 pt-2.5 dark:border-slate-800 space-y-1.5">
                  <label className="block text-xs font-medium">
                    Highlight adjustment: {props.offset > 0 ? '+' : ''}{props.offset.toFixed(1)} s
                    <input
                      aria-label="Highlight timing adjustment"
                      type="range"
                      min="-2"
                      max="2"
                      step="0.1"
                      value={props.offset}
                      onChange={event => props.setOffset(Number(event.target.value))}
                      className="mt-2 w-full"
                    />
                  </label>
                  <p className="text-[11px] text-slate-500">
                    Positive values advance highlighting. Negative values delay it. Audio playback is unchanged.
                  </p>
                  <button
                    type="button"
                    onClick={() => props.setOffset(0)}
                    className="min-h-7 text-xs underline cursor-pointer"
                  >
                    Reset timing adjustment
                  </button>
                </div>
              )}

              <div className="border-t border-slate-100 pt-2.5 dark:border-slate-800 space-y-2">
                <button
                  type="button"
                  onClick={() => {
                    setMoreOpen(false)
                    props.onReset()
                  }}
                  className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" /> New transcription
                </button>
                <ReportErrorButton
                  errorMessage="User reported inaccurate transcript or quality issue"
                  filename={props.sourceName}
                  inputType="file"
                  transcriptSnippet={props.text.slice(0, 500)}
                  detectedLanguage={props.language}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Floating return pill when auto-follow is paused (zero layout shift on scroll) */}
      {props.viewMode === 'timestamps' && (props.followPaused || !props.follow) && (
        <div className="pointer-events-none absolute inset-x-0 top-full z-20 flex justify-center pt-2">
          <button
            type="button"
            disabled={props.editing}
            onClick={props.onReturn}
            className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-blue-200/90 bg-white/95 px-3.5 py-1.5 text-xs font-semibold text-blue-600 shadow-md backdrop-blur-md transition-colors hover:bg-blue-50 disabled:opacity-40 dark:border-blue-800/80 dark:bg-slate-900/95 dark:text-blue-400 dark:hover:bg-blue-950/60 cursor-pointer"
          >
            Return to current sentence
          </button>
        </div>
      )}
    </div>
  )
}
