'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useSession, signIn, signOut } from 'next-auth/react'
import Image from 'next/image'
import { Sparkles, ShieldCheck, ChevronDown, Clock, History, LogOut, Infinity as InfinityIcon } from 'lucide-react'
import ThemeToggle from '@/components/layout/ThemeToggle'
import { useTranscriptStore } from '@/store/transcriptStore'

type QuotaInfo = {
  available: boolean
  isAdmin?: boolean
  usedMinutes?: number
  limitMinutes?: number | null
  remainingMinutes?: number | null
}

export default function NavBar() {
  const { data: session } = useSession()
  const pathname = usePathname()
  const [accountOpen, setAccountOpen] = useState(false)
  const [quota, setQuota] = useState<QuotaInfo | null>(null)
  const [quotaLoading, setQuotaLoading] = useState(false)
  const accountRef = useRef<HTMLDivElement>(null)

  const isActive = (href: string) =>
    href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`)

  const linkClass = (href: string) =>
    `relative rounded-full px-3 sm:px-4 py-1.5 text-xs sm:text-sm font-medium transition-colors duration-150 ${
      isActive(href)
        ? 'bg-slate-900 text-white dark:bg-blue-600 shadow-xs'
        : 'text-slate-600 hover:text-slate-950 dark:text-slate-300 dark:hover:text-white hover:bg-slate-100/70 dark:hover:bg-slate-800/70'
    }`

  useEffect(() => {
    if (!accountOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (!accountRef.current?.contains(event.target as Node)) setAccountOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAccountOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [accountOpen])

  const handleToggleAccount = () => {
    const next = !accountOpen
    setAccountOpen(next)
    if (next && session?.user && !quotaLoading) {
      setQuotaLoading(true)
      fetch('/api/quota', { cache: 'no-store' })
        .then((res) => (res.ok ? res.json() : { available: false }))
        .then((data: QuotaInfo) => setQuota(data))
        .catch(() => setQuota({ available: false }))
        .finally(() => setQuotaLoading(false))
    }
  }

  const displayName = session?.user?.name?.trim() || session?.user?.email?.split('@')[0] || 'Account'
  const userInitial = displayName.charAt(0).toUpperCase() || 'U'
  const quotaPct =
    quota?.available && !quota.isAdmin && quota.limitMinutes
      ? Math.min(100, Math.round(((quota.usedMinutes || 0) / quota.limitMinutes) * 100))
      : 0

  return (
    <nav className="sticky top-0 z-40 border-b border-slate-200/60 bg-white/85 backdrop-blur-md dark:border-slate-800/60 dark:bg-slate-950/85 transition-colors">
      <div className="mx-auto grid min-h-16 max-w-6xl grid-cols-[1fr_auto] items-center gap-3 px-4 py-3 sm:px-6 md:grid-cols-[auto_1fr_auto]">
        {/* Brand */}
        <Link href="/" className="flex items-center gap-2.5 group">
          <div className="relative flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-b from-blue-50 to-blue-100/60 dark:from-blue-950/80 dark:to-blue-900/40 p-1.5 shadow-xs ring-1 ring-black/5 dark:ring-white/10 transition-transform duration-200 group-hover:scale-105">
            <Image src="/logo.png" alt="Signal" width={32} height={32} className="h-full w-full object-contain" />
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-base sm:text-lg font-bold tracking-tight text-slate-950 dark:text-white">Signal</span>
            <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-600 dark:bg-blue-950/60 dark:text-blue-400 ring-1 ring-blue-500/10">
              <Sparkles className="h-2.5 w-2.5" /> AI
            </span>
          </div>
        </Link>

        {/* Navigation items & Auth & Theme */}
        <div className="contents">
          <div className="col-span-2 row-start-2 flex min-w-0 items-center overflow-x-auto whitespace-nowrap rounded-full bg-slate-100/80 dark:bg-slate-900/80 p-1 ring-1 ring-slate-200/50 dark:ring-slate-800/50 md:col-span-1 md:row-start-auto md:justify-self-end">
            <Link href="/" className={linkClass('/')}>Home</Link>
            <Link
              href="/transcribe"
              onClick={() => {
                const { status, resetAll } = useTranscriptStore.getState()
                if (status === 'complete' || status === 'error') {
                  resetAll()
                }
              }}
              className={linkClass('/transcribe')}
            >
              Transcribe
            </Link>
            <Link href="/download" className={linkClass('/download')}>Download</Link>
            <Link href="/history" className={linkClass('/history')}>History</Link>
            <Link href="/formats" className={linkClass('/formats')}>Formats</Link>
            {session?.user?.role === 'admin' && (
              <Link href="/admin" className={linkClass('/admin')}>
                <span className="flex items-center gap-1">
                  <ShieldCheck className="h-3.5 w-3.5" /> Admin
                </span>
              </Link>
            )}
          </div>

          <div className="flex items-center gap-1.5 whitespace-nowrap sm:gap-2.5">
            <ThemeToggle />

            {session ? (
              <>
                <div ref={accountRef} className="relative">
                  <button
                    type="button"
                    aria-expanded={accountOpen}
                    aria-label="Account and daily quota"
                    onClick={handleToggleAccount}
                    className="inline-flex items-center gap-1.5 rounded-full border border-slate-200/80 dark:border-slate-700/80 bg-white/90 dark:bg-slate-900/90 py-1 pl-1 pr-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 shadow-2xs transition-colors hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    title="View account & daily quota"
                  >
                    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-gradient-to-br from-blue-600 to-indigo-600 text-[11px] font-bold text-white">
                      {userInitial}
                    </span>
                    <span className="hidden max-w-[96px] truncate sm:inline">{displayName}</span>
                    <ChevronDown className={`h-3 w-3 text-slate-400 transition-transform ${accountOpen ? 'rotate-180' : ''}`} />
                  </button>

                  {accountOpen && (
                    <div className="absolute right-0 top-full z-50 mt-2 w-64 rounded-2xl border border-slate-200/90 dark:border-slate-700/80 bg-white/95 dark:bg-slate-900/95 p-3.5 shadow-xl backdrop-blur-xl">
                      <div className="flex items-center gap-2.5 border-b border-slate-100 dark:border-slate-800 pb-3">
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 to-indigo-600 text-sm font-bold text-white">
                          {userInitial}
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-xs font-bold text-slate-900 dark:text-white">{displayName}</p>
                          {session.user?.email && (
                            <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">{session.user.email}</p>
                          )}
                        </div>
                      </div>

                      <div className="py-3 border-b border-slate-100 dark:border-slate-800 space-y-1.5">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="inline-flex items-center gap-1 font-semibold text-slate-600 dark:text-slate-300">
                            <Clock className="h-3 w-3 text-blue-500" /> Daily Quota
                          </span>
                          {quotaLoading ? (
                            <span className="text-slate-400">Checking…</span>
                          ) : quota?.available ? (
                            quota.isAdmin ? (
                              <span className="inline-flex items-center gap-1 font-semibold text-emerald-600 dark:text-emerald-400">
                                <InfinityIcon className="h-3.5 w-3.5" /> Unlimited
                              </span>
                            ) : (
                              <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                                {quota.usedMinutes?.toFixed(1)} / {quota.limitMinutes}m
                              </span>
                            )
                          ) : (
                            <span className="text-slate-400">Unavailable</span>
                          )}
                        </div>
                        {quota?.available && !quota.isAdmin && quota.limitMinutes && (
                          <>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                              <div
                                style={{ width: `${quotaPct}%` }}
                                className={`h-full rounded-full transition-all ${
                                  quotaPct >= 90 ? 'bg-rose-500' : quotaPct >= 70 ? 'bg-amber-500' : 'bg-blue-600'
                                }`}
                              />
                            </div>
                            <p className="text-[10px] text-slate-500 dark:text-slate-400">
                              {quota.remainingMinutes?.toFixed(1)} mins remaining today (resets midnight ICT)
                            </p>
                          </>
                        )}
                      </div>

                      <div className="pt-2 space-y-1">
                        <Link
                          href="/history"
                          onClick={() => setAccountOpen(false)}
                          className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                        >
                          <History className="h-3.5 w-3.5 text-slate-400" />
                          <span>Saved Transcripts</span>
                        </Link>
                        <button
                          type="button"
                          onClick={() => signOut()}
                          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                        >
                          <LogOut className="h-3.5 w-3.5" />
                          <span>Sign out of Signal</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <button
                  onClick={() => signOut()}
                  className="rounded-full border border-slate-200/80 dark:border-slate-700 bg-white/90 dark:bg-slate-900/90 px-3 sm:px-3.5 py-1.5 text-xs sm:text-sm font-medium text-slate-700 dark:text-slate-200 shadow-xs transition-all hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-950 dark:hover:text-white active:scale-95 cursor-pointer"
                >
                  Sign out
                </button>
              </>
            ) : (
              <button
                onClick={() => signIn()}
                className="apple-btn-primary rounded-full px-4 py-1.5 text-xs sm:text-sm font-semibold text-white transition-all active:scale-95 cursor-pointer"
              >
                Sign in
              </button>
            )}
          </div>
        </div>
      </div>
    </nav>
  )
}
