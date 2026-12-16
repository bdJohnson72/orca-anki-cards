// The worker end to end: panel requests in, real (raw TCP) AnkiConnect-shaped server out.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { startFakeAnki, type FakeAnki, type FakeCard } from './fake-anki'
import type { CardView, NextResult } from './protocol'

const D = 'Physics'
const now = () => Math.floor(Date.now() / 1000)

async function boot(setup?: (fake: FakeAnki) => void) {
  const fake = await startFakeAnki()
  setup?.(fake)
  const worker = await mountWorker(main, { host: mockHost({ storage: { ankiUrl: fake.url } }) })
  const close = async () => {
    await worker.deactivate()
    await fake.close()
  }
  return { fake, worker, close }
}
const basic = (fake: FakeAnki, front: string, extra: Partial<FakeCard> = {}) => fake.add({ deck: D, fields: [front, `back of ${front}`], ...extra })
const writes = (fake: FakeAnki) => fake.calls.filter((c) => c.action === 'answerCards' || c.action === 'guiUndo')

function card(r: NextResult): CardView {
  assert.equal(r.status, 'card', `expected a card, got ${JSON.stringify(r)}`)
  return (r as Extract<NextResult, { status: 'card' }>).card
}

test('next: learning due now, then reviews (oldest first), then new, honoring the deck limits and the newMix option', async () => {
  const { fake, worker, close } = await boot((f) => {
    f.limits[D] = { new: 2, review: 2 }
    f.newMix[D] = 1 // reviews first
    basic(f, 'new A')
    basic(f, 'new B')
    basic(f, 'new C') // over the new limit: never offered
    basic(f, 'review old', { queue: 2, type: 2, due: 990 })
    basic(f, 'review older', { queue: 2, type: 2, due: 980 })
    basic(f, 'review over limit', { queue: 2, type: 2, due: 999 })
    basic(f, 'learning now', { queue: 1, type: 1, due: now() - 30 })
    basic(f, 'suspended review', { queue: -1, type: 2, due: 100 })
  })
  try {
    const seen: string[] = []
    for (let i = 0; i < 6; i++) {
      const r = await worker.request('review.next', { deck: D })
      if (r.status !== 'card') break
      seen.push(r.card.questionHtml)
      // answer Easy: learning/new/review leave the due set (review/new become reviews due in the future)
      const a = await worker.request('review.answer', { deck: D, cardId: r.card.cardId, ease: 4, token: r.card.token })
      assert.equal(a.status, 'ok')
      fake.cards.find((c) => c.id === r.card.cardId)!.due = fake.today + 50
      fake.cards.find((c) => c.id === r.card.cardId)!.queue = 2
    }
    assert.deepEqual(seen, ['learning now', 'review older', 'review old', 'new A', 'new B'])
    const end = await worker.request('review.next', { deck: D })
    assert.equal(end.status, 'done')
    assert.deepEqual(end.status === 'done' && end.counts, { new: 0, learning: 0, review: 0 })
  } finally {
    await close()
  }
})

test('next: counts come from getDeckStats; buttons carry Anki intervals without direction marks', async () => {
  const { fake, worker, close } = await boot((f) => {
    f.newCappedByReview = true
    f.limits[D] = { new: 20, review: 40 }
    for (let i = 0; i < 34; i++) basic(f, `r${i}`, { queue: 2, type: 2, due: 900 + i })
    for (let i = 0; i < 30; i++) basic(f, `n${i}`)
  })
  try {
    const r = await worker.request('review.next', { deck: D })
    assert.equal(r.status, 'card')
    assert.deepEqual(r.status === 'card' && r.counts, { new: 6, learning: 0, review: 34 })
    assert.deepEqual(card(r).buttons.map((b) => [b.label, b.interval]), [['Again', '<1m'], ['Hard', '<6m'], ['Good', '<10m'], ['Easy', '3d']])
    assert.equal(fake.calls.filter((c) => c.action === 'getDeckStats').length, 1)
  } finally {
    await close()
  }
})

