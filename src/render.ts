// Card HTML: what AnkiConnect's cardsInfo returns -> markup the panel may insert.
// Pure and DOM-free, so the worker and the tests run it in Node and the panel runs it again.
//
// Rules: an allowlist of tags and attributes (everything else is dropped, never escaped into
// view), <script>/<style>/<iframe>/... removed with their content, no style attributes (a card's
// own colours would break the theme and the contrast), no links, and images keep only a plain
// media file name in data-media: the panel fills in the picture from bytes the worker fetched.

import { mathAttrsValid, protectMath, restoreMath } from './math'

const ALLOWED_TAGS = new Set([
  'a', 'b', 'i', 'u', 's', 'em', 'strong', 'br', 'div', 'span', 'p', 'ul', 'ol', 'li', 'img', 'sub', 'sup',
  'code', 'pre', 'hr', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'blockquote', 'small', 'mark',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ruby', 'rt', 'rp'
])
/** Dropped together with everything inside. */
const DROP_WITH_CONTENT = new Set(['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'svg', 'math', 'audio', 'video', 'applet', 'frameset', 'title', 'head'])
const VOID = new Set(['br', 'hr', 'img'])

const escapeAttr = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** A media file name Anki wrote into a card: no folders, no scheme. Returns the decoded name or null. */
export function mediaName(src: string, decode = true): string | null {
  let name = src.trim()
  if (decode) {
    try {
      name = decodeURIComponent(name)
    } catch {
      return null
    }
  }
  if (name === '' || name.length > 255) return null
  if (/[\\/:\u0000-\u001f]/.test(name) || name.startsWith('.')) return null
  return name
}

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    const name = m[1].toLowerCase()
    if (!(name in out)) out[name] = m[2] ?? m[3] ?? m[4] ?? ''
  }
  return out
}

function cleanAttrs(tag: string, attrs: Record<string, string>): string {
  const keep: [string, string][] = []
  const cls = attrs['class']
  if (cls !== undefined) {
    const safe = cls.split(/\s+/).filter((c) => /^[A-Za-z0-9_-]+$/.test(c)).join(' ')
    if (safe !== '') keep.push(['class', safe])
  }
  if (tag === 'span' && /^\d{1,3}$/.test(attrs['data-ordinal'] ?? '')) keep.push(['data-ordinal', attrs['data-ordinal']])
  if (tag === 'span' && attrs['class'] === 'math' && mathAttrsValid(attrs)) {
    keep.push(['data-math', attrs['data-math']], ['data-tex', attrs['data-tex']])
    if (attrs['data-math'] === 'latex' && attrs['data-media'] !== undefined && mediaName(attrs['data-media'], false) !== null) keep.push(['data-media', attrs['data-media']])
  }
  if (tag === 'span' && attrs['data-audio'] !== undefined && mediaName(attrs['data-audio'], false) !== null) keep.push(['data-audio', attrs['data-audio']])
  if (tag === 'img') {
    const name = attrs['src'] !== undefined ? mediaName(attrs['src']) : mediaName(attrs['data-media'] ?? '', false)
    if (name !== null) keep.push(['data-media', name])
    keep.push(['alt', (attrs['alt'] ?? '').slice(0, 200)])
    for (const dim of ['width', 'height'] as const) if (/^\d{1,4}$/.test(attrs[dim] ?? '')) keep.push([dim, attrs[dim]])
  }
  if ((tag === 'td' || tag === 'th') ) {
    for (const span of ['colspan', 'rowspan'] as const) if (/^\d{1,2}$/.test(attrs[span] ?? '')) keep.push([span, attrs[span]])
  }
  return keep.map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('')
}

/**
 * Allowlist sanitizer. Idempotent: running it on its own output changes nothing. Math goes around it:
 * `protectMath` lifts every math span out first and `restoreMath` puts an inert `span.math` back, so
 * the sanitizer never reads a formula's backslashes, `<`, `>` or `&` as markup (see math.ts).
 */
export function sanitizeHtml(html: string): string {
  const { text, spans } = protectMath(html)
  return restoreMath(sanitizeText(text), spans)
}

