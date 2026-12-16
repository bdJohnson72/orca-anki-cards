// Card order and limits. Each test checks the real code and then a deliberately wrong one (the
// "bad control"): the same assertion must fail on it, or the assertion proves nothing.
import { assert, test } from 'orca/testing'
import { buildQueue, mixNew, minutesUntil, toNewMix, type DueCard, type MixProgress, type NewMix } from './due'

const NOW = 1_800_000_000
const TODAY = 1000

// The fixture mirrors the scratch-collection probe against Anki's own get_queued_cards (README):
// 2 learning cards due now, 1 inside the learn-ahead window, 1 day-learning, 3 reviews, 5 new.
const due: DueCard[] = [
  { id: 20, queue: 1, due: NOW + 600 }, // learn-ahead
  { id: 11, queue: 1, due: NOW - 60 }, //  learning, due now (later of the two)
  { id: 10, queue: 1, due: NOW - 120 }, // learning, due now (earliest)
  { id: 32, queue: 2, due: TODAY - 2 },
  { id: 30, queue: 2, due: TODAY - 6 },
  { id: 31, queue: 2, due: TODAY - 4 },
  { id: 40, queue: 3, due: TODAY }
]
const newIds = [100, 101, 102, 103, 104]
const counts = { new: 5, learning: 4, review: 3 }

type Impl = (due: DueCard[], newIds: number[], counts: { new: number; learning: number; review: number }, now: number, mix: NewMix) => number[]
const real: Impl = (d, n, c, now, mix) => buildQueue(d, n, c, now, mix).order

/** Wrong on purpose: what a plain `findCards` would give (id order, no limits, no learning-first). */
const naive: Impl = (d, n) => [...d.map((c) => c.id), ...n].sort((a, b) => a - b)
/** Wrong on purpose: right order, limits ignored. */
const noLimits: Impl = (d, n, c, now, mix) => buildQueue(d, n, { new: 999, learning: 999, review: 999 }, now, mix).order

const assertOrder = (impl: Impl) =>
  // learning due now (oldest first), then new spread through the reviews, then the learn-ahead card
  assert.deepEqual(impl(due, newIds, counts, NOW, 0), [10, 11, 100, 30, 101, 31, 102, 32, 103, 40, 104, 20])

test('order: learning due now first, new mixed through reviews, learn-ahead last (newMix 0)', () => {
  assertOrder(real)
})
test('control: the same order check fails on a plain findCards order', () => {
  assert.throws(() => assertOrder(naive))
})

const assertLimits = (impl: Impl) => {
  const out = impl(due, newIds, { new: 2, learning: 4, review: 1 }, NOW, 1)
  // review limit 1: only the most overdue review; new limit 2: the two lowest positions; day-learning is not capped
  assert.deepEqual(out, [10, 11, 30, 40, 100, 101, 20])
}
test('limits: reviews and new cards stop at the deck counts, oldest and lowest position first', () => {
  assertLimits(real)
})
test('control: the limits check fails when limits are ignored', () => {
  assert.throws(() => assertLimits(noLimits))
})

test('newMix 1 puts new cards after the reviews, 2 before them', () => {
  const after = buildQueue(due, newIds, counts, NOW, 1).order
  const before = buildQueue(due, newIds, counts, NOW, 2).order
  assert.deepEqual(after, [10, 11, 30, 31, 32, 40, 100, 101, 102, 103, 104, 20])
  assert.deepEqual(before, [10, 11, 100, 101, 102, 103, 104, 30, 31, 32, 40, 20])
})

test('mixNew spreads new cards evenly: 5 new through 4 reviews alternate, 6 through 34 sit about 7 apart', () => {
  assert.deepEqual(mixNew([1, 2, 3, 4], [91, 92, 93, 94, 95], 0), [91, 1, 92, 2, 93, 3, 94, 4, 95])
  const reviews = Array.from({ length: 34 }, (_, i) => i + 1)
  const news = [901, 902, 903, 904, 905, 906]
  const out = mixNew(reviews, news, 0)
  assert.equal(out.length, 40)
  assert.deepEqual(out.map((id, i) => (id > 900 ? i : -1)).filter((i) => i >= 0), [0, 7, 14, 20, 27, 34])
  // control: appending the new cards at the end is not an even spread
  assert.notDeepEqual(out, [...reviews, ...news])
})

test('a learning card is "due now" only when its time has come', () => {
  const justAhead = buildQueue([{ id: 1, queue: 1, due: NOW + 1 }, { id: 2, queue: 2, due: TODAY }], [], { new: 0, learning: 1, review: 1 }, NOW, 0)
  assert.deepEqual(justAhead.pools, { learnNow: [], reviews: [2], news: [], learnAhead: [1] })
  assert.deepEqual(justAhead.order, [2, 1])
  const exactly = buildQueue([{ id: 1, queue: 1, due: NOW }], [], { new: 0, learning: 1, review: 0 }, NOW, 0)
  assert.deepEqual(exactly.pools.learnNow, [1])
})

test('an empty deck gives an empty queue', () => {
  assert.deepEqual(buildQueue([], [], { new: 0, learning: 0, review: 0 }, NOW, 0).order, [])
})

test('minutesUntil: rounds up, ignores past times, at least one minute', () => {
  assert.equal(minutesUntil([NOW + 61, NOW + 3000], NOW), 2)
  assert.equal(minutesUntil([NOW + 1], NOW), 1)
  assert.equal(minutesUntil([NOW - 5], NOW), null)
  assert.equal(minutesUntil([], NOW), null)
})

test('toNewMix only accepts the three values Anki stores', () => {
  assert.equal(toNewMix(1), 1)
  assert.equal(toNewMix(2), 2)
  assert.equal(toNewMix(0), 0)
  assert.equal(toNewMix(7), 0)
  assert.equal(toNewMix(undefined), 0)
})

/** Answers the first card of the mix, rebuilds, and repeats: what the worker does. `keep` carries the progress between rebuilds. */
function session(keep: boolean): string[] {
  let reviews = [1, 2, 3, 4, 5, 6]
  let news = [91, 92, 93]
  let progress: MixProgress = { done: 0, newDone: 0 }
  const seen: string[] = []
  while (reviews.length + news.length > 0) {
    const first = mixNew(reviews, news, 0, keep ? progress : { done: 0, newDone: 0 })[0]
    const isNew = first > 90
    seen.push(isNew ? 'n' : 'r')
    if (isNew) news = news.filter((x) => x !== first)
    else reviews = reviews.filter((x) => x !== first)
    progress = { done: progress.done + 1, newDone: progress.newDone + (isNew ? 1 : 0) }
  }
  return seen
}

test('the mix keeps its place when the queue is rebuilt after every answer', () => {
  // 3 new through 6 reviews: a new card at positions 0, 3 and 6
  assert.deepEqual(session(true), ['n', 'r', 'r', 'n', 'r', 'r', 'n', 'r', 'r'])
})
test('control: rebuilding from scratch each time (no progress) puts every new card first', () => {
  assert.deepEqual(session(false), ['n', 'n', 'n', 'r', 'r', 'r', 'r', 'r', 'r'])
})
