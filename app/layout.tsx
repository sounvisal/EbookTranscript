import type { Metadata } from 'next'
import localFont from 'next/font/local'
import './globals.css'
import NavBar from '@/components/layout/NavBar'
import Footer from '@/components/layout/Footer'
import { Providers } from '@/components/providers/SessionProvider'
import { Analytics } from '@vercel/analytics/next'

const inter = localFont({
  src: '../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  weight: '100 900',
  display: 'swap',
  variable: '--font-inter'
})

const notoSansKhmer = localFont({
  src: '../node_modules/@fontsource-variable/noto-sans-khmer/files/noto-sans-khmer-khmer-wght-normal.woff2',
  weight: '100 900',
  display: 'swap',
  variable: '--font-khmer'
})

export const metadata: Metadata = {
  title: 'Signal — AI Transcription',
  description: 'Fast, clear transcripts from audio and video.',
  icons: {
    icon: '/logo.png',
    shortcut: '/logo.png',
    apple: '/logo.png',
  },
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${notoSansKhmer.variable}`}>
      <body className="flex min-h-screen flex-col font-body antialiased bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
        <Providers>
          <NavBar />
          <main className="flex-1">{children}</main>
          <Footer />
        </Providers>
        <Analytics />
      </body>
    </html>
  )
}
