'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  SlidersHorizontal,
  ChevronDown,
  ChevronUp,
  Tag,
  Users,
  Languages,
  Plus,
  X,
  Sparkles,
  Target,
  Zap,
  ArrowRight,
  AudioWaveform,
  CheckCircle2,
  BookOpenCheck
} from 'lucide-react'
import { useTranscriptStore } from '@/store/transcriptStore'

const QUICK_SUGGESTIONS = [
  'Sounvisal',
  'Phnom Penh',
  'អគ្គិសនីកម្ពុជា',
  'រតនគិរី',
  'មណ្ឌលគិរី',
  'ឦសាន',
  'Cambodia'
]

export default function AdvancedOptionsDrawer({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const [isOpen, setIsOpen] = useState(defaultOpen)
  const [termInput, setTermInput] = useState('')
  const [replaceFrom, setReplaceFrom] = useState('')
  const [replaceTo, setReplaceTo] = useState('')
  const [saveBadge, setSaveBadge] = useState<'idle' | 'saving' | 'saved' | 'guest'>('idle')
  const [sharedWithTelegram, setSharedWithTelegram] = useState(false)
  const [isAuthenticated, setIsAuthenticated] = useState(false)
  const hasHydratedRef = useRef(false)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const {
    advancedOptions,
    addCustomTerm,
    removeCustomTerm,
    addReplacementRule,
    removeReplacementRule,
    setSpeakerDiarization,
    setLanguagePreference,
    setAccuracyMode,
    setKhmerVerifyPass,
    setAudioClarityFilter,
    hydrateAdvancedOptions,
    resetAdvancedOptions
  } = useTranscriptStore()

  const {
    customVocabulary,
    replacements,
    speakerDiarization,
    languagePreference,
    accuracyMode,
    khmerVerifyPass,
    audioClarityFilter
  } = advancedOptions

  // Hydrate saved Khmer preferences & glossary from account (shared with Telegram for admins)
  useEffect(() => {
    let active = true
    fetch('/api/khmer-preferences', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data?.preferences) return
        setIsAuthenticated(Boolean(data.authenticated))
        setSharedWithTelegram(Boolean(data.sharedWithTelegram))
        if (data.authenticated) {
          hydrateAdvancedOptions({
            accuracyMode: data.preferences.accuracyMode,
            khmerVerifyPass: data.preferences.khmerVerifyPass,
            audioClarityFilter: data.preferences.audioClarityFilter,
            customVocabulary: data.preferences.customVocabulary,
            replacements: data.preferences.replacements
          })
        }
        hasHydratedRef.current = true
      })
      .catch(() => {
        hasHydratedRef.current = true
      })
    return () => {
      active = false
    }
  }, [hydrateAdvancedOptions])

  const persistPreferences = useCallback(
    (next: {
      accuracyMode: 'fast' | 'accurate'
      khmerVerifyPass: boolean
      audioClarityFilter: boolean
      customVocabulary: string[]
      replacements: Array<{ from: string; to: string }>
    }) => {
      if (!hasHydratedRef.current) return
      if (!isAuthenticated) {
        setSaveBadge('guest')
        return
      }
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      setSaveBadge('saving')
      saveTimerRef.current = setTimeout(async () => {
        try {
          const res = await fetch('/api/khmer-preferences', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(next)
          })
          if (res.ok) {
            setSaveBadge('saved')
            setTimeout(() => setSaveBadge((s) => (s === 'saved' ? 'idle' : s)), 2400)
          } else {
            setSaveBadge('idle')
          }
        } catch {
          setSaveBadge('idle')
        }
      }, 350)
    },
    [isAuthenticated]
  )

  useEffect(() => {
    persistPreferences({
      accuracyMode,
      khmerVerifyPass,
      audioClarityFilter,
      customVocabulary,
      replacements
    })
  }, [accuracyMode, khmerVerifyPass, audioClarityFilter, customVocabulary, replacements, persistPreferences])

  const handleAddTerm = (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    const trimmed = termInput.trim()
    if (!trimmed) return

    if (trimmed.includes(',')) {
      const parts = trimmed.split(',').map((p) => p.trim()).filter(Boolean)
      parts.forEach((p) => addCustomTerm(p))
    } else {
      addCustomTerm(trimmed)
    }
    setTermInput('')
  }

  const handleAddReplacement = (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    const from = replaceFrom.trim()
    const to = replaceTo.trim()
    if (!from || !to || from === to) return
    addReplacementRule(from, to)
    setReplaceFrom('')
    setReplaceTo('')
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault()
      handleAddTerm()
    }
  }

  const activeCount =
    (customVocabulary.length > 0 ? 1 : 0) +
    (replacements.length > 0 ? 1 : 0) +
    (speakerDiarization ? 1 : 0) +
    (languagePreference !== 'auto' ? 1 : 0)

  return (
    <div className="rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-white/70 dark:bg-slate-900/60 backdrop-blur-md overflow-hidden transition-all shadow-2xs">
      {/* Accordion Header */}
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
        className="flex w-full items-center justify-between px-4 sm:px-5 py-3.5 text-left text-xs sm:text-sm font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors cursor-pointer"
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400">
            <SlidersHorizontal className="h-4 w-4" />
          </div>
          <span>Advanced Options</span>
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
              accuracyMode === 'accurate'
                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                : 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
            }`}
          >
            {accuracyMode === 'accurate' ? (
              <>
                <Target className="h-3 w-3" />
                <span>Khmer Accurate</span>
              </>
            ) : (
              <>
                <Zap className="h-3 w-3" />
                <span>Fast Mode</span>
              </>
            )}
          </span>

          {activeCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-blue-100/90 dark:bg-blue-950/80 px-2.5 py-0.5 text-[11px] font-bold text-blue-700 dark:text-blue-300">
              <Sparkles className="h-3 w-3" />
              <span>
                {activeCount} active
                {customVocabulary.length + replacements.length > 0
                  ? ` (${customVocabulary.length + replacements.length} glossary)`
                  : ''}
              </span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 text-slate-400 shrink-0">
          <span className="text-xs font-normal">{isOpen ? 'Hide' : 'Configure'}</span>
          {isOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </div>
      </button>

      {/* Expandable Drawer Body */}
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
            className="border-t border-slate-200/60 dark:border-slate-800 px-4 sm:px-5 py-4 space-y-5 text-xs sm:text-sm"
          >
            {/* 1. Khmer Accuracy & Speed Mode */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
                  <Target className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  <span>Accuracy & Speed Mode</span>
                </label>
                {saveBadge === 'saving' && (
                  <span className="text-[11px] text-slate-400">Saving…</span>
                )}
                {saveBadge === 'saved' && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="h-3 w-3" />
                    {sharedWithTelegram ? 'Synced to Web & Telegram' : 'Saved to account'}
                  </span>
                )}
                {saveBadge === 'idle' && sharedWithTelegram && (
                  <span className="text-[11px] text-slate-400">Synced with Telegram Bot</span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setAccuracyMode('accurate')}
                  className={`flex items-start gap-2.5 rounded-xl p-3 text-left transition-all cursor-pointer border ${
                    accuracyMode === 'accurate'
                      ? 'border-emerald-500 bg-emerald-50/80 dark:bg-emerald-950/40 ring-1 ring-emerald-500/20 shadow-2xs'
                      : 'border-slate-200/80 dark:border-slate-700 bg-white/70 dark:bg-slate-900/60 hover:bg-slate-100/70 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="mt-0.5 rounded-lg bg-emerald-100 dark:bg-emerald-900/60 p-1.5 text-emerald-700 dark:text-emerald-300">
                    <Target className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-bold text-slate-900 dark:text-white">Khmer Accurate</span>
                      <span className="rounded-full bg-emerald-600/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                        Recommended
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                      Prioritizes full Gemini 2.5 Flash + audio-grounded Khmer word check.
                    </p>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setAccuracyMode('fast')}
                  className={`flex items-start gap-2.5 rounded-xl p-3 text-left transition-all cursor-pointer border ${
                    accuracyMode === 'fast'
                      ? 'border-amber-500 bg-amber-50/80 dark:bg-amber-950/40 ring-1 ring-amber-500/20 shadow-2xs'
                      : 'border-slate-200/80 dark:border-slate-700 bg-white/70 dark:bg-slate-900/60 hover:bg-slate-100/70 dark:hover:bg-slate-800'
                  }`}
                >
                  <div className="mt-0.5 rounded-lg bg-amber-100 dark:bg-amber-900/60 p-1.5 text-amber-700 dark:text-amber-300">
                    <Zap className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <span className="text-xs font-bold text-slate-900 dark:text-white">Fast Mode</span>
                    <p className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                      Uses lowest-latency Flash-Lite models with single-pass decoding.
                    </p>
                  </div>
                </button>
              </div>

              {accuracyMode === 'accurate' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-0.5">
                  <label className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/70 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 px-3 py-2 cursor-pointer">
                    <span className="flex items-center gap-2 text-[11px] font-medium text-slate-700 dark:text-slate-300">
                      <BookOpenCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      <span>Re-listen &amp; verify Khmer words</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={khmerVerifyPass}
                      onChange={(e) => setKhmerVerifyPass(e.target.checked)}
                      className="h-4 w-4 rounded accent-emerald-600 cursor-pointer"
                    />
                  </label>

                  <label className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/70 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 px-3 py-2 cursor-pointer">
                    <span className="flex items-center gap-2 text-[11px] font-medium text-slate-700 dark:text-slate-300">
                      <AudioWaveform className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                      <span>Voice clarity filter (noisy clips)</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={audioClarityFilter}
                      onChange={(e) => setAudioClarityFilter(e.target.checked)}
                      className="h-4 w-4 rounded accent-blue-600 cursor-pointer"
                    />
                  </label>
                </div>
              )}
            </div>

            {/* 2. Saved Khmer Glossary & Auto-Replace Dictionary */}
            <div className="border-t border-slate-200/50 dark:border-slate-800/80 pt-4 space-y-3">
              <div className="flex items-center justify-between">
                <label className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
                  <Tag className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                  <span>Saved Vocabulary &amp; Auto-Fix Dictionary</span>
                </label>
                {(customVocabulary.length > 0 || replacements.length > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      useTranscriptStore.getState().setCustomVocabulary([])
                      useTranscriptStore.getState().setReplacements([])
                    }}
                    className="text-[11px] font-medium text-slate-400 hover:text-red-500 transition-colors cursor-pointer"
                  >
                    Clear glossary
                  </button>
                )}
              </div>
              <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                Add Khmer proper nouns, place names, or auto-fix word pairs so they are spelled right automatically on every transcript.
              </p>

              {/* Vocabulary Hint Input */}
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <input
                    type="text"
                    value={termInput}
                    onChange={(e) => setTermInput(e.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder="Vocabulary hint: e.g. រតនគិរី, ឦសាន, អគ្គិសនីកម្ពុជា"
                    className="font-khmer w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white/90 dark:bg-slate-900/90 px-3.5 py-2 text-xs sm:text-sm text-slate-900 dark:text-white outline-none transition-all placeholder:text-slate-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-100 dark:focus:ring-blue-900/40"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => handleAddTerm()}
                  disabled={!termInput.trim()}
                  className="apple-btn-primary flex items-center gap-1 rounded-xl px-3.5 py-2 text-xs font-bold text-white transition-all disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add</span>
                </button>
              </div>

              {customVocabulary.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {customVocabulary.map((term) => (
                    <span
                      key={term}
                      className="font-khmer inline-flex items-center gap-1.5 rounded-lg border border-blue-200 dark:border-blue-800/80 bg-blue-50/80 dark:bg-blue-950/60 px-2.5 py-1 text-xs font-semibold text-blue-800 dark:text-blue-200 shadow-2xs"
                    >
                      <span>{term}</span>
                      <button
                        type="button"
                        onClick={() => removeCustomTerm(term)}
                        className="rounded-full p-0.5 text-blue-500 hover:bg-blue-200/60 dark:hover:bg-blue-900/60 hover:text-blue-900 dark:hover:text-white transition-colors cursor-pointer"
                        title={`Remove ${term}`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {/* Quick Suggestions */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-slate-400 font-medium">Quick add:</span>
                {QUICK_SUGGESTIONS.map((suggestion) => {
                  const isAdded = customVocabulary.includes(suggestion)
                  return (
                    <button
                      key={suggestion}
                      type="button"
                      onClick={() => (isAdded ? removeCustomTerm(suggestion) : addCustomTerm(suggestion))}
                      className={`font-khmer inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                        isAdded
                          ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
                          : 'bg-slate-100/90 text-slate-600 hover:bg-slate-200/80 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                      }`}
                    >
                      <span>{suggestion}</span>
                      {isAdded ? <X className="h-2.5 w-2.5" /> : <Plus className="h-2.5 w-2.5 opacity-60" />}
                    </button>
                  )
                })}
              </div>

              {/* Auto-Replace Word Rules */}
              <div className="pt-2 space-y-2">
                <span className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  Auto-Replace Rules (always replace misheard word → correct word)
                </span>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <input
                    type="text"
                    value={replaceFrom}
                    onChange={(e) => setReplaceFrom(e.target.value)}
                    placeholder="Wrong word (e.g. បាយប្រែ)"
                    className="font-khmer flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/90 dark:bg-slate-900/90 px-3 py-1.5 text-xs text-slate-900 dark:text-white outline-none focus:border-emerald-500"
                  />
                  <ArrowRight className="hidden sm:block h-4 w-4 text-slate-400 shrink-0" />
                  <input
                    type="text"
                    value={replaceTo}
                    onChange={(e) => setReplaceTo(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        handleAddReplacement()
                      }
                    }}
                    placeholder="Correct word (e.g. បាក់បែក)"
                    className="font-khmer flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/90 dark:bg-slate-900/90 px-3 py-1.5 text-xs text-slate-900 dark:text-white outline-none focus:border-emerald-500"
                  />
                  <button
                    type="button"
                    onClick={() => handleAddReplacement()}
                    disabled={!replaceFrom.trim() || !replaceTo.trim() || replaceFrom.trim() === replaceTo.trim()}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-emerald-500/40 bg-emerald-50 dark:bg-emerald-950/50 px-3 py-1.5 text-xs font-bold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 disabled:opacity-40 cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>Save Rule</span>
                  </button>
                </div>

                {replacements.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {replacements.map((rule) => (
                      <span
                        key={rule.from}
                        className="font-khmer inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 dark:border-emerald-800/80 bg-emerald-50/70 dark:bg-emerald-950/50 px-2.5 py-1 text-xs font-medium text-emerald-900 dark:text-emerald-200"
                      >
                        <span className="line-through opacity-70">{rule.from}</span>
                        <ArrowRight className="h-3 w-3 opacity-60" />
                        <span className="font-semibold">{rule.to}</span>
                        <button
                          type="button"
                          onClick={() => removeReplacementRule(rule.from)}
                          className="rounded-full p-0.5 text-emerald-600 hover:bg-emerald-200/60 dark:hover:bg-emerald-900/60 transition-colors cursor-pointer"
                          title={`Remove rule ${rule.from}`}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* 3. Speaker Diarization Toggle */}
            <div className="border-t border-slate-200/50 dark:border-slate-800/80 pt-4 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <label
                  htmlFor="speaker-diarization-toggle"
                  className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200 cursor-pointer"
                >
                  <Users className="h-4 w-4 text-purple-600 dark:text-purple-400" />
                  <span>Speaker Diarization</span>
                </label>
                <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                  Detect and prefix distinct speakers (<code className="rounded bg-slate-100 dark:bg-slate-800 px-1 font-mono text-[10px]">Speaker 1:</code>, <code className="rounded bg-slate-100 dark:bg-slate-800 px-1 font-mono text-[10px]">Speaker 2:</code>) for meetings, conversations, and podcasts.
                </p>
              </div>

              <button
                id="speaker-diarization-toggle"
                type="button"
                role="switch"
                aria-checked={speakerDiarization}
                onClick={() => setSpeakerDiarization(!speakerDiarization)}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-purple-500 focus:ring-offset-2 ${
                  speakerDiarization ? 'bg-purple-600' : 'bg-slate-200 dark:bg-slate-700'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-md ring-0 transition duration-200 ease-in-out ${
                    speakerDiarization ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {/* 4. Language Preference Selector */}
            <div className="border-t border-slate-200/50 dark:border-slate-800/80 pt-4 space-y-2">
              <div className="flex items-center justify-between">
                <label className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
                  <Languages className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  <span>Language Pin &amp; Strict Detection</span>
                </label>
                <span className="text-[11px] text-slate-400">Default: Auto-Detect</span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                {[
                  { id: 'auto', label: 'Auto-Detect', sub: '50+ Languages' },
                  { id: 'khmer', label: 'Khmer Only', sub: 'ភាសាខ្មែរ សុទ្ធ' },
                  { id: 'english', label: 'English Only', sub: 'Native verbatim' },
                  { id: 'bilingual', label: 'Bilingual', sub: 'Khmer + English' }
                ].map((item) => {
                  const isSelected = languagePreference === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setLanguagePreference(item.id as 'auto' | 'khmer' | 'english' | 'bilingual')}
                      className={`flex flex-col items-start rounded-xl p-2.5 text-left transition-all cursor-pointer border ${
                        isSelected
                          ? 'border-emerald-500 bg-emerald-50/80 dark:bg-emerald-950/50 ring-1 ring-emerald-500/20 shadow-2xs'
                          : 'border-slate-200/80 dark:border-slate-700 bg-white/70 dark:bg-slate-900/60 hover:bg-slate-100/70 dark:hover:bg-slate-800'
                      }`}
                    >
                      <span className={`text-xs font-bold ${isSelected ? 'text-emerald-800 dark:text-emerald-200' : 'text-slate-800 dark:text-slate-200'}`}>
                        {item.label}
                      </span>
                      <span className="text-[10px] text-slate-400 dark:text-slate-400 mt-0.5">
                        {item.sub}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            {activeCount > 0 && (
              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={resetAdvancedOptions}
                  className="text-xs text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 underline transition-colors cursor-pointer"
                >
                  Reset to default settings
                </button>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