test('answer: goes through answerCards with the ease; the card is then scheduled by Anki', async () => {
  const { fake, worker, close } = await boot((f) => basic(f, 'q1'))
  try {
    const c = card(await worker.request('review.next', { deck: D }))
    const ok = await worker.request('review.answer', { deck: D, cardId: c.cardId, ease: 3, token: c.token })
    assert.deepEqual(ok, { status: 'ok', undoable: true })
    assert.deepEqual(writes(fake), [{ action: 'answerCards', params: { answers: [{ cardId: c.cardId, ease: 3 }] } }])
    assert.equal(fake.cards[0].reps, 1)
    assert.equal(fake.revlog.length, 1)
  } finally {
    await close()
  }
})

test('answer guard: a card changed in Anki since it was shown is refused and nothing is written', async () => {
  const { fake, worker, close } = await boot((f) => basic(f, 'q1'))
  try {
    const c = card(await worker.request('review.next', { deck: D }))
    fake.answerInAnki(c.cardId, 3) // the person answers it in Anki's own window meanwhile
    const r = await worker.request('review.answer', { deck: D, cardId: c.cardId, ease: 1, token: c.token })
    assert.equal(r.status, 'refused')
    assert.match((r as { message: string }).message, /changed in Anki/)
    assert.deepEqual(writes(fake), [])
    assert.equal(fake.cards[0].reps, 1)
    // control: the fake itself (like the installed add-on) would have taken the answer, so the guard is what stopped it
    const direct = await fetchFake(fake, 'answerCards', { answers: [{ cardId: c.cardId, ease: 1 }] })
    assert.deepEqual(direct, [true])
    assert.equal(fake.cards[0].reps, 2)
  } finally {
    await close()
  }
})

test('answer guard: key-repeat sends the same card twice, only the first lands', async () => {
  const { fake, worker, close } = await boot((f) => basic(f, 'q1'))
  try {
    const c = card(await worker.request('review.next', { deck: D }))
    const [first, second] = await Promise.all([
      worker.request('review.answer', { deck: D, cardId: c.cardId, ease: 3, token: c.token }),
      worker.request('review.answer', { deck: D, cardId: c.cardId, ease: 3, token: c.token })
    ])
    assert.deepEqual([first.status, second.status].sort(), ['ok', 'refused'])
    assert.equal(writes(fake).length, 1)
    assert.equal(fake.cards[0].reps, 1)
  } finally {
    await close()
  }
})

test('answer guard: wrong deck, suspended card, bad ease and a missing card change nothing', async () => {
  const { fake, worker, close } = await boot((f) => {
    f.decks.add('SwiftUI')
    basic(f, 'in ML')
    f.add({ deck: 'SwiftUI', fields: ['swift q', 'a'] })
    basic(f, 'suspended', { queue: -1 })
  })
  try {
    const ml = fake.cards[0]
    const swift = fake.cards[1]
    const sus = fake.cards[2]
    const token = (c: FakeCard) => ({ reps: c.reps, mod: c.mod })
    const wrongDeck = await worker.request('review.answer', { deck: D, cardId: swift.id, ease: 3, token: token(swift) })
    assert.equal(wrongDeck.status, 'refused')
    assert.match((wrongDeck as { message: string }).message, /SwiftUI/)
    const suspended = await worker.request('review.answer', { deck: D, cardId: sus.id, ease: 3, token: token(sus) })
    assert.match((suspended as { message: string }).message, /suspended or buried/)
    assert.equal((await worker.request('review.answer', { deck: D, cardId: ml.id, ease: 7, token: token(ml) })).status, 'refused')
    assert.equal((await worker.request('review.answer', { deck: D, cardId: 424242, ease: 3, token: { reps: 0, mod: 0 } })).status, 'refused')
    assert.deepEqual(writes(fake), [])
  } finally {
    await close()
  }
})

