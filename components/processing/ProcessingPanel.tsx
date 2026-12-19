'use client'

import { X } from 'lucide-react'
import { transcriptionStageLabels } from '@/lib/transcriptionActivity'
import { useTranscriptStore } from '@/store/transcriptStore'
import MediaProgress from './MediaProgress'

export default function ProcessingPanel() {
  const fileName = useTranscriptStore(state => state.file?.name)
  const activity = useTranscriptStore(state => state.transcriptionActivity)
  const resetAll = useTranscriptStore(state => state.resetAll)
  const { stage, background } = activity

  return (
    <section aria-label="Transcription progress" className="apple-glass mx-auto w-full max-w-xl rounded-3xl p-5 sm:p-7">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 role="status" className="text-xl font-semibold tracking-tight text-slate-950 dark:text-white">{transcriptionStageLabels[stage]}</h2>
          {fileName && <p className="mt-0.5 break-words text-sm text-slate-600 dark:text-slate-300">{fileName}</p>}
        </div>
        <button
          type="button"
          onClick={resetAll}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-slate-200/80 dark:border-slate-700 bg-white/80 dark:bg-slate-900/80 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-rose-50 hover:border-rose-200 hover:text-rose-600 dark:hover:bg-rose-950/40 dark:hover:text-rose-400 transition-colors cursor-pointer"
          title={background ? 'Leave this view and choose another file' : 'Cancel and choose another file'}
        >
          <X className="h-3.5 w-3.5" />
          <span>{background ? 'Start another' : 'Cancel'}</span>
        </button>
      </div>
      <MediaProgress activity={activity} />
      <p className="mt-4 border-t border-slate-200/70 pt-3 text-xs leading-relaxed text-slate-600 dark:border-white/10 dark:text-slate-300">
        {background ? 'This job can continue in the background. Reopen it from Recent jobs.' : 'Keep this tab open while the file is processed.'}
      </p>
    </section>
  )
}
