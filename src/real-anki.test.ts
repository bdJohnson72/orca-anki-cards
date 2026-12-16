// OPT-IN: talks to the REAL Anki on 127.0.0.1:8765. Run with ANKI_REAL=1 orca plugin test .
//
// Everything the plugin writes goes to a throwaway deck "OrcaReviewTest" that this test creates and
// deletes. A guard proxy sits between the worker and Anki and refuses any call that could change a
// card outside that deck (answerCards and guiUndo only for the test cards; no other write action
// at all), so a bug in the plugin cannot reach a real deck. Before and after, deckNames and the
// getDeckStats of every other deck are compared; they must be identical.
import { createServer } from 'node:net'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import katex from '../panel/vendor/katex/katex.js'
import * as main from './worker'
import { createClient, DEFAULT_URL, httpPost, type AnkiClient } from './anki'
import { mathSettings } from './math'
import { sanitizeHtml, splitCard } from './render'
import type { CardView, NextResult } from './protocol'

const REAL = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.ANKI_REAL === '1'
const DECK = 'OrcaReviewTest'
const READ_ONLY = new Set(['version', 'deckNames', 'getDeckStats', 'getDeckConfig', 'findCards', 'cardsInfo', 'cardsModTime', 'getLatestReviewID', 'retrieveMediaFile', 'getReviewsOfCards', 'getNumCardsReviewedToday', 'findNotes'])

// 8x8 PNG and a 0.25 s 440 Hz WAV, base64 (made by scripts, committed as text)
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGNgGAWjYBSMglEAAAYoAAEeNmqwAAAAAElFTkSuQmCC'
function wavB64(): string {
  const rate = 8000
  const n = rate / 4
  const bytes = new Uint8Array(44 + n * 2)
  const dv = new DataView(bytes.buffer)
  const put = (o: number, s: string) => [...s].forEach((ch, i) => (bytes[o + i] = ch.charCodeAt(0)))
  put(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); put(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true)
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); put(36, 'data'); dv.setUint32(40, n * 2, true)
  for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), true)
  let bin = ''
  bytes.forEach((b) => (bin += String.fromCharCode(b)))
  return btoa(bin)
}

type Guard = { url: string; seen: { action: string; params: Record<string, unknown> }[]; refused: string[]; close(): Promise<void> }

