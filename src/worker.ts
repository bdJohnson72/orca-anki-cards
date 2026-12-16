// The plugin's worker. Every AnkiConnect call happens here (panel frames have no network).
// Nothing is kept on disk: Anki's own collection is the only state, so a restart loses nothing but
// the one-step undo memory (and then Undo is simply off).
import type { OrcaWorkerApi } from 'orca/worker'
import {
  AnkiError,
  buildAnswer,
  createClient,
  DEFAULT_URL,
  intervalLabels,
  isEase,
  parseDeckStats,
  queryDue,
  queryLearningLater,
  queryNew,
  type AnkiClient,
  type Ease
} from './anki'
import { buildQueue, minutesUntil, NO_PROGRESS, toNewMix, type DueCard, type MixProgress } from './due'
import { bindSounds, mediaInHtml, mediaName, mimeFor, questionSoundCount, sanitizeHtml, soundFiles, splitCard } from './render'
import type { AnswerResult, CardView, DecksResult, MediaResult, NextResult, UndoResult } from './protocol'

const URL_KEY = 'ankiUrl'
/** Largest media file handed to the panel (raw bytes); base64 of this stays under the 1 MiB answer cap. */
const MAX_MEDIA_BYTES = 600_000
/** Above this many new cards in a deck, new-card order falls back to creation order. */
const NEW_SORT_LIMIT = 400

type CardInfo = {
  cardId?: number
  fields: Record<string, { value: string; order: number }>
  question: string
  answer: string
  modelName: string
  deckName: string
  queue: number
  type: number
  due: number
  reps: number
  mod: number
  ord?: number
  nextReviews?: unknown
}

type LastAnswer = {
  cardId: number
  deck: string
  ease: Ease
  before: { reps: number; mod: number }
  after: { reps: number; mod: number }
  deckName: string
  reviewId: number
  /** Anki-wide activity right after the answer: another review or a new note since then means guiUndo would hit that instead. */
  reviewedToday: number
  addedToday: number
  /** What this answer added to the deck's new/review mix position, to take back on undo. */
  mix: MixProgress
}

const inDeck = (cardDeck: string, deck: string) => cardDeck === deck || cardDeck.startsWith(`${deck}::`)

