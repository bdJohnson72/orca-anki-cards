// AnkiConnect (v6) in one pure module: payload builders, error mapping and a small client.
// The worker makes every call; the panel never touches the network (panel frames have none).
import { request } from 'node:http'

export type Ease = 1 | 2 | 3 | 4
export type Rating = 'again' | 'hard' | 'good' | 'easy'

/** Anki's own button order: 1 Again, 2 Hard, 3 Good, 4 Easy. */
export const RATINGS: readonly { rating: Rating; ease: Ease; label: string }[] = [
  { rating: 'again', ease: 1, label: 'Again' },
  { rating: 'hard', ease: 2, label: 'Hard' },
  { rating: 'good', ease: 3, label: 'Good' },
  { rating: 'easy', ease: 4, label: 'Easy' }
]

export function easeFor(rating: Rating): Ease {
  const row = RATINGS.find((r) => r.rating === rating)
  if (!row) throw new AnkiError('other', `Unknown rating: ${String(rating)}`)
  return row.ease
}

export function isEase(value: unknown): value is Ease {
  return value === 1 || value === 2 || value === 3 || value === 4
}

/** The `answerCards` payload for one card. The installed AnkiConnect rejects nothing itself, so a bad ease stops here. */
export function buildAnswer(cardId: number, ease: unknown): { answers: { cardId: number; ease: Ease }[] } {
  if (!Number.isInteger(cardId) || cardId <= 0) throw new AnkiError('other', `Not a card id: ${String(cardId)}`)
  if (!isEase(ease)) throw new AnkiError('other', `Ease must be 1, 2, 3 or 4, got ${String(ease)}`)
  return { answers: [{ cardId, ease }] }
}

/** Anki search text for a deck: quotes, backslashes and the wildcards `*` and `_` are escaped; subdecks are included by Anki. */
export function deckSearch(deck: string): string {
  const escaped = deck.replace(/[\\"*_]/g, (ch) => `\\${ch}`)
  return `deck:"${escaped}"`
}

/** Cards that Anki would offer today in this deck: learning cards due (learn-ahead included) and reviews. */
export const queryDue = (deck: string): string => `${deckSearch(deck)} is:due -is:suspended -is:buried`
/** New cards that are not suspended or buried. */
export const queryNew = (deck: string): string => `${deckSearch(deck)} is:new -is:suspended -is:buried`
/** Learning cards due later than the learn-ahead window. */
export const queryLearningLater = (deck: string): string => `${deckSearch(deck)} is:learn -is:due -is:suspended -is:buried`

/** `nextReviews` holds Unicode direction isolates around the number ("<⁨1⁩m"); the panel wants "<1m". */
export function cleanInterval(raw: string): string {
  return raw.replace(/[⁦-⁩‎‏]/g, '').trim()
}

/** One label per button in Anki's order, or null each when AnkiConnect did not send four. */
export function intervalLabels(nextReviews: unknown): (string | null)[] {
  if (!Array.isArray(nextReviews) || nextReviews.length !== 4 || !nextReviews.every((x) => typeof x === 'string')) {
    return [null, null, null, null]
  }
  return (nextReviews as string[]).map(cleanInterval)
}

export type DeckCounts = { new: number; learning: number; review: number }

/** getDeckStats for one requested deck answers one entry keyed by deck id. */
export function parseDeckStats(raw: unknown): DeckCounts {
  const row = raw && typeof raw === 'object' ? Object.values(raw as Record<string, unknown>)[0] : undefined
  const r = (row ?? {}) as { new_count?: unknown; learn_count?: unknown; review_count?: unknown }
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
  return { new: n(r.new_count), learning: n(r.learn_count), review: n(r.review_count) }
}

export type AnkiErrorKind = 'offline' | 'deck-missing' | 'card-missing' | 'other'

/** AnkiConnect answers HTTP 200 with `{ error: "..." }`; this sorts the strings it uses. */
export function mapAnkiError(raw: string): AnkiErrorKind {
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|socket hang up|timed out/i.test(raw)) return 'offline'
  if (/deck was not found|deck.*not found/i.test(raw)) return 'deck-missing'
  if (/card was not found/i.test(raw)) return 'card-missing'
  return 'other'
}

export class AnkiError extends Error {
  readonly kind: AnkiErrorKind
  /** The raw reason (a socket error code, say) when the message is a friendlier rewording. */
  readonly detail: string
  constructor(kind: AnkiErrorKind, message: string, detail = '') {
    super(message)
    this.name = 'AnkiError'
    this.kind = kind
    this.detail = detail
  }
}

/** Words for the person. */
export function describeError(kind: AnkiErrorKind, raw: string): string {
  switch (kind) {
    case 'offline':
      return 'Anki is not running, or AnkiConnect is off. Open Anki, then press Retry.'
    case 'deck-missing':
      return 'That deck is not in Anki any more. Pick another deck.'
    case 'card-missing':
      return 'That card is gone from Anki.'
    default:
      return raw
  }
}

export type Post = (url: string, body: string, timeoutMs: number) => Promise<string>

/** node:http, not fetch: always there in the worker, and 127.0.0.1 skips the ::1 detour. */
export const httpPost: Post = (url, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    const req = request(
      url,
      { method: 'POST', agent: false, headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          // AnkiConnect closes the socket after every reply without saying so; `agent: false` (no socket pool) keeps Node from reusing the dead one.
          connection: 'close'
        }
      },
      (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => (data += chunk))
        res.on('end', () => resolve(data))
        res.on('error', reject)
      }
    )
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.end(body)
  })

export type AnkiClient = {
  call(action: string, params?: Record<string, unknown>): Promise<unknown>
}

export const DEFAULT_URL = 'http://127.0.0.1:8765'

export function createClient(url: string = DEFAULT_URL, post: Post = httpPost, timeoutMs = 8000): AnkiClient {
  return {
    async call(action, params) {
      let text: string
      try {
        text = await post(url, JSON.stringify({ action, version: 6, params: params ?? {} }), timeoutMs)
      } catch (error) {
        const raw = error instanceof Error ? `${(error as NodeJS.ErrnoException).code ?? ''} ${error.message}` : String(error)
        throw new AnkiError('offline', describeError('offline', raw), raw.trim())
      }
      let reply: { result?: unknown; error?: string | null }
      try {
        reply = JSON.parse(text)
      } catch {
        throw new AnkiError('other', `AnkiConnect answered something that is not JSON: ${text.slice(0, 120)}`)
      }
      if (reply.error) {
        const kind = mapAnkiError(reply.error)
        throw new AnkiError(kind, describeError(kind, reply.error), reply.error)
      }
      return reply.result
    }
  }
}
