// The panel's session logic with no DOM: counting answers, the summary, and what a key press means.
// panel/app.ts calls these; session.test.ts tests them in Node.
import type { Ease } from './anki'

export type Phase = 'loading' | 'question' | 'answer' | 'busy' | 'later' | 'done' | 'offline' | 'error'

export type Session = {
  deck: string
  /** Local day the session belongs to ("2026-12-12"): a new day starts a new session. */
  day: string
  /** Time spent answering: the gaps between answers, each capped at IDLE_CAP_MS so a break does not count. */
  activeMs: number
  lastAt: number
  /** Answers recorded, by ease. An undone answer is taken back out. */
  byEase: Record<Ease, number>
}

/** A gap longer than this between two answers counts as this much (the person was away). */
export const IDLE_CAP_MS = 120_000

export function dayKey(ms: number): string {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}

export const newSession = (deck: string, now: number): Session => ({ deck, day: dayKey(now), activeMs: 0, lastAt: now, byEase: { 1: 0, 2: 0, 3: 0, 4: 0 } })

/**
 * The stored session of this deck, if it is this deck's, from today and well-formed; else a new one.
 * The panel's page closes whenever another sidebar tab is picked, so the counts live in storage.
 */
export function restoreSession(deck: string, stored: unknown, now: number): Session {
  const s = stored as Partial<Session> | null
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0
  if (
    s && typeof s === 'object' && s.deck === deck && s.day === dayKey(now) && num(s.activeMs) && num(s.lastAt) &&
    s.byEase && ([1, 2, 3, 4] as const).every((e) => num((s.byEase as Record<number, unknown>)[e]))
  ) {
    return { deck, day: s.day as string, activeMs: s.activeMs as number, lastAt: now, byEase: { 1: s.byEase[1], 2: s.byEase[2], 3: s.byEase[3], 4: s.byEase[4] } }
  }
  return newSession(deck, now)
}

export const answered = (s: Session): number => s.byEase[1] + s.byEase[2] + s.byEase[3] + s.byEase[4]

export function recordAnswer(s: Session, ease: Ease, now: number): Session {
  const gap = Math.max(0, now - s.lastAt)
  return { ...s, activeMs: s.activeMs + Math.min(gap, IDLE_CAP_MS), lastAt: now, byEase: { ...s.byEase, [ease]: s.byEase[ease] + 1 } }
}

export function recordUndo(s: Session, ease: Ease): Session {
  return { ...s, byEase: { ...s.byEase, [ease]: Math.max(0, s.byEase[ease] - 1) } }
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total} s`
  const m = Math.floor(total / 60)
  const sec = total % 60
  if (m < 60) return sec === 0 ? `${m} min` : `${m} min ${sec} s`
  const h = Math.floor(m / 60)
  return `${h} h ${m % 60} min`
}

/** "12 done, 22 left". `left` is Anki's own count: new + learning + review due. */
export function progressText(done: number, left: number): string {
  return `${done} done, ${left} left`
}

/** Share of the work finished, 0 to 1, for the bar. */
export function progressFraction(done: number, left: number): number {
  const total = done + left
  return total === 0 ? 1 : Math.min(1, done / total)
}

export function countLine(c: { new: number; learning: number; review: number }): string {
  return `${c.new} new / ${c.learning} learning / ${c.review} review due`
}

export type Summary = { cards: number; again: number; hard: number; good: number; easy: number; time: string; text: string }

export function summarize(s: Session): Summary {
  const cards = answered(s)
  const time = formatDuration(s.activeMs)
  const text =
    cards === 0
      ? 'No cards answered.'
      : `${cards} ${cards === 1 ? 'card' : 'cards'}: ${s.byEase[1]} Again, ${s.byEase[2]} Hard, ${s.byEase[3]} Good, ${s.byEase[4]} Easy. ${time}.`
  return { cards, again: s.byEase[1], hard: s.byEase[2], good: s.byEase[3], easy: s.byEase[4], time, text }
}

export type KeyAction = { type: 'show' } | { type: 'rate'; ease: Ease } | null

/**
 * What a key press means. Space shows the answer; 1 to 4 rate it, and only once the answer is
 * showing, so a stray digit cannot grade a card that was never looked at. Held keys (repeat),
 * modifier chords and a busy panel do nothing, so key-repeat cannot answer twice.
 */
export function keyAction(e: { key: string; repeat?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }, phase: Phase): KeyAction {
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return null
  if (phase === 'question' && (e.key === ' ' || e.key === 'Spacebar')) return { type: 'show' }
  if (phase === 'answer' && (e.key === '1' || e.key === '2' || e.key === '3' || e.key === '4')) return { type: 'rate', ease: Number(e.key) as Ease }
  return null
}

/** Auto-retry delay for the offline and "cards come back later" screens, in ms. */
export function recheckDelayMs(phase: Phase, minutes: number | null): number | null {
  if (phase === 'offline') return 15_000
  if (phase === 'later') return Math.min(60_000, Math.max(15_000, (minutes ?? 1) * 60_000))
  return null
}
