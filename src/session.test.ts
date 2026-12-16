import { assert, test } from 'orca/testing'
import {
  answered, countLine, dayKey, formatDuration, IDLE_CAP_MS, keyAction, newSession, progressFraction, progressText, recheckDelayMs, recordAnswer, recordUndo, restoreSession, summarize,
  type KeyAction, type Phase
} from './session'

test('counting: answers and undo move the per-rating counts', () => {
  let s = newSession('Physics', 1000)
  s = recordAnswer(recordAnswer(recordAnswer(s, 3, 2000), 3, 3000), 1, 4000)
  assert.deepEqual(s.byEase, { 1: 1, 2: 0, 3: 2, 4: 0 })
  s = recordUndo(s, 3)
  assert.deepEqual(s.byEase, { 1: 1, 2: 0, 3: 1, 4: 0 })
  assert.equal(answered(s), 2)
  assert.equal(recordUndo(newSession('x', 0), 2).byEase[2], 0)
})

test('summary: counts by rating and time', () => {
  let s = newSession('d', 0)
  // five answers 10, 20, 30, 40 and 65 s apart: 165 s of answering
  let t = 0
  for (const [e, gap] of [[1, 10], [3, 20], [3, 30], [4, 40], [2, 65]] as const) s = recordAnswer(s, e, (t += gap * 1000))
  const sum = summarize(s)
  assert.deepEqual([sum.cards, sum.again, sum.hard, sum.good, sum.easy], [5, 1, 1, 2, 1])
  assert.equal(sum.text, '5 cards: 1 Again, 1 Hard, 2 Good, 1 Easy. 2 min 45 s.')
  assert.equal(summarize(newSession('d', 0)).text, 'No cards answered.')
  assert.equal(summarize(recordAnswer(newSession('d', 0), 3, 4000)).text, '1 card: 0 Again, 0 Hard, 1 Good, 0 Easy. 4 s.')
})

test('text: count line, progress, durations', () => {
  assert.equal(countLine({ new: 6, learning: 4, review: 34 }), '6 new / 4 learning / 34 review due')
  assert.equal(progressText(12, 22), '12 done, 22 left')
  assert.equal(progressFraction(12, 12), 0.5)
  assert.equal(progressFraction(0, 0), 1)
  assert.equal(formatDuration(59_000), '59 s')
  assert.equal(formatDuration(120_000), '2 min')
  assert.equal(formatDuration(3_900_000), '1 h 5 min')
})

const press = (key: string, phase: Phase, extra: Record<string, unknown> = {}): KeyAction => keyAction({ key, ...extra }, phase)
const assertKeys = (impl: typeof keyAction) => {
  const k = (key: string, phase: Phase, extra: Record<string, unknown> = {}) => impl({ key, ...extra }, phase)
  assert.deepEqual(k(' ', 'question'), { type: 'show' })
  assert.deepEqual(k('1', 'answer'), { type: 'rate', ease: 1 })
  assert.deepEqual(k('4', 'answer'), { type: 'rate', ease: 4 })
  // a digit before the answer is showing must not grade the card
  assert.equal(k('3', 'question'), null)
  // while a request is in flight nothing is accepted: key-repeat cannot answer twice
  assert.equal(k('3', 'busy'), null)
  assert.equal(k(' ', 'busy'), null)
  assert.equal(k('3', 'answer', { repeat: true }), null)
  assert.equal(k('3', 'answer', { metaKey: true }), null)
  assert.equal(k('5', 'answer'), null)
  assert.equal(k(' ', 'answer'), null)
}
/** Wrong on purpose: maps every digit and space whatever the phase. */
const sloppy: typeof keyAction = (e) => (e.key === ' ' ? { type: 'show' } : /^[1-4]$/.test(e.key) ? { type: 'rate', ease: Number(e.key) as 1 } : null)

test('keys: Space shows the answer, 1 to 4 rate it, nothing else does anything', () => {
  assertKeys(keyAction)
  assert.deepEqual(press('2', 'answer'), { type: 'rate', ease: 2 })
})
test('control: the key check fails on a mapping that ignores phase and repeat', () => {
  assert.throws(() => assertKeys(sloppy))
})

test('recheck: offline retries every 15 s, "later" follows the minutes, working screens never poll', () => {
  assert.equal(recheckDelayMs('offline', null), 15_000)
  assert.equal(recheckDelayMs('later', 5), 60_000)
  assert.equal(recheckDelayMs('later', null), 60_000)
  assert.equal(recheckDelayMs('question', null), null)
  assert.equal(recheckDelayMs('done', null), null)
})

test('time: a long break between two answers counts as at most two minutes', () => {
  const s = recordAnswer(recordAnswer(newSession('d', 0), 3, 10_000), 3, 10_000 + 3 * 3600_000)
  assert.equal(s.activeMs, 10_000 + IDLE_CAP_MS)
  // control: counting wall-clock time would give three hours
  assert.notEqual(s.activeMs, 3 * 3600_000 + 10_000)
})

test('session survives a closed panel: restored from storage for the same deck and day, never across decks or days', () => {
  const noon = new Date(2026, 11, 12, 12, 0, 0).getTime()
  let s = newSession('Physics', noon)
  s = recordAnswer(recordAnswer(s, 3, noon + 5000), 1, noon + 9000)
  const stored = JSON.parse(JSON.stringify(s)) // what storage:own hands back
  const back = restoreSession('Physics', stored, noon + 60_000)
  assert.deepEqual(back.byEase, { 1: 1, 2: 0, 3: 1, 4: 0 })
  assert.equal(back.activeMs, s.activeMs)
  assert.equal(answered(back), 2)
  // another deck, the next day, and junk each start fresh (control: a restore that ignores them would keep the counts)
  assert.equal(answered(restoreSession('SwiftUI', stored, noon)), 0)
  assert.equal(answered(restoreSession('Physics', stored, noon + 24 * 3600_000)), 0)
  assert.equal(answered(restoreSession('Physics', { deck: 'Physics', day: dayKey(noon), byEase: { 1: 'x' } }, noon)), 0)
  assert.equal(answered(restoreSession('Physics', null, noon)), 0)
  assert.equal(dayKey(noon), '2026-12-12')
})