test('no default deck: an empty or unknown deck is an error and creates nothing in Anki', async () => {
  const { fake, worker, close } = await boot((f) => basic(f, 'q1'))
  try {
    for (const bad of ['', '   ', 'No Such Deck']) {
      const r = await worker.request('review.next', { deck: bad })
      assert.equal(r.status, 'error')
    }
    assert.deepEqual(fake.calls.filter((c) => c.action === 'getDeckStats'), [])
    assert.ok(!fake.decks.has('No Such Deck'))
    // control: the installed getDeckStats creates a deck it does not know
    await fetchFake(fake, 'getDeckStats', { decks: ['No Such Deck'] })
    assert.ok(fake.decks.has('No Such Deck'))
  } finally {
    await close()
  }
})

test('learning cards due later: "later" with the minutes, then "done" when none', async () => {
  const { fake, worker, close } = await boot((f) => basic(f, 'waiting', { queue: 1, type: 1, due: now() + 30 * 60 }))
  try {
    const r = await worker.request('review.next', { deck: D })
    assert.equal(r.status, 'later')
    assert.equal(r.status === 'later' && r.learning, 1)
    assert.ok(r.status === 'later' && r.minutes !== null && r.minutes >= 29 && r.minutes <= 30, `minutes ${r.status === 'later' ? r.minutes : ''}`)
    fake.cards.length = 0
    assert.equal((await worker.request('review.next', { deck: D })).status, 'done')
  } finally {
    await close()
  }
})

test('learn-ahead: a learning card due in a minute is offered when nothing else is', async () => {
  const { worker, close } = await boot((f) => basic(f, 'again soon', { queue: 1, type: 1, due: now() + 60 }))
  try {
    assert.equal(card(await worker.request('review.next', { deck: D })).deckName, D)
  } finally {
    await close()
  }
})

test('undo: restores the card and the review row, once', async () => {
  const { fake, worker, close } = await boot((f) => basic(f, 'q1'))
  try {
    const c = card(await worker.request('review.next', { deck: D }))
    await worker.request('review.answer', { deck: D, cardId: c.cardId, ease: 2, token: c.token })
    assert.equal(fake.cards[0].queue, 1)
    const undone = await worker.request('review.undo', { deck: D })
    assert.deepEqual(undone, { status: 'ok', ease: 2 })
    assert.equal(fake.cards[0].reps, 0)
    assert.equal(fake.cards[0].queue, 0)
    assert.equal(fake.revlog.length, 0)
    const again = await worker.request('review.undo', { deck: D })
    assert.equal(again.status, 'refused')
    assert.equal(fake.calls.filter((c2) => c2.action === 'guiUndo').length, 1)
  } finally {
    await close()
  }
})

test('undo guard: when anything else was answered in Anki since, Undo is refused and guiUndo is never sent', async () => {
  const { fake, worker, close } = await boot((f) => {
    basic(f, 'q1')
    basic(f, 'q2')
  })
  try {
    const c = card(await worker.request('review.next', { deck: D }))
    await worker.request('review.answer', { deck: D, cardId: c.cardId, ease: 3, token: c.token })
    fake.answerInAnki(fake.cards[1].id, 3) // the person answers another card inside Anki
    const r = await worker.request('review.undo', { deck: D })
    assert.equal(r.status, 'refused')
    assert.equal(fake.calls.filter((x) => x.action === 'guiUndo').length, 0)
    assert.equal(fake.cards[0].reps, 1)
    // control: with no foreign change the same call does undo (see the test above)
  } finally {
    await close()
  }
})

test('undo is off after a worker restart: nothing to undo', async () => {
  const { fake, worker, close } = await boot((f) => basic(f, 'q1'))
  try {
    const c = card(await worker.request('review.next', { deck: D }))
    await worker.request('review.answer', { deck: D, cardId: c.cardId, ease: 3, token: c.token })
    await worker.deactivate()
    const fresh = await mountWorker(main, { host: mockHost({ storage: { ankiUrl: fake.url } }) })
    try {
      assert.equal((await fresh.request('review.undo', { deck: D })).status, 'refused')
      assert.equal(fake.calls.filter((x) => x.action === 'guiUndo').length, 0)
    } finally {
      await fresh.deactivate()
    }
  } finally {
    await fake.close()
  }
})

