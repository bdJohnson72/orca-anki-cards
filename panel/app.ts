// The review panel (an HTML frame: a card needs real HTML, images and audio, and Space and 1 to 4).
// No network here: every Anki call is a request to src/worker.ts through orca.plugin.request.
// Orca loads this file as TypeScript with no build step.
import type {} from 'orca/frame'
import type { CardView, NextResult } from '../src/protocol'
import { typesetSpan, type MathHost } from '../src/math'
import { sanitizeHtml } from '../src/render'
import katex from './vendor/katex/katex.js'
import {
  answered, countLine, keyAction, newSession, progressFraction, progressText, recheckDelayMs, recordAnswer, recordUndo, restoreSession, summarize,
  type Phase, type Session
} from '../src/session'

const DEFAULT_DECK = 'Default'
const root = document.getElementById('root') as HTMLElement

type State = {
  phase: Phase
  decks: string[]
  deck: string
  counts: { new: number; learning: number; review: number } | null
  card: CardView | null
  session: Session
  /** The worker has a one-step undo for the last answer in this deck. */
  undoable: boolean
  lastEase: 1 | 2 | 3 | 4 | null
  later: { minutes: number | null; learning: number } | null
  /** A short notice (a refused answer, a failed undo). */
  notice: { text: string; bad: boolean } | null
  /** The offline or error message. */
  problem: string | null
}

const state: State = {
  phase: 'loading', decks: [], deck: '', counts: null, card: null, session: newSession('', Date.now()),
  undoable: false, lastEase: null, later: null, notice: null, problem: null
}

let recheckTimer: ReturnType<typeof setTimeout> | undefined
/** Bumps on every deck change or reload so a late answer from an older request is dropped. */
let generation = 0

type Attrs = Record<string, string | boolean | ((e: Event) => void) | undefined>
function el(tag: string, attrs: Attrs = {}, ...kids: (Node | string | null | undefined)[]): HTMLElement {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue
    if (typeof v === 'function') node.addEventListener(k.replace(/^on/, ''), v)
    else if (v === true) node.setAttribute(k, '')
    else node.setAttribute(k, v)
  }
  for (const kid of kids) if (kid !== null && kid !== undefined) node.append(kid)
  return node
}

// ---- media: images and sounds arrive as bytes from the worker ----
const mediaCache = new Map<string, Promise<string | null>>()
function mediaUrl(filename: string): Promise<string | null> {
  let hit = mediaCache.get(filename)
  if (!hit) {
    hit = orca.plugin
      .request('review.media', { filename })
      .then((r) => (r.status === 'ok' ? `data:${r.mime};base64,${r.base64}` : null))
      .catch(() => null)
    mediaCache.set(filename, hit)
    // A failed fetch is not remembered: Anki may have been closed a moment ago.
    void hit.then((v) => {
      if (v === null) mediaCache.delete(filename)
    })
  }
  return hit
}

let playing: HTMLAudioElement | null = null
/**
 * Math spans (`span.math`, written by the sanitizer) get typeset by the KaTeX copy in vendor/. KaTeX
 * builds its nodes through the DOM, not through markup with style attributes, so the frame's content
 * rules cannot strip its layout. A formula KaTeX refuses stays on screen as its source text.
 */
function typeset(box: HTMLElement): void {
  for (const span of Array.from(box.querySelectorAll<HTMLElement>('span.math[data-tex]'))) {
    try {
      typesetSpan(span as unknown as MathHost, (tex, host, settings) => katex.render(tex, host as unknown as HTMLElement, settings))
    } catch (e) {
      console.warn('math: typeset failed', e)
    }
  }
}

