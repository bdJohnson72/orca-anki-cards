// Which card is next. No installed AnkiConnect action exposes Anki's own study queue, so this
// rebuilds it from what AnkiConnect does give: the deck's daily-limit counts (getDeckStats),
// the cards `is:due`, and the unsuspended `is:new` ones. Measured against Anki's own
// get_queued_cards on a scratch collection (probe in the README): learning cards due now come
// first; new and review cards follow in the deck's "new/review order" (newMix); learning cards
// still inside the learn-ahead window come last.
import type { DeckCounts } from './anki'

/** What the order needs of a due card; from `cardsInfo` (queue, type, due). */
export type DueCard = {
  id: number
  /** 1 learning (due is an epoch second), 2 review and 3 day-learning (due is a day number). */
  queue: number
  due: number
}

/** The deck option "new/review order": 0 mix new cards in with reviews, 1 reviews first, 2 new first. */
export type NewMix = 0 | 1 | 2

export type Pools = {
  learnNow: number[]
  reviews: number[]
  news: number[]
  learnAhead: number[]
}

/** How far through the new/review mix the session already is; the mix keeps its place when the queue is rebuilt after each answer. */
export type MixProgress = { done: number; newDone: number }
export const NO_PROGRESS: MixProgress = { done: 0, newDone: 0 }

export type QueueResult = {
  /** Every card Anki would offer, first to last. */
  order: number[]
  pools: Pools
}

const byDue = (a: DueCard, b: DueCard) => a.due - b.due || a.id - b.id

/**
 * @param due     cards from `is:due` (reviews, day-learning, learning inside the learn-ahead window)
 * @param newIds  `is:new` cards, unsuspended and unburied, lowest position first
 * @param counts  getDeckStats: the cap for new and review cards (Anki already applied the daily limits)
 * @param nowSec  epoch seconds, to tell "due now" from "due within the learn-ahead window"
 */
export function buildQueue(due: readonly DueCard[], newIds: readonly number[], counts: DeckCounts, nowSec: number, newMix: NewMix = 0, progress: MixProgress = NO_PROGRESS): QueueResult {
  const learning = due.filter((c) => c.queue === 1 || c.queue === 4)
  const learnNow = learning.filter((c) => c.due <= nowSec).sort(byDue)
  const learnAhead = learning.filter((c) => c.due > nowSec).sort(byDue)
  // Reviews are capped at the review count. Day-learning cards are not counted against it and sit
  // among the reviews, by due day.
  const cappedReviews = due.filter((c) => c.queue === 2).sort(byDue).slice(0, counts.review)
  const dayLearning = due.filter((c) => c.queue === 3)
  const reviewList = [...cappedReviews, ...dayLearning].sort(byDue).map((c) => c.id)
  const news = newIds.slice(0, counts.new)
  const middle = mixNew(reviewList, news, newMix, progress)
  return {
    order: [...learnNow.map((c) => c.id), ...middle, ...learnAhead.map((c) => c.id)],
    pools: { learnNow: learnNow.map((c) => c.id), reviews: reviewList, news, learnAhead: learnAhead.map((c) => c.id) }
  }
}

/**
 * Anki's "mix new cards and reviews": new cards spread evenly through the reviews, starting with a
 * new one. `progress` says how many cards of this mix were already answered (and how many of those
 * were new), so a queue rebuilt after every answer continues the same spread instead of starting
 * over with a new card each time.
 */
export function mixNew(reviews: readonly number[], news: readonly number[], newMix: NewMix, progress: MixProgress = NO_PROGRESS): number[] {
  if (news.length === 0) return [...reviews]
  if (reviews.length === 0) return [...news]
  if (newMix === 1) return [...reviews, ...news]
  if (newMix === 2) return [...news, ...reviews]
  const total = progress.done + reviews.length + news.length
  const newTotal = progress.newDone + news.length
  const out: number[] = []
  let n = 0
  let r = 0
  for (let i = progress.done; i < total; i++) {
    // Take the next new card while it is "owed" by position i; otherwise the next review.
    if (n < news.length && (progress.newDone + n) * total <= i * newTotal) out.push(news[n++])
    else if (r < reviews.length) out.push(reviews[r++])
    else out.push(news[n++])
  }
  return out
}

/** Minutes until the first learning card outside the learn-ahead window is due, rounded up; at least 1. */
export function minutesUntil(dueEpochSeconds: readonly number[], nowSec: number): number | null {
  const future = dueEpochSeconds.filter((d) => d > nowSec)
  if (future.length === 0) return null
  return Math.max(1, Math.ceil((Math.min(...future) - nowSec) / 60))
}

/** The deck option as the panel needs it. Anki stores 0, 1 or 2; anything else means the default, 0. */
export function toNewMix(value: unknown): NewMix {
  return value === 1 || value === 2 ? value : 0
}
