'use client'

import { Suspense, useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import {
  CheckCircle2,
  Link2,
  Loader2,
  Send,
  ShieldCheck,
  AlertCircle,
  ArrowRight,
  Unlink
} from 'lucide-react'

type LinkStatusResponse = {
  authenticated: boolean
  email?: string | null
  linked: { telegramUserId: string } | null
  preview: { displayName: string; username: string | null; expiresAt: string } | null
}

function LinkTelegramContent() {
  const searchParams = useSearchParams()
  const tokenParam = searchParams.get('token')?.trim() || ''

  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState<LinkStatusResponse | null>(null)
  const [codeInput, setCodeInput] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [unlinking, setUnlinking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<{
    displayName: string
    username?: string
    migratedTranscriptsCount: number
  } | null>(null)

  useEffect(() => {
    let active = true
    const url = tokenParam
      ? `/api/telegram/link?token=${encodeURIComponent(tokenParam)}`
      : '/api/telegram/link'
    fetch(url, { cache: 'no-store' })
      .then((r) => r.json())
      .then((data: LinkStatusResponse) => {
        if (active) setStatus(data)
      })
      .catch(() => {
        if (active) setError('Unable to load link status. Please refresh.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [tokenParam])

  const handleConfirm = async (payload: { token?: string; code?: string }) => {
    setSubmitting(true)
    setError(null)
    try {
      const res = await fetch('/api/telegram/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || 'Could not link Telegram account.')
      }
      setSuccess({
        displayName: data.displayName || 'Telegram Account',
        username: data.username,
        migratedTranscriptsCount: data.migratedTranscriptsCount || 0
      })
      setStatus((prev) =>
        prev ? { ...prev, linked: { telegramUserId: data.telegramUserId } } : prev
      )
    } catch (err: any) {
      setError(err?.message || 'Unable to connect Telegram account.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleUnlink = async () => {
    setUnlinking(true)
    setError(null)
    try {
      const res = await fetch('/api/telegram/link', { method: 'DELETE' })
      if (!res.ok) throw new Error('Unable to unlink Telegram account.')
      setStatus((prev) => (prev ? { ...prev, linked: null } : prev))
      setSuccess(null)
    } catch (err: any) {
      setError(err?.message || 'Unable to disconnect Telegram.')
    } finally {
      setUnlinking(false)
    }
  }

  const callbackPath = tokenParam
    ? `/link-telegram?token=${encodeURIComponent(tokenParam)}`
    : '/link-telegram'

  return (
    <main className="mx-auto max-w-lg px-4 py-12 sm:py-16">
      <div className="apple-glass rounded-3xl border border-slate-200/80 dark:border-slate-800 p-6 sm:p-8 shadow-xl space-y-6">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-sky-100 dark:bg-sky-950/70 text-sky-600 dark:text-sky-400">
            <Send className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg sm:text-xl font-bold tracking-tight text-slate-950 dark:text-white">
              Connect Telegram to Web Account
            </h1>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
              Sync Telegram transcripts, history, and Khmer glossary into your account.
            </p>
          </div>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-10 text-slate-500 gap-2 text-sm">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Checking connection status…</span>
          </div>
        ) : success ? (
          <div className="space-y-4">
            <div className="rounded-2xl border border-emerald-200 dark:border-emerald-800/80 bg-emerald-50/80 dark:bg-emerald-950/40 p-4 space-y-2">
              <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-300 font-semibold text-sm">
                <CheckCircle2 className="h-5 w-5 shrink-0" />
                <span>Telegram Connected Successfully!</span>
              </div>
              <p className="text-xs sm:text-sm text-emerald-900/80 dark:text-emerald-200/90 leading-relaxed">
                <strong>{success.displayName}</strong>
                {success.username ? ` (@${success.username})` : ''} is now linked to{' '}
                <strong>{status?.email}</strong>.
                {success.migratedTranscriptsCount > 0 && (
                  <>
                    {' '}
                    Moved <strong>{success.migratedTranscriptsCount}</strong> past Telegram{' '}
                    {success.migratedTranscriptsCount === 1 ? 'transcript' : 'transcripts'} into your Web History.
                  </>
                )}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link
                href="/history"
                className="apple-btn-primary inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-semibold text-white"
              >
                <span>Open Web History</span>
                <ArrowRight className="h-4 w-4" />
              </Link>
              <Link
                href="/transcribe"
                className="inline-flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 px-4 py-2.5 text-sm font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                Transcriber
              </Link>
            </div>
          </div>
        ) : !status?.authenticated ? (
          <div className="space-y-4">
            {status?.preview && (
              <div className="rounded-2xl border border-sky-200/80 dark:border-sky-800/70 bg-sky-50/70 dark:bg-sky-950/40 p-4 text-xs sm:text-sm text-slate-700 dark:text-slate-200">
                Ready to link Telegram account{' '}
                <strong>{status.preview.displayName}</strong>
                {status.preview.username ? ` (@${status.preview.username})` : ''}. Sign in first so we know which Web History to connect it to.
              </div>
            )}
            <Link
              href={`/login?callbackUrl=${encodeURIComponent(callbackPath)}`}
              className="apple-btn-primary flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold text-white"
            >
              <ShieldCheck className="h-4 w-4" />
              <span>Sign in to Connect Telegram</span>
            </Link>
          </div>
        ) : (
          <div className="space-y-5">
            {error && (
              <div className="flex items-start gap-2 rounded-xl border border-red-200 dark:border-red-800 bg-red-50/80 dark:bg-red-950/40 p-3 text-xs sm:text-sm text-red-700 dark:text-red-300">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <div className="rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/60 p-4 text-xs sm:text-sm space-y-1">
              <div className="text-slate-500 dark:text-slate-400">Signed in as</div>
              <div className="font-semibold text-slate-900 dark:text-white">{status.email}</div>
              {status.linked && (
                <div className="pt-2 flex items-center justify-between gap-2 border-t border-slate-200/70 dark:border-slate-800 mt-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Telegram ID {status.linked.telegramUserId} connected
                  </span>
                  <button
                    type="button"
                    disabled={unlinking}
                    onClick={() => void handleUnlink()}
                    className="inline-flex items-center gap-1 text-xs font-medium text-red-600 hover:underline disabled:opacity-50 cursor-pointer"
                  >
                    <Unlink className="h-3 w-3" />
                    {unlinking ? 'Unlinking…' : 'Unlink'}
                  </button>
                </div>
              )}
            </div>

            {tokenParam ? (
              status.preview ? (
                <div className="space-y-3">
                  <div className="rounded-2xl border border-sky-200 dark:border-sky-800/80 bg-sky-50/70 dark:bg-sky-950/40 p-4 space-y-1">
                    <div className="text-xs font-medium text-sky-700 dark:text-sky-300">Telegram Account Ready</div>
                    <div className="text-sm font-bold text-slate-900 dark:text-white">
                      {status.preview.displayName}
                      {status.preview.username ? ` (@${status.preview.username})` : ''}
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Past Telegram transcripts will automatically move into your Web History.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handleConfirm({ token: tokenParam })}
                    className="apple-btn-primary flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold text-white disabled:opacity-60 cursor-pointer"
                  >
                    {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
                    <span>{submitting ? 'Linking…' : 'Confirm & Link Telegram Account'}</span>
                  </button>
                </div>
              ) : (
                <div className="rounded-2xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/40 p-4 text-xs sm:text-sm text-amber-800 dark:text-amber-200">
                  This connect link has expired or was already used. Send <code>/link</code> in the Telegram bot to generate a fresh link or 6-digit code.
                </div>
              )
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  if (codeInput.replace(/\D/g, '').length === 6) {
                    void handleConfirm({ code: codeInput })
                  }
                }}
                className="space-y-3"
              >
                <label className="block text-xs sm:text-sm font-semibold text-slate-800 dark:text-slate-200">
                  Enter 6-Digit Code from Telegram (<code className="font-mono">/link</code>)
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={codeInput}
                    onChange={(e) => setCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="123456"
                    className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-2.5 text-center font-mono text-lg tracking-[0.35em] text-slate-900 dark:text-white outline-none focus:border-blue-500"
                  />
                  <button
                    type="submit"
                    disabled={submitting || codeInput.length !== 6}
                    className="apple-btn-primary inline-flex items-center gap-1.5 rounded-xl px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-40 cursor-pointer"
                  >
                    {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
                    <span>Connect</span>
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>
    </main>
  )
}

export default function LinkTelegramPage() {
  return (
    <Suspense
      fallback={
        <main className="mx-auto max-w-lg px-4 py-16 text-center text-sm text-slate-500">
          Loading…
        </main>
      }
    >
      <LinkTelegramContent />
    </Suspense>
  )
}
