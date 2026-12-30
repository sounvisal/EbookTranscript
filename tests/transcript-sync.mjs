import assert from 'node:assert/strict'
import { buildWordTimeline, splitTranscriptWords } from '../lib/transcriptSync.ts'
import { checkTranscriptIncompleteness, cleanKhmerText, cleanKhmerUnicode, normalizeTranscriptSegments, parseStructuredTranscriptText, serializeTranscriptForStorage, getPlainTranscriptText } from '../lib/transcript.ts'
import { parseTelegramCaptionCommands } from '../lib/telegramCaptions.ts'

const text = 'Hello beautiful world.'
const segment = { start: 0, end: 4, text, words: [
  { text: 'Hello', start: 0, end: 0.4 }, { text: 'beautiful', start: 1.2, end: 2.4 }, { text: 'world', start: 3, end: 3.8 }
] }
const timeline = buildWordTimeline(segment, text)
assert.equal(timeline.estimated, false)
assert.equal(timeline.tokens.map(token => token.text).join(''), text)
assert.equal(timeline.tokens.find(token => token.start <= 0.8 && token.end > 0.8), undefined, 'do not highlight silence between supplied words')
assert.equal(timeline.tokens.find(token => token.start <= 1.8 && token.end > 1.8).text, 'beautiful')
const khmer = 'សួស្តីអ្នកទាំងអស់គ្នា ខ្ញុំចូលចិត្តរៀនភាសាខ្មែរ។'
const parts = splitTranscriptWords(khmer)
assert.equal(parts.map(part => part.text).join(''), khmer)
assert.ok(parts.filter(part => part.word).length > khmer.split(' ').length, 'Khmer words must not be split only on spaces')
const estimated = buildWordTimeline({ start: 2, end: 9, text: khmer }, khmer, 7)
assert.equal(estimated.estimated, true)
assert.ok(estimated.tokens.filter(token => token.end !== undefined).every(token => token.end <= 7), 'never highlight into the next sentence')
assert.equal(buildWordTimeline({ ...segment, words: segment.words.slice(1) }, text).estimated, true, 'reject stale word mappings after edits')
const stored = serializeTranscriptForStorage(text, [segment])
assert.equal(getPlainTranscriptText(stored), getPlainTranscriptText(text))
assert.deepEqual(parseStructuredTranscriptText(stored).segments, normalizeTranscriptSegments([segment]))
assert.equal(serializeTranscriptForStorage('Different corrected text', [segment]), 'Different corrected text', 'do not retain timing for different text')
assert.equal(
  checkTranscriptIncompleteness("Save this so you're ready by December 21st, and send it to someone you'd do it with.", null, 0).isIncomplete,
  false,
  'punctuated natural spoken endings like "do it with." must not trigger false incompleteness'
)
assert.equal(
  checkTranscriptIncompleteness("That is where it is.", null, 0).isIncomplete,
  false,
  'punctuated copula endings like "where it is." must not trigger false incompleteness'
)
assert.equal(
  checkTranscriptIncompleteness("Save this and send it to someone you'd do it with", null, 0).isIncomplete,
  true,
  'unpunctuated trailing prepositions should still flag mid-sentence cutoffs'
)
assert.equal(
  checkTranscriptIncompleteness("And then they went to the.", null, 0).isIncomplete,
  true,
  'strict dangling determiners like "the." should still flag cutoffs'
)
assert.equal(
  cleanKhmerUnicode('ភ្លើងភ្លែតភ្ល្លែត ព្រោះវា្្កំពុង'),
  'ភ្លើងភ្លែតភ្លែត ព្រោះវា្កំពុង',
  'collapse impossible doubled Khmer coeng subscripts and consecutive coeng marks'
)
assert.equal(
  cleanKhmerText('ព្រោះវាំពុងនៅប្រមាណ ៣,៨ សីទីម៉ែត្រ ខ្យល់មូសុងអេសាន អបបរមា ពេលប្រលឹម។', [{ from: 'បាយប្រែ', to: 'បាក់បែក' }]),
  'ព្រោះវាកំពុងនៅប្រមាណ ៣,៨ សង់ទីម៉ែត្រ ខ្យល់មូសុងឦសាន អប្បបរមា ពេលព្រលឹម។',
  'apply deterministic Khmer ASR orthography fixes cleanly'
)
assert.equal(
  cleanKhmerText('បេះដូងបាយប្រែច្រើនជាងគេ។', [{ from: 'បាយប្រែ', to: 'បាក់បែក' }]),
  'បេះដូងបាក់បែកច្រើនជាងគេ។',
  'apply custom user Khmer replacement rules'
)
const khmerSixtySec = 'ដឹងទេថាផែនដីរបស់យើងកំពុងតែវិលយឺតទៅៗហើយមួយថ្ងៃក៏កំពុងតែវែងទៅៗដែរ។ តែពាក្យថាយឺតនេះគឺយឺតដល់ថ្នាក់យើងស្ទើរតែមិនចាប់អារម្មណ៍ពោលគឺវាយឺតចុះប្រមាណ ១,៧ មីលីវិនាទីប៉ុណ្ណោះនៅក្នុងមួយសតវត្សរ៍។ ទោះមើលទៅតិចតួចក៏ពិតមែនប៉ុន្តែបើយើងបូកសរុបទៅវិញវាមានន័យថាកាលពីរាប់លានឆ្នាំមុនមួយថ្ងៃនៅលើផែនដីមានរយៈពេលត្រឹមតែប្រមាណ ២០ ម៉ោងប៉ុណ្ណោះ។'
assert.equal(
  checkTranscriptIncompleteness(khmerSixtySec, null, 35).isIncomplete,
  false,
  'continuous Khmer script without inter-word spaces must use Intl.Segmenter word count instead of triggering false cut-off'
)
// Caption command parsing tests
const capTranslateOnly = parseTelegramCaptionCommands('translate kh')
assert.equal(capTranslateOnly.translateTo, 'Khmer')
assert.equal(capTranslateOnly.languagePreference, undefined, 'translate kh must not force input audio language to Khmer')

const capCombo = parseTelegramCaptionCommands('english fast speakers translate to khmer')
assert.equal(capCombo.languagePreference, 'english')
assert.equal(capCombo.accuracyMode, 'fast')
assert.equal(capCombo.speakerDiarization, true)
assert.equal(capCombo.translateTo, 'Khmer')

const capKhmerNative = parseTelegramCaptionCommands('ខ្មែរ accurate បកប្រែអង់គ្លេស')
assert.equal(capKhmerNative.languagePreference, 'khmer')
assert.equal(capKhmerNative.accuracyMode, 'accurate')
assert.equal(capKhmerNative.translateTo, 'English')

console.log('Passed Khmer word boundaries, supplied word timestamps and pauses, timing bounds, storage round trip, incompleteness, Khmer orthography, and Telegram caption checks.')
