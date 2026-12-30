export type TelegramCaptionDirectives = {
  languagePreference?: 'khmer' | 'english' | 'bilingual'
  accuracyMode?: 'fast' | 'accurate'
  speakerDiarization?: boolean
  translateTo?: 'Khmer' | 'English'
  badges: string[]
}

/**
 * Parses quick caption directives attached to Telegram audio, voice, video, or document uploads.
 * Examples:
 * - "khmer" / "kh" / "ខ្មែរ" -> force Khmer script
 * - "english" / "en" -> force English
 * - "bilingual" -> Khmer + English mixed
 * - "fast" / "accurate" -> override Accuracy Mode for this file
 * - "speakers" / "speaker" / "diarize" -> enable speaker diarization labels
 * - "translate kh" / "translate to khmer" / "បកប្រែខ្មែរ" -> transcribe + auto-translate to Khmer
 * - "translate en" / "translate to english" / "បកប្រែអង់គ្លេស" -> transcribe + auto-translate to English
 */
export function parseTelegramCaptionCommands(caption?: string | null): TelegramCaptionDirectives {
  const result: TelegramCaptionDirectives = { badges: [] }
  const raw = (caption || '').trim()
  if (!raw) return result

  // 1. Extract & strip translation commands first so "translate kh" does NOT mistakenly force input language to Khmer
  let remainder = raw

  const translateKhRegex = /(?:^|[\s,;|/])(?:translate(?:\s+(?:to|into))?|trans|បកប្រែ(?:ជា|ទៅ)?)\s*(?:khmer|kh|km|ខ្មែរ|ភាសាខ្មែរ)(?=$|[\s,;|.!])/i
  const translateEnRegex = /(?:^|[\s,;|/])(?:translate(?:\s+(?:to|into))?|trans|បកប្រែ(?:ជា|ទៅ)?)\s*(?:english|en|eng|អង់គ្លេស|ភាសាអង់គ្លេស)(?=$|[\s,;|.!])/i

  if (translateKhRegex.test(remainder)) {
    result.translateTo = 'Khmer'
    remainder = remainder.replace(translateKhRegex, ' ')
  } else if (translateEnRegex.test(remainder)) {
    result.translateTo = 'English'
    remainder = remainder.replace(translateEnRegex, ' ')
  }

  // 2. Accuracy mode overrides
  if (/(?:^|[\s,;|/])(?:fast|lite|speed|quick)(?=$|[\s,;|.!])/i.test(remainder)) {
    result.accuracyMode = 'fast'
  } else if (/(?:^|[\s,;|/])(?:accurate|accuracy|pro|high|hd)(?=$|[\s,;|.!])/i.test(remainder)) {
    result.accuracyMode = 'accurate'
  }

  // 3. Speaker diarization
  if (/(?:^|[\s,;|/])(?:speakers?|diarize|diarization|interview|meeting)(?=$|[\s,;|.!])/i.test(remainder) || /អ្នកនិយាយ/.test(remainder)) {
    result.speakerDiarization = true
  }

  // 4. Forced spoken language pin
  if (/(?:^|[\s,;|/])(?:bilingual|mixed|both)(?=$|[\s,;|.!])/i.test(remainder) || /ខ្មែរ\s*\+\s*អង់គ្លេស/.test(remainder)) {
    result.languagePreference = 'bilingual'
  } else if (/(?:^|[\s,;|/])(?:khmer|kh|km)(?=$|[\s,;|.!])/i.test(remainder) || /ខ្មែរ/.test(remainder)) {
    result.languagePreference = 'khmer'
  } else if (/(?:^|[\s,;|/])(?:english|en|eng)(?=$|[\s,;|.!])/i.test(remainder) || /អង់គ្លេស/.test(remainder)) {
    result.languagePreference = 'english'
  }

  if (result.languagePreference === 'khmer') result.badges.push('Khmer')
  else if (result.languagePreference === 'english') result.badges.push('English')
  else if (result.languagePreference === 'bilingual') result.badges.push('Bilingual')

  if (result.accuracyMode === 'fast') result.badges.push('Fast')
  else if (result.accuracyMode === 'accurate') result.badges.push('Accurate')

  if (result.speakerDiarization) result.badges.push('Speakers')
  if (result.translateTo) result.badges.push(`Translate → ${result.translateTo}`)

  return result
}