function hydrate(box: HTMLElement): void {
  typeset(box)
  // [latex] text is shown as source first; when Anki's own rendered image is in the media folder, the image replaces it.
  for (const span of Array.from(box.querySelectorAll<HTMLElement>('span.math[data-math="latex"][data-media]'))) {
    const name = span.getAttribute('data-media') as string
    void mediaUrl(name).then((url) => {
      if (!url || !span.isConnected) return
      const img = el('img', { alt: span.textContent ?? 'LaTeX' })
      img.setAttribute('src', url)
      span.replaceWith(img)
    })
  }
  for (const img of Array.from(box.querySelectorAll<HTMLImageElement>('img[data-media]'))) {
    const name = img.getAttribute('data-media') as string
    if (img.getAttribute('alt') === '') img.setAttribute('alt', name)
    void mediaUrl(name).then((url) => {
      if (url) img.setAttribute('src', url)
      else img.replaceWith(el('span', { class: 'meta' }, `[image not available: ${name}]`))
    })
  }
  for (const slot of Array.from(box.querySelectorAll<HTMLElement>('.audio-slot[data-audio]'))) {
    const name = slot.getAttribute('data-audio') as string
    const button = el('button', { type: 'button', class: 'audio', 'aria-label': `Play sound ${name}` }, '▶ Play sound') as HTMLButtonElement
    button.addEventListener('click', async () => {
      const url = await mediaUrl(name)
      if (!url) {
        button.textContent = 'Sound not available'
        button.disabled = true
        return
      }
      playing?.pause()
      playing = new Audio(url)
      void playing.play().catch(() => {
        button.textContent = 'Could not play'
      })
    })
    slot.replaceWith(button)
  }
}

/** Card HTML goes in only through the sanitizer (again: the worker already ran it). */
function cardBox(html: string): HTMLElement {
  const box = el('div', { class: 'card' })
  box.innerHTML = sanitizeHtml(html)
  hydrate(box)
  return box
}

// ---- talking to the worker ----
async function loadDecks(): Promise<void> {
  const mine = ++generation
  state.phase = 'loading'
  render()
  const r = await orca.plugin.request('review.decks', {}).catch((e: Error) => ({ online: false, error: e.message, decks: [] as string[] }))
  if (mine !== generation) return
  if (!r.online) return offline(r.error ?? 'Anki is not running.')
  state.decks = r.decks
  const saved = await orca.storage.get('lastDeck').catch(() => null)
  const wanted = [state.deck, typeof saved === 'string' ? saved : '', DEFAULT_DECK].find((d) => d !== '' && r.decks.includes(d))
  state.deck = wanted ?? r.decks[0] ?? ''
  if (state.deck === '') return problem('Anki has no decks.')
  await restore()
  await loadNext()
}

function offline(message: string): void {
  state.phase = 'offline'
  state.problem = message
  armRecheck()
  render()
}
function problem(message: string): void {
  state.phase = 'error'
  state.problem = message
  render()
}

/** The page closes whenever another sidebar tab is picked, so "12 done" lives in storage, per deck and day. */
const sessionKey = () => `session:${state.deck}`
async function restore(): Promise<void> {
  const stored = await orca.storage.get(sessionKey()).catch(() => null)
  state.session = restoreSession(state.deck, stored, Date.now())
}
function saveSession(): void {
  void orca.storage.set(sessionKey(), state.session as never).catch(() => undefined)
}

async function loadNext(): Promise<void> {
  const mine = ++generation
  clearTimeout(recheckTimer)
  state.phase = state.card ? 'busy' : 'loading'
  render()
  const r: NextResult = await orca.plugin.request('review.next', { deck: state.deck }).catch((e: Error) => ({ status: 'error' as const, message: e.message }))
  if (mine !== generation) return
  state.problem = null
  switch (r.status) {
    case 'card':
      state.counts = r.counts
      state.card = r.card
      state.undoable = r.undoable
      state.later = null
      state.phase = 'question'
      break
    case 'later':
      state.counts = r.counts
      state.card = null
      state.undoable = r.undoable
      state.later = { minutes: r.minutes, learning: r.learning }
      state.phase = 'later'
      armRecheck()
      break
    case 'done':
      state.counts = r.counts
      state.card = null
      state.undoable = r.undoable
      state.later = null
      state.phase = 'done'
      break
    case 'offline':
      state.card = null
      return offline(r.message)
    default:
      state.card = null
      return problem(r.message)
  }
  render()
}