/** A proxy to the real AnkiConnect that only lets read actions and test-card writes through. */
async function startGuard(testCards: () => Set<number>): Promise<Guard> {
  const guard: Guard = { url: '', seen: [], refused: [], close: async () => {} }
  let lastAnswered: number | null = null
  const server = createServer((socket) => {
    let raw = ''
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('data', (chunk: string) => {
      raw += chunk
      const split = raw.indexOf('\r\n\r\n')
      if (split < 0) return
      const length = Number(/content-length:\s*(\d+)/i.exec(raw.slice(0, split))?.[1] ?? 0)
      const body = raw.slice(split + 4)
      if (Buffer.byteLength(body) < length) return
      const send = (text: string) => socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`)
      void (async () => {
        const req = JSON.parse(body) as { action: string; params?: Record<string, unknown> }
        guard.seen.push({ action: req.action, params: req.params ?? {} })
        const cards = testCards()
        let verdict: string | null = null
        if (req.action === 'answerCards') {
          const ids = ((req.params?.answers as { cardId: number }[]) ?? []).map((a) => a.cardId)
          if (ids.length === 0 || !ids.every((id) => cards.has(id))) verdict = `answerCards on a non-test card: ${ids.join(',')}`
          else lastAnswered = ids[ids.length - 1]
        } else if (req.action === 'guiUndo') {
          if (lastAnswered === null || !cards.has(lastAnswered)) verdict = 'guiUndo when the last answer was not a test card'
        } else if (!READ_ONLY.has(req.action)) {
          verdict = `write action not allowed: ${req.action}`
        }
        if (verdict) {
          guard.refused.push(verdict)
          return send(JSON.stringify({ result: null, error: `TEST GUARD: ${verdict}` }))
        }
        send(await httpPost(DEFAULT_URL, body, 20_000).catch((e: Error) => JSON.stringify({ result: null, error: e.message })))
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  guard.url = `http://127.0.0.1:${server.address().port}`
  guard.close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  return guard
}

async function snapshot(c: AnkiClient): Promise<{ names: string[]; stats: Record<string, unknown> }> {
  const names = ((await c.call('deckNames')) as string[]).filter((n) => n !== DECK).sort()
  const stats = (await c.call('getDeckStats', { decks: names })) as Record<string, { name: string; new_count: number; learn_count: number; review_count: number; total_in_deck: number }>
  const flat: Record<string, unknown> = {}
  for (const [id, s] of Object.entries(stats)) flat[id] = { name: s.name, new: s.new_count, learn: s.learn_count, review: s.review_count, total: s.total_in_deck }
  return { names, stats: flat }
}

test('real Anki: review round trip on a throwaway deck; real decks untouched', async () => {
  if (!REAL) {
    console.log('skipped: set ANKI_REAL=1 to run against the real Anki')
    return
  }
  const direct = createClient(DEFAULT_URL)
  const before = await snapshot(direct)
  assert.ok(!(await direct.call('deckNames') as string[]).includes(DECK), `${DECK} already exists; refusing to touch it`)
  console.log('BEFORE deckNames:', JSON.stringify(before.names))
  console.log('BEFORE stats:', JSON.stringify(before.stats))

  const stamp = Date.now()
  let noteIds: (number | null)[] = []
  let testCards = new Set<number>()
  const guard = await startGuard(() => testCards)
  const worker = await mountWorker(main, { host: mockHost({ storage: { ankiUrl: guard.url } }) })
  const log: string[] = []
  try {
    await direct.call('createDeck', { deck: DECK })
    await direct.call('storeMediaFile', { filename: '_orcareviewtest.png', data: PNG_B64 })
    await direct.call('storeMediaFile', { filename: '_orcareviewtest.wav', data: wavB64() })
    const basic = (front: string, back: string) => ({ deckName: DECK, modelName: 'Basic', fields: { Front: front, Back: back }, tags: ['orca-review-test'], options: { allowDuplicate: false } })
    noteIds = (await direct.call('addNotes', {
      notes: [
        basic(`ORT-${stamp}-1 What does a baseline give you?`, 'A number to beat.'),
        basic(`ORT-${stamp}-2 <b>Bold</b> <script>window.__pwned=1</script><ul><li>one</li></ul>`, 'Answer with <i>italics</i>'),
        { deckName: DECK, modelName: 'Cloze', fields: { Text: `ORT-${stamp}-3 A {{c1::baseline}} is the {{c2::simplest}} model.`, 'Back Extra': 'Extra' }, tags: ['orca-review-test'], options: { allowDuplicate: false } },
        basic(`ORT-${stamp}-4 Which color? <img src="_orcareviewtest.png">`, 'Blue.'),
        basic(`ORT-${stamp}-5 Listen: [sound:_orcareviewtest.wav]`, 'A tone.'),
        basic(`ORT-${stamp}-6 Plain last card`, 'Plain.')
      ]
    })) as (number | null)[]
    assert.ok(noteIds.every((n) => typeof n === 'number'), 'all six notes added')
    testCards = new Set((await direct.call('findCards', { query: `deck:${DECK}` })) as number[])
    assert.equal(testCards.size, 7, 'six notes, the Cloze makes two cards')

    // The panel's first requests.
    const decks = await worker.request('review.decks', {})
    assert.ok(decks.online && decks.decks.includes(DECK))

    const nextCard = async (): Promise<CardView> => {
      const r: NextResult = await worker.request('review.next', { deck: DECK })
      assert.equal(r.status, 'card', JSON.stringify(r))
      const view = (r as Extract<NextResult, { status: 'card' }>).card
      // The safety line of this whole test: the worker is only ever shown, and answers, test-deck cards.
      assert.equal(view.deckName, DECK)
      assert.ok(testCards.has(view.cardId))
      return view
    }
    const rate = async (c: CardView, ease: number) => {
      assert.equal(c.deckName, DECK)
      const r = await worker.request('review.answer', { deck: DECK, cardId: c.cardId, ease, token: c.token })
      assert.equal(r.status, 'ok', JSON.stringify(r))
    }
    const label = (c: CardView) => c.questionHtml.replace(/<[^>]+>/g, '').replace(`ORT-${stamp}-`, '#').slice(0, 40)

    // counts straight from Anki: 7 new, nothing else
    const first = (await worker.request('review.next', { deck: DECK })) as Extract<NextResult, { status: 'card' }>
    assert.deepEqual(first.counts, { new: 7, learning: 0, review: 0 })
    assert.match(first.card.questionHtml, /#?ORT-\d+-1 What does a baseline/)
    assert.deepEqual(first.card.buttons.map((b) => b.label), ['Again', 'Hard', 'Good', 'Easy'])
    assert.ok(first.card.buttons.every((b) => b.interval !== null), `intervals: ${JSON.stringify(first.card.buttons)}`)
    console.log('intervals shown on card 1:', JSON.stringify(first.card.buttons.map((b) => `${b.label} ${b.interval}`)))

    // Undo: answer, undo, and the card is exactly as before (reps, mod) and offered first again.
    const c1 = await nextCard()
    await rate(c1, 3)
    const undone = await worker.request('review.undo', { deck: DECK })
    assert.deepEqual(undone, { status: 'ok', ease: 3 })
    const again1 = await nextCard()
    assert.equal(again1.cardId, c1.cardId)
    assert.deepEqual(again1.token, c1.token)
    log.push('undo restored card 1 exactly (reps and mod equal)')

    // Walk the deck. Ratings per new card in order: 1 Hard, 2 Good, 3c1 Easy, 3c2 Easy, 4 Easy, 5 Easy, 6 Again.
    const plan = [2, 3, 4, 4, 4, 4, 1]
    const order: string[] = []
    for (const ease of plan) {
      const c = await nextCard()
      order.push(label(c))
      if (c.media.length > 0) {
        for (const file of c.media) {
          const m = await worker.request('review.media', { filename: file })
          assert.equal(m.status, 'ok', `${file}: ${JSON.stringify(m)}`)
          log.push(`media ${file}: ${(m as { mime: string }).mime}`)
        }
      }
      if (/ORT-\d+-3/.test(c.questionHtml) || /#3 /.test(label(c))) {
        assert.match(c.questionHtml, /class="cloze"/)
        assert.equal(c.answerOnlyHtml, null)
      }
      if (c.questionHtml.includes('<b>Bold</b>')) assert.ok(!/script/.test(c.questionHtml + c.answerFullHtml), 'script stripped')
      await rate(c, ease)
    }
    console.log('first seven cards in order:', JSON.stringify(order))
    assert.deepEqual(order.map((o) => o.slice(0, 2)), ['#1', '#2', '#3', '#3', '#4', '#5', '#6'])

    // Now the learning cards come back (learn-ahead), then the deck is done.
    let extra = 0
    for (;;) {
      const r: NextResult = await worker.request('review.next', { deck: DECK })
      if (r.status !== 'card') {
        console.log('final state:', JSON.stringify(r))
        assert.ok(r.status === 'done' || r.status === 'later', r.status)
        break
      }
      assert.equal(r.card.deckName, DECK)
      order.push(`again:${label(r.card)}`)
      await rate(r.card, 4)
      assert.ok(++extra < 10, 'the deck did not finish')
    }
    console.log('learning cards offered again:', JSON.stringify(order.slice(7)))
    assert.ok(extra >= 1, 'Again/Hard/Good cards were offered a second time')

    // Review time: AnkiConnect's answerCards records the time it took as roughly zero.
    const reviews = (await direct.call('getReviewsOfCards', { cards: [...testCards] })) as Record<string, { time: number; ease: number }[]>
    const times = Object.values(reviews).flat().map((r) => r.time)
    console.log('revlog rows for test cards:', times.length, 'times (ms):', JSON.stringify(times))

    assert.deepEqual(guard.refused, [], `guard refused: ${guard.refused.join('; ')}`)
    const writes = guard.seen.filter((s) => !READ_ONLY.has(s.action)).map((s) => s.action)
    console.log('write actions the worker sent:', JSON.stringify([...new Set(writes)]), 'count', writes.length)
    assert.deepEqual([...new Set(writes)].sort(), ['answerCards', 'guiUndo'])
    console.log(log.join('\n'))

    // Peek (read-only) at a real deck through the same guard: nothing is answered, nothing is refused.
    const realDeck = decks.decks.find((d: string) => d !== DECK) ?? 'Default'
    const peek: NextResult = await worker.request('review.next', { deck: realDeck })
    console.log(`peek at ${realDeck}:`, peek.status, peek.status === 'card' ? JSON.stringify(peek.counts) + ' first card #' + peek.card.cardId + ' ' + peek.card.state : '')
    assert.equal(guard.refused.length, 0)
  } finally {
    await worker.deactivate()
    await guard.close()
    if (noteIds.length > 0) await direct.call('deleteNotes', { notes: noteIds.filter((n): n is number => typeof n === 'number') })
    await direct.call('deleteDecks', { decks: [DECK], cardsToo: true })
    for (const f of ['_orcareviewtest.png', '_orcareviewtest.wav']) await direct.call('deleteMediaFile', { filename: f })
    const after = await snapshot(direct)
    console.log('AFTER deckNames:', JSON.stringify(after.names))
    console.log('AFTER stats:', JSON.stringify(after.stats))
    console.log('deckNames identical:', JSON.stringify(before.names) === JSON.stringify(after.names), '| getDeckStats identical:', JSON.stringify(before.stats) === JSON.stringify(after.stats))
    assert.deepEqual(after.names, before.names)
    assert.deepEqual(after.stats, before.stats)
    assert.ok(!((await direct.call('deckNames')) as string[]).includes(DECK), 'the test deck is deleted')
  }
})

// Same file as the round trip above on purpose: both use OrcaReviewTest, and tests of one file run one after the other (separate files run side by side).
test('real Anki: every math style reaches the panel as math spans (Basic first card through the worker; the Cloze note through cardsInfo and the same sanitizer)', async () => {
  if (!REAL) return
  const direct = createClient(DEFAULT_URL)
  const stats = async () => {
    const names = ((await direct.call('deckNames', {})) as string[]).filter((d) => d !== DECK).sort()
    return JSON.stringify([names, await direct.call('getDeckStats', { decks: names })])
  }
  const before = await stats()
  const existed = ((await direct.call('deckNames', {})) as string[]).includes(DECK)
  assert.ok(!existed || ((await direct.call('findCards', { query: `deck:${DECK}` })) as number[]).length === 0, `${DECK} already holds cards; refusing to touch it`)
  await direct.call('createDeck', { deck: DECK })
  const ids: number[] = []
  const worker = await mountWorker(main, { host: mockHost({ storage: {} }) })
  try {
    const added = (await direct.call('addNotes', {
      notes: [
        { deckName: DECK, modelName: 'Basic', fields: { Front: 'F \\(\\bar{x}\\) [$]a_1[/$] [latex]x^2[/latex]', Back: 'B \\[\\frac{a}{b}\\] [$$]\\sum x[/$$] (\\(\\mu\\))' }, options: { allowDuplicate: true } },
        { deckName: DECK, modelName: 'Cloze', fields: { Text: 'Mean {{c1::\\(\\bar{x}\\)}} and \\(a + {{c2::b}}\\)', 'Back Extra': 'extra \\(z\\)' }, options: { allowDuplicate: true } }
      ]
    })) as (number | null)[]
    ids.push(...added.filter((n): n is number => typeof n === 'number'))
    assert.equal(ids.length, 2)
    const seen: string[] = []
    for (let i = 0; i < 4; i++) {
      const r: NextResult = await worker.request('review.next', { deck: DECK })
      if (r.status !== 'card') break
      seen.push(`${r.card.questionHtml}\n${r.card.answerFullHtml}`)
      // answer nothing: the same card comes back, so stop after one pass over the first card's text
      break
    }
    assert.equal(seen.length, 1)
    const html = seen[0]
    // no delimiter and no latex image tag is left; every span carries a kind and a source KaTeX can read (or a [latex] source)
    assert.ok(!/\\\(|\\\[|\[\$|\[latex\]|<img[^>]*latex/.test(html), html)
    const spans = [...html.matchAll(/data-math="(\w+)" data-tex="([^"]*)"/g)]
    assert.ok(spans.length >= 2, html)
    for (const [, kind, enc] of spans) if (kind !== 'latex') katex.renderToString(decodeURIComponent(enc), mathSettings(kind as 'inline' | 'display') as never)
    // The Cloze note: read its cards with cardsInfo (read-only) and run them through the same split and sanitizer the worker uses.
    const all = (await direct.call('findCards', { query: `deck:${DECK}` })) as number[]
    assert.ok(all.length >= 3, 'Basic has one card, the two-cloze note has two')
    const infos = (await direct.call('cardsInfo', { cards: all })) as { modelName: string; question: string; answer: string }[]
    const clozes = infos.filter((i) => i.modelName === 'Cloze')
    assert.equal(clozes.length, 2)
    for (const info of clozes) {
      const split = splitCard(info.question, info.answer)
      const answer = sanitizeHtml(split.answerFull)
      assert.ok(!/\\\(|\\\[/.test(answer), `a delimiter is left in a cloze answer: ${answer}`)
      assert.ok((answer.match(/class="math"/g) ?? []).length >= 3, answer)
      assert.ok(/<span class="cloze(?:-inactive)?" data-ordinal="\d+"><span class="math"/.test(answer), `no math inside the cloze span: ${answer}`)
      assert.ok(sanitizeHtml(split.question).includes('class="math"'), 'math around the cloze is typeset on the question side too')
    }
  } finally {
    await worker.deactivate()
    if (ids.length > 0) await direct.call('deleteNotes', { notes: ids })
    if (!existed) await direct.call('deleteDecks', { decks: [DECK], cardsToo: true })
  }
  assert.equal(await stats(), before, 'a deck other than the test deck changed')
  assert.deepEqual(await direct.call('findCards', { query: `deck:${DECK}` }), [])
  assert.equal(((await direct.call('deckNames', {})) as string[]).includes(DECK), existed)
})
