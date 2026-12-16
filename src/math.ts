// Math in cards. Anki writes math into a field with its own delimiters; the panel typesets it with
// the KaTeX copy shipped in panel/vendor/katex (no network).
//
//   \( ... \)            inline          [$] ... [/$]        inline
//   \[ ... \]            display         [$$] ... [/$$]      display
//   [latex] ... [/latex] LaTeX source (Anki makes an image on its own side; the panel shows the source)
//
// Pure and DOM-free, like render.ts. The flow is: protectMath pulls each math span out of the HTML
// before the sanitizer runs, so the sanitizer never sees its backslashes, angle brackets or
// ampersands; restoreMath puts an inert `<span class="math" data-math="inline" data-tex="...">` in its
// place afterwards. The tex source rides in that attribute percent-encoded, so no delimiter survives in
// the output and a second sanitizer pass (the panel runs one too) finds nothing to protect again.
// `typesetSpan` (run by the panel on each such span) fills in the typeset math, and when KaTeX
// refuses the source it leaves the original text readable instead of an empty hole.

export type MathKind = 'inline' | 'display' | 'latex'
/** `media`: for a [latex] span that came from Anki's own image, that image's file name, so the panel can show it when the file exists. */
export type MathSpan = { kind: MathKind; tex: string; raw: string; media?: string }

const OPEN = ''
const CLOSE = ''

// Leftmost match wins; `[$$]` is tried before `[$]` only by shape (`[$]` does not match `[$$]`).
const MATH_RE = /\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]|\[\$\$\]([\s\S]*?)\[\/\$\$\]|\[\$\]([\s\S]*?)\[\/\$\]|\[latex\]([\s\S]*?)\[\/latex\]/g

// Formatting tags the editor may leave inside a formula. A bare "<" in a formula (`a<b and c>d`) is not one:
// a tag needs a known name and `name=value` attributes only.
const FORMAT_TAG = /<\/?(?:span|b|i|u|em|strong|font|sub|sup|code)(?:\s+[\w:-]+=(?:"[^"]*"|'[^']*'|[^\s>]*))*\s*\/?>/gi

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' }

/** The source of a math span as a person typed it: Anki's field HTML (tags, entities, non-breaking spaces) undone. */
export function texFromHtml(source: string): string {
  return source
    .replace(/<br\b[^>]*>/gi, '\n')
    .replace(/<\/?(?:div|p)\b[^>]*>/gi, '\n')
    .replace(FORMAT_TAG, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, name: string) => {
      if (name[0] === '#') {
        const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all
      }
      return ENTITIES[name.toLowerCase()] ?? all
    })
    .replace(/\u00a0/g, ' ')
    .trim()
}

const IMG_RE = /<img\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi
const LATEX_IMAGE_NAME = /^latex-[0-9a-f]{8,64}\.(?:png|svg)$/i
/** The sentence Anki appends to a card whose [latex] / [$] / [$$] it could not turn into an image. */
const LATEX_OFF = /\s*LaTeX image generation is disabled in the preferences\./g

const attrOf = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null
}

/**
 * Anki rewrites `[$]..[/$]`, `[$$]..[/$$]` and `[latex]..[/latex]` into `<img class=latex alt="<source>"
 * src="latex-<hash>.png">` before a card reaches the panel (the image may not exist: LaTeX image
 * generation is off by default on some installs). The alt text is the source: `$x$` for [$], a
 * displaymath environment for [$$], the bare body for [latex]. Read it back as math here.
 */
function latexImage(tag: string): MathSpan | null {
  const cls = (attrOf(tag, 'class') ?? '').split(/\s+/)
  const src = attrOf(tag, 'src') ?? ''
  const alt = attrOf(tag, 'alt')
  if (!cls.includes('latex') || !LATEX_IMAGE_NAME.test(src) || alt === null) return null
  const source = texFromHtml(alt)
  if (source === '') return null
  let m: RegExpExecArray | null
  if ((m = /^\$\$([\s\S]+)\$\$$/.exec(source)) || (m = /^\\begin\{displaymath\}([\s\S]*)\\end\{displaymath\}$/.exec(source))) return { kind: 'display', tex: m[1].trim(), raw: tag }
  if ((m = /^\$([\s\S]+)\$$/.exec(source)) || (m = /^\\begin\{math\}([\s\S]*)\\end\{math\}$/.exec(source))) return { kind: 'inline', tex: m[1].trim(), raw: tag }
  return { kind: 'latex', tex: source, raw: tag, media: src }
}