function armRecheck(): void {
  clearTimeout(recheckTimer)
  const delay = recheckDelayMs(state.phase, state.later?.minutes ?? null)
  if (delay !== null) recheckTimer = setTimeout(() => void (state.phase === 'offline' ? loadDecks() : loadNext()), delay)
}

function show(): void {
  if (state.phase !== 'question' || !state.card) return
  state.phase = 'answer'
  state.notice = null
  render()
}

async function rate(ease: 1 | 2 | 3 | 4): Promise<void> {
  const card = state.card
  if (state.phase !== 'answer' || !card) return
  // Locked before the request goes out: a second key press or click sees "busy" and does nothing.
  state.phase = 'busy'
  render()
  const mine = generation
  const r = await orca.plugin
    .request('review.answer', { deck: state.deck, cardId: card.cardId, ease, token: card.token })
    .catch((e: Error) => ({ status: 'error' as const, message: e.message }))
  if (mine !== generation) return
  if (r.status === 'ok') {
    state.session = recordAnswer(state.session, ease, Date.now())
    saveSession()
    state.lastEase = ease
    state.notice = null
  } else if (r.status === 'offline') {
    state.card = null
    return offline(r.message)
  } else {
    state.notice = { text: r.message, bad: true }
  }
  await loadNext()
}

async function undo(): Promise<void> {
  if (state.phase === 'busy' || state.phase === 'loading' || !state.undoable) return
  state.phase = 'busy'
  render()
  const r = await orca.plugin.request('review.undo', { deck: state.deck }).catch((e: Error) => ({ status: 'error' as const, message: e.message }))
  if (r.status === 'ok') {
    state.session = recordUndo(state.session, r.ease)
    saveSession()
    state.notice = { text: 'Last answer undone in Anki.', bad: false }
  } else {
    state.notice = { text: r.message, bad: true }
    if (r.status === 'offline') {
      state.card = null
      return offline(r.message)
    }
  }
  await loadNext()
}

async function changeDeck(deck: string): Promise<void> {
  if (deck === state.deck || deck === '') return
  state.deck = deck
  await restore()
  state.card = null
  state.counts = null
  state.undoable = false
  state.notice = null
  void orca.storage.set('lastDeck', deck).catch(() => undefined)
  void loadNext()
}

// ---- drawing ----
function deckPicker(): HTMLElement {
  const select = el('select', { id: 'deck', onchange: (e) => void changeDeck((e.target as HTMLSelectElement).value), disabled: state.phase === 'busy' }) as HTMLSelectElement
  for (const d of state.decks) {
    const o = el('option', { value: d }, d) as HTMLOptionElement
    if (d === state.deck) o.selected = true
    select.append(o)
  }
  return el('div', { class: 'row' }, el('label', { for: 'deck' }, 'Deck'), select)
}

function statusBlock(): HTMLElement {
  const box = el('div')
  if (state.counts) {
    const done = answered(state.session)
    const left = state.counts.new + state.counts.learning + state.counts.review
    box.append(
      el('div', { class: 'counts', 'aria-live': 'polite' }, countLine(state.counts)),
      el('div', { class: 'row spread' }, el('span', {}, progressText(done, left))),
      el('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(progressFraction(done, left) * 100)), 'aria-label': 'Progress' },
        Object.assign(el('span'), { style: `width:${Math.round(progressFraction(done, left) * 100)}%` }))
    )
  }
  return box
}

function noticeBlock(): HTMLElement | null {
  if (!state.notice) return null
  return el('div', { class: `callout${state.notice.bad ? ' warn' : ''}`, role: state.notice.bad ? 'alert' : 'status' }, el('p', {}, state.notice.text))
}

function undoButton(): HTMLElement | null {
  if (!state.undoable) return null
  return el('button', { type: 'button', onclick: () => void undo(), disabled: state.phase === 'busy' }, 'Undo last answer')
}

