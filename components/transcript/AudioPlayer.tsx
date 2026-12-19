'use client'

import { useEffect, useRef, useState } from 'react'
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  Gauge,
  Headphones,
  Upload
} from 'lucide-react'
import { formatTimestamp, hasKhmerScript } from '@/lib/transcript'

type AudioPlayerProps = {
  onAttachFile: (file: File) => void
  src?: string | null
  text?: string
  duration?: number
  currentTime: number
  seekRequest?: { time: number; sequence: number }
  onSeek: (time: number) => void
  onTimeUpdate: (time: number) => void
}

const PLAYBACK_SPEEDS = [0.75, 1.0, 1.25, 1.5, 2.0]

export default function AudioPlayer({
  onAttachFile,
  src,
  text,
  duration = 0,
  currentTime,
  seekRequest,
  onSeek,
  onTimeUpdate
}: AudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const synthRef = useRef<SpeechSynthesisUtterance | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const volumeRef = useRef<HTMLDivElement | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [playbackSpeed, setPlaybackSpeed] = useState(1.0)
  const [isMuted, setIsMuted] = useState(false)
  const [volume, setVolume] = useState(1.0)
  const [audioDuration, setAudioDuration] = useState(duration || 60)
  const [showVolumeSlider, setShowVolumeSlider] = useState(false)
  const [hasMatchingTtsVoice, setHasMatchingTtsVoice] = useState(false)

  const hasNativeAudio = Boolean(src)
  const isKhmerText = hasKhmerScript(text)

  useEffect(() => {
    if (duration > 0) {
      setAudioDuration(duration)
    }
  }, [duration])

  // Check whether the browser actually has a matching speech voice (especially for Khmer)
  useEffect(() => {
    if (hasNativeAudio || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      setHasMatchingTtsVoice(false)
      return
    }
    const checkVoices = () => {
      const voices = window.speechSynthesis.getVoices()
      const matched = voices.some((v) =>
        isKhmerText ? v.lang.toLowerCase().startsWith('km') : v.lang.toLowerCase().startsWith('en')
      )
      setHasMatchingTtsVoice(matched)
    }
    checkVoices()
    window.speechSynthesis.addEventListener?.('voiceschanged', checkVoices)
    return () => {
      window.speechSynthesis.removeEventListener?.('voiceschanged', checkVoices)
    }
  }, [hasNativeAudio, isKhmerText])

  // Close click-toggled volume popover on outside click / Escape
  useEffect(() => {
    if (!showVolumeSlider) return
    const onPointerDown = (event: PointerEvent) => {
      if (!volumeRef.current?.contains(event.target as Node)) setShowVolumeSlider(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowVolumeSlider(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [showVolumeSlider])

  // Stop any active SpeechSynthesis on unmount
  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel()
      }
    }
  }, [])

  const stopSpeechSynthesis = () => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel()
    }
    synthRef.current = null
  }

  const startSpeechSynthesis = (targetTime: number) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window) || !text) return
    window.speechSynthesis.cancel()

    const cleanText = text.trim()
    if (!cleanText) return

    const progressRatio = audioDuration > 0 ? Math.min(1, Math.max(0, targetTime / audioDuration)) : 0
    const startCharIndex = Math.floor(progressRatio * cleanText.length)
    const textToSpeak = cleanText.slice(startCharIndex).trim()
    if (!textToSpeak) return

    const utterance = new SpeechSynthesisUtterance(textToSpeak)
    utterance.rate = playbackSpeed

    const voices = window.speechSynthesis.getVoices()
    const voice = voices.find((v) =>
      isKhmerText ? v.lang.toLowerCase().startsWith('km') : v.lang.toLowerCase().startsWith('en')
    )
    if (voice) utterance.voice = voice

    utterance.onboundary = (e) => {
      if (e.name === 'word' && cleanText.length > 0) {
        const approxRatio = Math.min(1, (startCharIndex + e.charIndex) / cleanText.length)
        onTimeUpdate(Math.min(audioDuration, approxRatio * audioDuration))
      }
    }

    utterance.onend = () => {
      setIsPlaying(false)
      onTimeUpdate(audioDuration)
    }

    utterance.onerror = (err) => {
      if (err.error !== 'interrupted' && err.error !== 'canceled') {
        console.warn('SpeechSynthesis error:', err)
      }
      setIsPlaying(false)
    }

    synthRef.current = utterance
    window.speechSynthesis.speak(utterance)
  }

  // Native Audio Event Handlers
  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !hasNativeAudio) return

    const handleLoadedMetadata = () => {
      if (audio.duration && Number.isFinite(audio.duration) && audio.duration > 0) {
        setAudioDuration(audio.duration)
      }
    }

    const handleTimeUpdate = () => {
      onTimeUpdate(audio.currentTime)
    }

    let frame = 0
    let lastUpdate = 0
    const tick = (now: number) => {
      if (audio.paused || audio.ended) return
      if (now - lastUpdate >= 32) {
        onTimeUpdate(audio.currentTime)
        lastUpdate = now
      }
      frame = requestAnimationFrame(tick)
    }

    const handleEnded = () => {
      cancelAnimationFrame(frame)
      handleTimeUpdate()
      setIsPlaying(false)
    }

    const handlePlay = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(tick)
      setIsPlaying(true)
    }

    const handlePause = () => {
      cancelAnimationFrame(frame)
      handleTimeUpdate()
      setIsPlaying(false)
    }

    audio.addEventListener('loadedmetadata', handleLoadedMetadata)
    audio.addEventListener('timeupdate', handleTimeUpdate)
    audio.addEventListener('ended', handleEnded)
    audio.addEventListener('play', handlePlay)
    audio.addEventListener('pause', handlePause)
    if (!audio.paused) handlePlay()

    return () => {
      cancelAnimationFrame(frame)
      audio.removeEventListener('loadedmetadata', handleLoadedMetadata)
      audio.removeEventListener('timeupdate', handleTimeUpdate)
      audio.removeEventListener('ended', handleEnded)
      audio.removeEventListener('play', handlePlay)
      audio.removeEventListener('pause', handlePause)
    }
  }, [hasNativeAudio, onTimeUpdate, src])

  // Only explicit seek requests may change playback position. Clock updates never seek.
  useEffect(() => {
    if (!seekRequest) return
    const audio = audioRef.current
    if (audio && hasNativeAudio) audio.currentTime = seekRequest.time
    else if (isPlaying && hasMatchingTtsVoice) startSpeechSynthesis(seekRequest.time)
    // Playback state is intentionally excluded: pressing Play must not reapply an old seek.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekRequest, hasNativeAudio, src])

  const canPlay = hasNativeAudio || hasMatchingTtsVoice

  // Keyboard Shortcuts: Space (play/pause), ArrowLeft/Right (-5s/+5s)
  useEffect(() => {
    if (!canPlay) return
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (
        e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey ||
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.closest('button, select, summary, a') ||
        target.isContentEditable
      ) {
        return
      }

      if (e.code === 'Space') {
        e.preventDefault()
        togglePlay()
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault()
        handleSkip(-5)
      } else if (e.code === 'ArrowRight') {
        e.preventDefault()
        handleSkip(5)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [canPlay, isPlaying, hasNativeAudio, audioDuration, currentTime]) // eslint-disable-line react-hooks/exhaustive-deps

  const togglePlay = () => {
    if (hasNativeAudio && audioRef.current) {
      if (isPlaying) {
        audioRef.current.pause()
        setIsPlaying(false)
      } else {
        audioRef.current.play().catch((err) => {
          console.warn('Native audio playback could not start:', err)
        })
      }
    } else if (hasMatchingTtsVoice) {
      if (isPlaying) {
        stopSpeechSynthesis()
        setIsPlaying(false)
      } else {
        startSpeechSynthesis(currentTime)
        setIsPlaying(true)
      }
    }
  }

  const handleSkip = (seconds: number) => {
    const newTime = Math.max(0, Math.min(audioDuration, currentTime + seconds))
    onSeek(newTime)
  }

  const handleScrubberChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newTime = Number.parseFloat(e.target.value)
    onSeek(newTime)
  }

  const cycleSpeed = () => {
    const currentIndex = PLAYBACK_SPEEDS.indexOf(playbackSpeed)
    const nextSpeed = PLAYBACK_SPEEDS[(currentIndex + 1) % PLAYBACK_SPEEDS.length]
    setPlaybackSpeed(nextSpeed)
    if (hasNativeAudio && audioRef.current) {
      audioRef.current.playbackRate = nextSpeed
    } else if (isPlaying && hasMatchingTtsVoice) {
      startSpeechSynthesis(currentTime)
    }
  }

  const handleAttachFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    onAttachFile(file)
    stopSpeechSynthesis()
    setIsPlaying(false)
  }

  const toggleMute = () => {
    if (hasNativeAudio && audioRef.current) {
      audioRef.current.muted = !isMuted
      setIsMuted(!isMuted)
    }
  }

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newVol = Number.parseFloat(e.target.value)
    setVolume(newVol)
    if (hasNativeAudio && audioRef.current) {
      audioRef.current.volume = newVol
      if (newVol === 0) {
        audioRef.current.muted = true
        setIsMuted(true)
      } else if (isMuted) {
        audioRef.current.muted = false
        setIsMuted(false)
      }
    }
  }

  const displayTotal = audioDuration > 0 ? audioDuration : duration || 60
  const progressPercent = displayTotal > 0 ? Math.min(100, (currentTime / displayTotal) * 100) : 0

  // Compact single-line attach bar when no native audio is present and browser lacks a matching TTS voice
  if (!hasNativeAudio && !hasMatchingTtsVoice) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-slate-600 dark:text-slate-300 sm:rounded-2xl sm:border sm:border-slate-200/80 sm:bg-white/80 sm:px-4 sm:py-2.5 sm:dark:border-slate-800 sm:dark:bg-slate-900/70">
        <div className="flex items-center gap-2 min-w-0">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
            <Headphones className="h-3.5 w-3.5" />
          </span>
          <span className="truncate text-xs text-slate-500 dark:text-slate-400">
            No audio attached — attach original audio for synchronized playback.
          </span>
        </div>
        <div className="shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,video/*"
            className="hidden"
            onChange={handleAttachFile}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
            title="Attach original audio or video file from your computer"
          >
            <Upload className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
            <span>Attach Audio</span>
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="px-3 py-2 sm:rounded-2xl sm:border sm:border-slate-200/80 sm:bg-white/90 sm:px-4 sm:py-2.5 sm:shadow-2xs sm:dark:border-slate-800 sm:dark:bg-slate-900/80">
      {hasNativeAudio && src && (
        <audio
          ref={audioRef}
          src={src}
          preload="auto"
          playsInline
        />
      )}

      {!hasNativeAudio && (
        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*,video/*"
          className="hidden"
          onChange={handleAttachFile}
        />
      )}

      <div className="flex items-center gap-2 sm:gap-3">
        {/* Skip Back 5s (desktop) */}
        <button
          type="button"
          onClick={() => handleSkip(-5)}
          className="hidden rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-950 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white sm:inline-flex cursor-pointer"
          title="Skip back 5 seconds (Left Arrow)"
          aria-label="Skip back 5 seconds"
        >
          <RotateCcw className="h-4 w-4" />
        </button>

        {/* Play / Pause Primary Button */}
        <button
          type="button"
          onClick={togglePlay}
          className="apple-btn-primary flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white shadow-sm shadow-blue-500/20 transition-transform active:scale-95 sm:h-10 sm:w-10 cursor-pointer"
          aria-label={isPlaying ? 'Pause' : 'Play'}
          title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
        >
          {isPlaying ? <Pause className="h-4 w-4 fill-white" /> : <Play className="h-4 w-4 fill-white ml-0.5" />}
        </button>

        {/* Skip Forward 5s (desktop) */}
        <button
          type="button"
          onClick={() => handleSkip(5)}
          className="hidden rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-950 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white sm:inline-flex cursor-pointer"
          title="Skip forward 5 seconds (Right Arrow)"
          aria-label="Skip forward 5 seconds"
        >
          <RotateCw className="h-4 w-4" />
        </button>

        {/* Scrubber and Time Indicators */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2.5">
          <span className="shrink-0 text-right font-mono text-[10px] font-bold text-slate-800 tabular-nums dark:text-slate-200 sm:w-11 sm:text-xs">
            {formatTimestamp(currentTime)}
          </span>

          <div className="relative flex min-w-0 flex-1 items-center">
            <input
              type="range"
              min="0"
              max={displayTotal || 100}
              step="0.1"
              value={currentTime}
              onChange={handleScrubberChange}
              aria-label="Playback position"
              className="h-2 w-full min-w-0 cursor-pointer appearance-none rounded-full bg-slate-200/80 accent-blue-600 focus-visible:ring-2 focus-visible:ring-blue-500 dark:bg-slate-700/80"
              style={{
                background: `linear-gradient(to right, #0071e3 ${progressPercent}%, rgba(203, 213, 225, 0.6) ${progressPercent}%)`
              }}
            />
          </div>

          <span className="shrink-0 font-mono text-[10px] font-semibold text-slate-500 tabular-nums dark:text-slate-400 sm:w-11 sm:text-xs">
            {formatTimestamp(displayTotal)}
          </span>
        </div>

        {/* Speed Selector */}
        <button
          type="button"
          onClick={cycleSpeed}
          className="flex min-h-9 min-w-9 shrink-0 items-center justify-center gap-1 rounded-full border border-slate-200/80 bg-white/90 px-2 text-xs font-bold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700 sm:min-h-0 sm:px-2.5 sm:py-1.5 cursor-pointer"
          title="Change playback speed"
        >
          <Gauge className="hidden h-3.5 w-3.5 text-blue-600 dark:text-blue-400 sm:block" />
          <span>{playbackSpeed}x</span>
        </button>

        {/* Attach Audio shortcut when running browser TTS */}
        {!hasNativeAudio && (
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="hidden sm:inline-flex shrink-0 items-center gap-1 rounded-full border border-slate-200/80 bg-slate-50 px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700 cursor-pointer"
            title="Attach original audio or video file for exact word sync"
          >
            <Upload className="h-3 w-3 text-blue-500" />
            <span>Attach Audio</span>
          </button>
        )}

        {/* Click-toggled Volume Control (native audio only) */}
        {hasNativeAudio && (
          <div ref={volumeRef} className="relative hidden items-center sm:flex">
            <button
              type="button"
              onClick={() => setShowVolumeSlider((open) => !open)}
              aria-expanded={showVolumeSlider}
              aria-label="Volume control"
              className="rounded-full p-1.5 text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              title="Volume"
            >
              {isMuted || volume === 0 ? <VolumeX className="h-4 w-4 text-red-500" /> : <Volume2 className="h-4 w-4" />}
            </button>

            {showVolumeSlider && (
              <div className="absolute right-0 bottom-full mb-2 flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-2.5 py-2 shadow-lg dark:border-slate-700 dark:bg-slate-800 z-30">
                <button
                  type="button"
                  onClick={toggleMute}
                  className="text-slate-500 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white cursor-pointer"
                  title={isMuted ? 'Unmute' : 'Mute'}
                  aria-label={isMuted ? 'Unmute' : 'Mute'}
                >
                  {isMuted || volume === 0 ? <VolumeX className="h-3.5 w-3.5 text-red-500" /> : <Volume2 className="h-3.5 w-3.5" />}
                </button>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  aria-label="Volume level"
                  value={isMuted ? 0 : volume}
                  onChange={handleVolumeChange}
                  className="h-1.5 w-20 cursor-pointer appearance-none rounded-full bg-slate-200 accent-blue-600 dark:bg-slate-700"
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