/** Pull math out of card HTML; each span is replaced by a private-use placeholder the sanitizer treats as text. */
export function protectMath(html: string): { text: string; spans: MathSpan[] } {
  const spans: MathSpan[] = []
  let clean = html.split(OPEN).join('').split(CLOSE).join('')
  let fromImage = false
  clean = clean.replace(IMG_RE, (tag) => {
    const span = latexImage(tag)
    if (span === null || span.tex === '') return tag
    spans.push(span)
    fromImage = true
    return `${OPEN}${spans.length - 1}${CLOSE}`
  })
  if (fromImage) clean = clean.replace(LATEX_OFF, '')
  const text = clean.replace(MATH_RE, (raw, inline?: string, display?: string, display2?: string, inline2?: string, latex?: string) => {
    const kind: MathKind = latex !== undefined ? 'latex' : display !== undefined || display2 !== undefined ? 'display' : 'inline'
    const tex = texFromHtml(inline ?? display ?? display2 ?? inline2 ?? latex ?? '')
    if (tex === '') return raw // `\(\)` has nothing to typeset: it stays as the text it is
    spans.push({ kind, tex, raw })
    return `${OPEN}${spans.length - 1}${CLOSE}`
  })
  return { text, spans }
}

const escapeText = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escapeAttr = (v: string) => escapeText(v).replace(/"/g, '&quot;')

/** Longest source the panel will pass to KaTeX; a longer one stays readable text. */
export const MAX_TEX = 20000

/** The span a typeset formula will fill. Empty, so a failed typeset never leaves stray markup. */
export function mathSpanHtml(span: MathSpan): string {
  const media = span.kind === 'latex' && span.media !== undefined ? ` data-media="${escapeAttr(span.media)}"` : ''
  return `<span class="math" data-math="${span.kind}" data-tex="${encodeURIComponent(span.tex)}"${media}></span>`
}

/** Put the math back after sanitizing. Inside a tag (an `alt` attribute) it goes back as plain text, never as markup. */
export function restoreMath(sanitized: string, spans: readonly MathSpan[]): string {
  if (spans.length === 0) return sanitized
  const re = new RegExp(`${OPEN}(\\d+)${CLOSE}`, 'g')
  return sanitized
    .split(/(<[^>]*>)/)
    .map((part) =>
      part.startsWith('<') && part.endsWith('>')
        ? part.replace(re, (_a, i: string) => (spans[Number(i)] ? escapeAttr(spans[Number(i)].raw) : ''))
        : part.replace(re, (_a, i: string) => {
            const span = spans[Number(i)]
            if (!span) return ''
            return span.tex.length <= MAX_TEX ? mathSpanHtml(span) : escapeText(span.raw)
          })
    )
    .join('')
}

/** Only these come back out of a sanitizer pass: a math span the sanitizer itself wrote. */
export function mathAttrsValid(attrs: Record<string, string>): boolean {
  return (
    (attrs['data-math'] === 'inline' || attrs['data-math'] === 'display' || attrs['data-math'] === 'latex') &&
    /^[A-Za-z0-9%_.!~*'()-]{1,60000}$/.test(attrs['data-tex'] ?? '')
  )
}

export function decodeTex(attr: string): string | null {
  try {
    return decodeURIComponent(attr)
  } catch {
    return null
  }
}

/** KaTeX settings. `trust` stays false: no \href, \url, \includegraphics or \htmlData from a card. */
export function mathSettings(kind: MathKind): Record<string, unknown> {
  return {
    displayMode: kind === 'display',
    throwOnError: true,
    strict: 'ignore',
    trust: false,
    maxExpand: 1000,
    maxSize: 40,
    output: 'htmlAndMathml'
  }
}

/** What a person reads when the formula cannot be typeset: the source with its own delimiters. */
export function mathFallback(kind: MathKind, tex: string): string {
  if (kind === 'display') return `\\[${tex}\\]`
  if (kind === 'latex') return `LaTeX source (Anki draws this as an image on its own side; not available here):\n${tex}`
  return `\\(${tex}\\)`
}

/** The part of an element the typesetter touches (the panel passes a DOM element; tests pass a plain object). */
export type MathHost = {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  textContent: string | null
  classList: { add(...names: string[]): void }
}
export type MathRender = (tex: string, host: MathHost, settings: Record<string, unknown>) => void

/**
 * Typeset one `span.math`. Never throws and never leaves the span empty: on any KaTeX error the span
 * shows the source as text (class `math-error`, the reason in `title`). An `align` environment that
 * KaTeX allows only in display mode is retried as display.
 */
export function typesetSpan(host: MathHost, render: MathRender): 'ok' | 'error' | 'source' {
  const kind = host.getAttribute('data-math') as MathKind | null
  const tex = decodeTex(host.getAttribute('data-tex') ?? '')
  if ((kind !== 'inline' && kind !== 'display' && kind !== 'latex') || tex === null) {
    host.textContent = ''
    return 'error'
  }
  if (kind === 'latex') {
    host.classList.add('latex-source')
    host.textContent = mathFallback(kind, tex)
    return 'source'
  }
  const attempt = (as: MathKind): void => {
    host.textContent = ''
    render(tex, host, mathSettings(as))
  }
  try {
    try {
      attempt(kind)
    } catch (e) {
      if (kind === 'inline' && /display mode/i.test(String((e as Error)?.message))) {
        attempt('display')
        host.classList.add('math-forced-display')
      } else throw e
    }
    return 'ok'
  } catch (e) {
    host.classList.add('math-error')
    host.setAttribute('title', `Math could not be typeset: ${String((e as Error)?.message ?? e).slice(0, 300)}`)
    host.textContent = mathFallback(kind, tex)
    return 'error'
  }
}