function body(): HTMLElement {
  const p = state.phase
  if (p === 'loading') return el('p', { role: 'status' }, 'Loading from Anki…')
  if (p === 'offline' || p === 'error') {
    return el('div', { class: 'callout warn', role: 'alert' },
      el('h2', {}, p === 'offline' ? 'Anki is not reachable' : 'Something went wrong'),
      el('p', {}, state.problem ?? ''),
      el('p', {}, el('button', { type: 'button', class: 'primary', onclick: () => void loadDecks() }, 'Retry'))
    )
  }
  if (p === 'later') {
    const l = state.later
    return el('div', { class: 'callout' },
      el('h2', {}, 'Nothing to show right now'),
      el('p', {}, `${l?.learning ?? 0} learning ${l?.learning === 1 ? 'card comes' : 'cards come'} back${l?.minutes ? ` in about ${l.minutes} min` : ' later'}. This checks again by itself.`),
      el('p', {}, el('button', { type: 'button', class: 'primary', onclick: () => void loadNext() }, 'Check now'))
    )
  }
  if (p === 'done') {
    const s = summarize(state.session)
    return el('div', { class: 'callout' },
      el('h2', {}, 'Deck finished'),
      el('p', {}, s.cards === 0 ? 'Nothing was due in this deck.' : `You answered ${s.cards} ${s.cards === 1 ? 'card' : 'cards'} in ${s.time}.`),
      s.cards === 0 ? null : el('div', { class: 'summary' },
        ...[['Again', s.again], ['Hard', s.hard], ['Good', s.good], ['Easy', s.easy]].map(([k, v]) => el('div', {}, el('b', {}, String(v)), String(k)))),
      el('p', {}, el('button', { type: 'button', onclick: () => void loadNext() }, 'Check for more'))
    )
  }
  const card = state.card
  if (!card) return el('p', {}, '')
  const showingAnswer = p === 'answer' || (p === 'busy' && lastShown === 'answer')
  const wrap = el('div', { style: 'display:flex;flex-direction:column;gap:10px' })
  if (!showingAnswer) {
    wrap.append(
      cardBox(card.questionHtml),
      el('button', { type: 'button', class: 'primary', onclick: show, disabled: p === 'busy' }, 'Show answer (Space)')
    )
    return wrap
  }
  const face = el('div', { class: 'card' })
  if (card.answerOnlyHtml === null) {
    face.innerHTML = sanitizeHtml(card.answerFullHtml)
  } else {
    face.innerHTML = `${sanitizeHtml(card.questionHtml)}<hr class="divider">${sanitizeHtml(card.answerOnlyHtml)}`
  }
  hydrate(face)
  wrap.append(face)
  const buttons = el('div', { class: 'rate', role: 'group', 'aria-label': 'How well did you remember it?' })
  for (const b of card.buttons) {
    const cls = b.ease === 1 ? 'again' : b.ease === 3 ? 'good' : ''
    buttons.append(
      el('button', { type: 'button', class: cls, disabled: p === 'busy', onclick: () => void rate(b.ease), 'aria-keyshortcuts': String(b.ease) },
        el('span', { class: 'label' }, b.label),
        b.interval ? el('span', { class: 'interval' }, b.interval) : null,
        el('span', { class: 'key' }, `key ${b.ease}`))
    )
  }
  wrap.append(buttons)
  return wrap
}

/** Which face the card was showing when a request went out, so "busy" does not flip it back to the question. */
let lastShown: 'question' | 'answer' = 'question'

function render(): void {
  if (state.phase === 'question') lastShown = 'question'
  if (state.phase === 'answer') lastShown = 'answer'
  const parts = [deckPicker(), statusBlock(), noticeBlock(), body(), undoButton()].filter((n): n is HTMLElement => n !== null)
  root.replaceChildren(...parts)
}

document.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement | null
  if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
  const action = keyAction(e, state.phase)
  if (!action) return
  e.preventDefault()
  if (action.type === 'show') show()
  else void rate(action.ease)
})

void loadDecks()