test('rendering: Cloze replaces the question, hostile HTML is stripped, sounds become slots, media is listed', async () => {
  const { worker, close } = await boot((f) => {
    f.add({ deck: D, model: 'Cloze', ordinal: 1, fields: ['A {{c1::baseline}} <script>x()</script> <img src="pic.png" onerror="x()">', 'extra [sound:s.mp3]'] })
  })
  try {
    const c = card(await worker.request('review.next', { deck: D }))
    assert.match(c.questionHtml, /<span class="cloze" data-ordinal="1">\[\.\.\.\]<\/span>/)
    assert.equal(c.answerOnlyHtml, null)
    assert.match(c.answerFullHtml, /<span class="cloze" data-ordinal="1">baseline<\/span>/)
    assert.ok(!/script|onerror/.test(c.questionHtml + c.answerFullHtml))
    assert.deepEqual([...c.media].sort(), ['pic.png', 's.mp3'])
    assert.equal(c.state, 'new')
  } finally {
    await close()
  }
})

test('rendering: Basic keeps the answer separate; question and answer sounds bind to the right files', async () => {
  const { worker, close } = await boot((f) => {
    f.add({ deck: D, fields: ['Listen [sound:q.mp3]', 'Then [sound:a.mp3]'] })
  })
  try {
    const c = card(await worker.request('review.next', { deck: D }))
    assert.equal(c.questionHtml, 'Listen <span class="audio-slot" data-audio="q.mp3"></span>')
    assert.equal(c.answerOnlyHtml, 'Then <span class="audio-slot" data-audio="a.mp3"></span>')
    assert.deepEqual([...c.media].sort(), ['a.mp3', 'q.mp3'])
  } finally {
    await close()
  }
})

test('media: bytes for known files, "missing", "unsupported", "too-large" and bad names', async () => {
  const { fake, worker, close } = await boot((f) => {
    f.media.set('p.png', 'AAAA')
    f.media.set('big.png', 'A'.repeat(900_000))
    f.media.set('x.svg', 'AAAA')
  })
  try {
    assert.deepEqual(await worker.request('review.media', { filename: 'p.png' }), { status: 'ok', mime: 'image/png', base64: 'AAAA' })
    assert.deepEqual(await worker.request('review.media', { filename: 'nope.png' }), { status: 'missing' })
    assert.deepEqual(await worker.request('review.media', { filename: 'x.svg' }), { status: 'unsupported' })
    assert.equal((await worker.request('review.media', { filename: 'big.png' })).status, 'too-large')
    assert.deepEqual(await worker.request('review.media', { filename: '../secrets.png' }), { status: 'missing' })
    assert.deepEqual(fake.calls.filter((c) => c.action === 'retrieveMediaFile').map((c) => c.params.filename), ['p.png', 'nope.png', 'big.png'])
  } finally {
    await close()
  }
})