function failure(error: unknown): { status: 'offline' | 'error'; message: string } {
  if (error instanceof AnkiError) return { status: error.kind === 'offline' ? 'offline' : 'error', message: error.message }
  return { status: 'error', message: error instanceof Error ? error.message : String(error) }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  // One thing at a time: a next, an answer and an undo never interleave, so "the card I showed" and
  // "the card I answered" cannot drift apart inside this worker.
  let chain: Promise<unknown> = Promise.resolve()
  function serial<T>(job: () => Promise<T>): Promise<T> {
    const run = chain.then(job, job)
    chain = run.catch(() => undefined)
    return run
  }

  let last: LastAnswer | null = null
  /** Per deck: how far through the new/review mix this worker's session is. */
  const mixProgress = new Map<string, MixProgress>()
  /** Light facts per due card, refreshed when its `mod` changes: saves rendering hundreds of cards each step. */
  const meta = new Map<number, { mod: number; queue: number; due: number; ord: number }>()

  async function client(): Promise<AnkiClient> {
    const url = await orca.storage.get(URL_KEY)
    return createClient(typeof url === 'string' && url !== '' ? url : DEFAULT_URL)
  }

  async function requireDeck(c: AnkiClient, deck: unknown): Promise<string> {
    if (typeof deck !== 'string' || deck.trim() === '') throw new AnkiError('other', 'No deck chosen.')
    // getDeckStats creates a deck it does not know, so the name is checked first.
    const names = (await c.call('deckNames')) as string[]
    if (!names.includes(deck)) throw new AnkiError('deck-missing', 'That deck is not in Anki any more. Pick another deck.')
    return deck
  }

  async function infoFor(c: AnkiClient, ids: number[]): Promise<(CardInfo | null)[]> {
    if (ids.length === 0) return []
    const rows = (await c.call('cardsInfo', { cards: ids })) as (CardInfo | Record<string, never>)[]
    return rows.map((r) => (r && typeof (r as CardInfo).cardId === 'number' ? (r as CardInfo) : null))
  }

  async function loadMeta(c: AnkiClient, ids: number[]): Promise<void> {
    const times = ids.length === 0 ? [] : ((await c.call('cardsModTime', { cards: ids })) as { cardId?: number; mod?: number }[])
    const stale: number[] = []
    ids.forEach((id, i) => {
      const mod = times[i]?.mod
      const known = meta.get(id)
      if (typeof mod !== 'number' || known === undefined || known.mod !== mod) stale.push(id)
    })
    for (let i = 0; i < stale.length; i += 100) {
      const chunk = stale.slice(i, i + 100)
      const infos = await infoFor(c, chunk)
      infos.forEach((info, j) => {
        if (info) meta.set(chunk[j], { mod: info.mod, queue: info.queue, due: info.due, ord: info.ord ?? 0 })
      })
    }
    if (meta.size > 5000) {
      const live = new Set(ids)
      for (const id of meta.keys()) if (!live.has(id)) meta.delete(id)
    }
  }

  async function dueCards(c: AnkiClient, ids: number[]): Promise<DueCard[]> {
    await loadMeta(c, ids)
    return ids.flatMap((id) => {
      const m = meta.get(id)
      return m ? [{ id, queue: m.queue, due: m.due }] : []
    })
  }

  /**
   * New cards in Anki's order: lowest position (`due`) first, a note's cards by card number. With
   * more than NEW_SORT_LIMIT new cards in the deck, ordering them all would mean reading every one,
   * so the search order (card creation) stands in.
   */
  async function newInOrder(c: AnkiClient, ids: number[]): Promise<number[]> {
    const byId = [...ids].sort((a, b) => a - b)
    if (byId.length > NEW_SORT_LIMIT) return byId
    await loadMeta(c, byId)
    const key = (id: number) => meta.get(id) ?? { due: Number.MAX_SAFE_INTEGER, ord: 0 }
    return byId.sort((a, b) => key(a).due - key(b).due || key(a).ord - key(b).ord || a - b)
  }

  function cardView(info: CardInfo): CardView {
    const split = splitCard(info.question, info.answer)
    const files = soundFiles(info.fields)
    const qCount = questionSoundCount(split.question)
    const prepare = (html: string) => bindSounds(sanitizeHtml(html), files, qCount)
    const questionHtml = prepare(split.question)
    const answerOnlyHtml = split.answerOnly === null ? null : prepare(split.answerOnly)
    const answerFullHtml = prepare(split.answerFull)
    return {
      cardId: info.cardId as number,
      deckName: info.deckName,
      modelName: info.modelName,
      state: info.type === 0 ? 'new' : info.type === 2 ? 'review' : 'learning',
      questionHtml,
      answerOnlyHtml,
      answerFullHtml,
      buttons: intervalLabels(info.nextReviews).map((interval, i) => ({ ease: (i + 1) as Ease, label: ['Again', 'Hard', 'Good', 'Easy'][i], interval })),
      token: { reps: info.reps, mod: info.mod },
      media: mediaInHtml(`${questionHtml}${answerFullHtml}`)
    }
  }

  async function next(deck: string): Promise<NextResult> {
    const c = await client()
    await requireDeck(c, deck)
    const counts = parseDeckStats(await c.call('getDeckStats', { decks: [deck] }))
    const [dueIds, newIds, config] = await Promise.all([
      c.call('findCards', { query: queryDue(deck) }) as Promise<number[]>,
      c.call('findCards', { query: queryNew(deck) }) as Promise<number[]>,
      c.call('getDeckConfig', { deck }) as Promise<{ newMix?: unknown }>
    ])
    const queue = buildQueue(await dueCards(c, dueIds), await newInOrder(c, newIds), counts, Math.floor(Date.now() / 1000), toNewMix(config?.newMix), mixProgress.get(deck) ?? NO_PROGRESS)
    // Nothing left to mix: the next session starts the spread afresh.
    if (queue.pools.reviews.length + queue.pools.news.length === 0) mixProgress.delete(deck)
    const undoable = last !== null && last.deck === deck
    for (const id of queue.order.slice(0, 3)) {
      const [info] = await infoFor(c, [id])
      if (info) return { status: 'card', counts, card: cardView(info), undoable }
    }
    const laterIds = (await c.call('findCards', { query: queryLearningLater(deck) })) as number[]
    if (laterIds.length > 0) {
      const infos = (await infoFor(c, laterIds)).filter((i): i is CardInfo => i !== null)
      return {
        status: 'later',
        counts,
        minutes: minutesUntil(infos.filter((i) => i.queue === 1).map((i) => i.due), Math.floor(Date.now() / 1000)),
        learning: laterIds.length,
        undoable
      }
    }
    return { status: 'done', counts, undoable }
  }

  /** Anki-wide counters that move when anything else is reviewed or added. */
  async function activity(c: AnkiClient): Promise<{ reviewedToday: number; addedToday: number }> {
    const reviewedToday = Number(await c.call('getNumCardsReviewedToday'))
    const addedToday = ((await c.call('findNotes', { query: 'added:1' })) as number[]).length
    return { reviewedToday, addedToday }
  }

  orca.panels.handle('review.decks', (): Promise<DecksResult> =>
    serial(async () => {
      try {
        const c = await client()
        await c.call('version')
        const decks = ((await c.call('deckNames')) as string[]).sort((a, b) => a.localeCompare(b))
        return { online: true, error: null, decks }
      } catch (error) {
        return { online: false, error: failure(error).message, decks: [] }
      }
    })
  )

  orca.panels.handle('review.next', ({ deck }): Promise<NextResult> =>
    serial(async () => {
      try {
        return await next(deck)
      } catch (error) {
        return failure(error)
      }
    })
  )

  orca.panels.handle('review.answer', ({ deck, cardId, ease, token }): Promise<AnswerResult> =>
    serial(async () => {
      try {
        const c = await client()
        await requireDeck(c, deck)
        if (!isEase(ease)) return { status: 'refused', message: 'That is not one of the four ratings.' }
        const payload = buildAnswer(cardId, ease)
        const [info] = await infoFor(c, [cardId])
        if (!info) return { status: 'refused', message: 'That card is gone from Anki.' }
        // The installed AnkiConnect answers any card id, even one that is suspended or already
        // answered, so every check happens here, before the call.
        if (!inDeck(info.deckName, deck)) return { status: 'refused', message: `That card is in "${info.deckName}", not in "${deck}". Nothing was answered.` }
        if (info.queue < 0) return { status: 'refused', message: 'That card is suspended or buried in Anki. Nothing was answered.' }
        if (info.reps !== token?.reps || info.mod !== token?.mod) {
          return { status: 'refused', message: 'That card changed in Anki after it was shown (answered there, or edited). Nothing was answered; the next card is loading.' }
        }
        const result = (await c.call('answerCards', payload)) as boolean[]
        if (result[0] !== true) return { status: 'refused', message: 'Anki would not answer that card.' }
        const [after] = await infoFor(c, [cardId])
        const reviewId = Number(await c.call('getLatestReviewID', { deck: info.deckName }))
        // New cards and reviews (day-learning among them) move the mix; learning cards coming back do not.
        const mix: MixProgress = info.queue === 0 ? { done: 1, newDone: 1 } : info.queue === 2 || info.queue === 3 ? { done: 1, newDone: 0 } : { done: 0, newDone: 0 }
        const was = mixProgress.get(deck) ?? NO_PROGRESS
        mixProgress.set(deck, { done: was.done + mix.done, newDone: was.newDone + mix.newDone })
        last = after
          ? { cardId, deck, ease, before: { reps: info.reps, mod: info.mod }, after: { reps: after.reps, mod: after.mod }, deckName: info.deckName, reviewId, ...(await activity(c)), mix }
          : null
        meta.delete(cardId)
        orca.log(`answered card ${cardId} ease ${ease}`)
        return { status: 'ok', undoable: last !== null }
      } catch (error) {
        return failure(error)
      }
    })
  )

  orca.panels.handle('review.undo', ({ deck }): Promise<UndoResult> =>
    serial(async () => {
      const taken = last
      try {
        if (taken === null) return { status: 'refused', message: 'There is no answer of this session to undo.' }
        if (taken.deck !== deck) return { status: 'refused', message: 'The last answer was in another deck.' }
        const c = await client()
        const [info] = await infoFor(c, [taken.cardId])
        const latest = Number(await c.call('getLatestReviewID', { deck: taken.deckName }))
        // guiUndo undoes whatever Anki did last. Only fire it when nothing visible has happened since our answer.
        const now = await activity(c)
        if (!info || info.reps !== taken.after.reps || info.mod !== taken.after.mod || latest !== taken.reviewId || now.reviewedToday !== taken.reviewedToday || now.addedToday !== taken.addedToday) {
          last = null
          return { status: 'refused', message: 'Something else happened in Anki after that answer (another review, a new note or an edit of the card), so Undo here could hit that instead. Use Edit > Undo in Anki if you want it.' }
        }
        await c.call('guiUndo')
        for (let attempt = 0; attempt < 10; attempt++) {
          const [now] = await infoFor(c, [taken.cardId])
          if (now && now.reps === taken.before.reps && now.mod === taken.before.mod) {
            last = null
            meta.delete(taken.cardId)
            const was = mixProgress.get(deck) ?? NO_PROGRESS
            mixProgress.set(deck, { done: Math.max(0, was.done - taken.mix.done), newDone: Math.max(0, was.newDone - taken.mix.newDone) })
            orca.log(`undid answer on card ${taken.cardId}`)
            return { status: 'ok', ease: taken.ease }
          }
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
        last = null
        return { status: 'error', message: 'Anki did not confirm the undo. Check the card in Anki before going on.' }
      } catch (error) {
        return failure(error)
      }
    })
  )

  orca.panels.handle('review.media', ({ filename }): Promise<MediaResult> =>
    serial(async () => {
      try {
        if (mediaName(filename, false) === null) return { status: 'missing' }
        const mime = mimeFor(filename)
        if (mime === null) return { status: 'unsupported' }
        const c = await client()
        const data = await c.call('retrieveMediaFile', { filename })
        if (typeof data !== 'string') return { status: 'missing' }
        const bytes = Math.floor((data.length * 3) / 4)
        if (bytes > MAX_MEDIA_BYTES) return { status: 'too-large', bytes }
        return { status: 'ok', mime, base64: data }
      } catch (error) {
        const f = failure(error)
        return { status: 'offline', message: f.message }
      }
    })
  )
}

export function deactivate(): void {}