/** The allowlist sanitizer alone, with no math step: what the panel did before math support. */
export function sanitizeText(html: string): string {
  let out = ''
  let i = 0
  let skipping: string | null = null
  const src = html.replace(/<!--[\s\S]*?(-->|$)/g, '')
  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/y
  while (i < src.length) {
    if (src[i] === '<') {
      tagRe.lastIndex = i
      const m = tagRe.exec(src)
      if (m) {
        const closing = m[1] === '/'
        const tag = m[2].toLowerCase()
        i = tagRe.lastIndex
        if (skipping !== null) {
          if (closing && tag === skipping) skipping = null
          continue
        }
        if (!closing && DROP_WITH_CONTENT.has(tag)) {
          if (!/\/\s*$/.test(m[3])) skipping = tag
          continue
        }
        if (!ALLOWED_TAGS.has(tag) || tag === 'a') {
          // `a`: the link text stays, the link goes. Unknown tags vanish, their text stays.
          continue
        }
        if (closing) {
          if (!VOID.has(tag)) out += `</${tag}>`
        } else {
          out += `<${tag}${cleanAttrs(tag, parseAttrs(m[3]))}>`
        }
        continue
      }
      // A "<" that starts no tag is text.
      if (skipping === null) out += '&lt;'
      i += 1
      continue
    }
    const next = src.indexOf('<', i)
    const end = next === -1 ? src.length : next
    if (skipping === null) out += src.slice(i, end).replace(/>/g, '&gt;')
    i = end
  }
  return out
}

/** The CSS Anki glues in front of every rendered card; the panel uses its own theme instead. */
export function stripStyle(html: string): string {
  return html.replace(/<style[\s\S]*?<\/style>/gi, '')
}

export type SplitCard = {
  /** The question side, as rendered. */
  question: string
  /** The part after `<hr id=answer>`, shown under the question; null when the template has none (Cloze). */
  answerOnly: string | null
  /** The whole answer side, to show in place of the question when `answerOnly` is null. */
  answerFull: string
}

/** AnkiConnect's `answer` is the question, a rule, then the answer, for Basic; Cloze has no rule. */
export function splitCard(question: string, answer: string): SplitCard {
  const q = stripStyle(question).trim()
  const a = stripStyle(answer).trim()
  const rule = /<hr\s+id=["']?answer["']?\s*\/?>/i.exec(a)
  if (!rule) return { question: q, answerOnly: null, answerFull: a }
  return { question: q, answerOnly: a.slice(rule.index + rule[0].length).trim(), answerFull: a }
}

/** `[sound:file.mp3]` names inside raw note fields, in field order. */
export function soundFiles(fields: Record<string, { value: string; order: number }>): string[] {
  const out: string[] = []
  for (const f of Object.values(fields).sort((a, b) => a.order - b.order)) {
    for (const m of f.value.matchAll(/\[sound:([^\]]+)\]/g)) out.push(m[1])
  }
  return out
}

/** How many sounds the question side holds: the highest `[anki:play:q:N]` index plus one. */
export function questionSoundCount(questionHtml: string): number {
  let max = -1
  for (const m of questionHtml.matchAll(/\[anki:play:q:(\d+)\]/g)) max = Math.max(max, Number(m[1]))
  return max + 1
}

/**
 * Anki renders sounds as `[anki:play:q:0]` (question side) and `[anki:play:a:0]` (answer side),
 * without the file name. The raw fields hold `[sound:name]`; they are handed out in field order,
 * first to the question side, then to the answer side. That is exact for Basic and Cloze notes;
 * a template that reorders its sound fields can play them in the wrong order.
 * Run after `sanitizeHtml`: the slot spans it writes are the only place a file name enters.
 */
export function bindSounds(html: string, files: readonly string[], questionCount: number): string {
  const slot = (name: string | undefined) =>
    name !== undefined && mediaName(name, false) !== null ? `<span class="audio-slot" data-audio="${escapeAttr(name)}"></span>` : ''
  return html
    .replace(/\[anki:play:(q|a):(\d+)\]/g, (_all, side: 'q' | 'a', n: string) => slot(files[side === 'q' ? Number(n) : questionCount + Number(n)]))
    .replace(/\[sound:([^\]]+)\]/g, (_all, name: string) => slot(name))
}

/** Every media file a card shows or plays, so the panel can ask for each once. */
export function mediaInHtml(html: string): string[] {
  const names = new Set<string>()
  for (const m of html.matchAll(/data-(?:media|audio)="([^"]*)"/g)) {
    const name = m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    if (mediaName(name, false) !== null) names.add(name)
  }
  return [...names]
}

/** HTML -> the words a person reads (for logs and tests). */
export function plainText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim()
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/ogg'
}

/** The mime type for a media file name, or null for types the panel does not show or play (svg can carry script, so it is not shown). */
export function mimeFor(name: string): string | null {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'svg') return null
  return MIME[ext] ?? null
}