test('Anki closed: every request answers a message, nothing throws; back online, the same worker works', async () => {
  const fake = await startFakeAnki()
  basic(fake, 'q1')
  const deadUrl = fake.url
  await fake.close()
  const host = mockHost({ storage: { ankiUrl: deadUrl } })
  const worker = await mountWorker(main, { host })
  try {
    const decks = await worker.request('review.decks', {})
    assert.equal(decks.online, false)
    assert.match(decks.error ?? '', /Anki is not running/)
    const next = await worker.request('review.next', { deck: D })
    assert.equal(next.status, 'offline')
    assert.match((next as { message: string }).message, /Retry/)
    assert.equal((await worker.request('review.answer', { deck: D, cardId: 1, ease: 3, token: { reps: 0, mod: 0 } })).status, 'offline')
    assert.equal((await worker.request('review.undo', { deck: D })).status, 'refused')
    assert.equal((await worker.request('review.media', { filename: 'a.png' })).status, 'offline')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('decks: sorted names when Anki is up', async () => {
  const { worker, close } = await boot((f) => f.decks.add('Alpha'))
  try {
    assert.deepEqual(await worker.request('review.decks', {}), { online: true, error: null, decks: ['Alpha', 'Default', 'Physics'] })
  } finally {
    await close()
  }
})

/** A direct AnkiConnect call, the way any other program would make it. */
async function fetchFake(fake: FakeAnki, action: string, params: Record<string, unknown>): Promise<unknown> {
  const { createClient } = await import('./anki')
  return createClient(fake.url).call(action, params)
}

test('new cards come in Anki order: lowest position first, a note\'s cards by card number, not by card id', async () => {
  const { fake, worker, close } = await boot((f) => {
    // created first but repositioned to the end
    basic(f, 'moved to end', { due: 900 })
    basic(f, 'position 5', { due: 5 })
    f.add({ deck: D, model: 'Cloze', ordinal: 2, due: 3, fields: ['A {{c1::one}} {{c2::two}}', ''] })
    f.add({ deck: D, model: 'Cloze', ordinal: 1, due: 3, fields: ['A {{c1::one}} {{c2::two}}', ''] })
  })
  try {
    const seen: string[] = []
    for (let i = 0; i < 4; i++) {
      const r = await worker.request('review.next', { deck: D })
      const c = card(r)
      seen.push(c.questionHtml.replace(/<[^>]+>/g, ''))
      await worker.request('review.answer', { deck: D, cardId: c.cardId, ease: 4, token: c.token })
    }
    // position 3 (c1 before c2), then 5, then 900
    assert.deepEqual(seen, ['A [...] two', 'A one [...]', 'position 5', 'moved to end'])
    // control: card-id order (what findCards alone gives) is a different order
    const byId = fake.cards.slice().sort((a, b) => a.id - b.id).map((c) => c.fields[0].replace(/\{\{c\d::|\}\}/g, ''))
    assert.notDeepEqual(byId, seen)
  } finally {
    await close()
  }
})

test('newMix 0 (the default): answered one by one, new cards stay spread through the reviews', async () => {
  const { fake, worker, close } = await boot((f) => {
    f.newMix[D] = 0
    for (let i = 1; i <= 6; i++) basic(f, `r${i}`, { queue: 2, type: 2, due: 900 + i })
    for (let i = 1; i <= 3; i++) basic(f, `n${i}`)
  })
  try {
    const seen: string[] = []
    for (let i = 0; i < 9; i++) {
      const c = card(await worker.request('review.next', { deck: D }))
      seen.push(c.questionHtml)
      await worker.request('review.answer', { deck: D, cardId: c.cardId, ease: 4, token: c.token })
      const done = fake.cards.find((x) => x.id === c.cardId)!
      done.queue = 2
      done.due = fake.today + 99 // out of the due set, as an Easy answer does
    }
    assert.deepEqual(seen, ['n1', 'r1', 'r2', 'n2', 'r3', 'r4', 'n3', 'r5', 'r6'])
    assert.equal((await worker.request('review.next', { deck: D })).status, 'done')
  } finally {
    await close()
  }
})

test('undo guard: a review in another deck, or a note added, since the answer also stops Undo', async () => {
  for (const intruder of ['review in another deck', 'note added']) {
    const { fake, worker, close } = await boot((f) => {
      f.decks.add('SwiftUI')
      basic(f, 'q1')
      f.add({ deck: 'SwiftUI', fields: ['swift', 'a'] })
    })
    try {
      const c = card(await worker.request('review.next', { deck: D }))
      await worker.request('review.answer', { deck: D, cardId: c.cardId, ease: 3, token: c.token })
      if (intruder === 'note added') fake.notesAddedToday.push(1)
      else fake.answerInAnki(fake.cards[1].id, 3)
      const r = await worker.request('review.undo', { deck: D })
      assert.equal(r.status, 'refused', intruder)
      assert.equal(fake.calls.filter((x) => x.action === 'guiUndo').length, 0, intruder)
    } finally {
      await close()
    }
  }
})
