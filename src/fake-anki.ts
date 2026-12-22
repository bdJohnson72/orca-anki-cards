// A fake AnkiConnect for tests, behaving like the installed (legacy) add-on where it matters:
//  - a raw TCP server that writes a bare HTTP reply and closes the socket (the real add-on does; a
//    client that pools sockets then fails on its second call with ECONNRESET),
//  - HTTP 200 with { error } for every failure,
//  - `answerCards` that answers ANY card id (the installed add-on has no due, suspended or deck check),
//  - `getDeckStats` counts that already apply the daily limits, `findCards` that does NOT,
//  - a one-step `guiUndo` that restores the card and deletes its review row,
//  - `findCards` that throws on a query it does not know, so a wrongly built query fails loudly.
import { createServer } from 'node:net'

export type FakeCard = {
  id: number
  deck: string
  model: 'Basic' | 'Cloze'
  /** Ordered field values: Basic = [Front, Back], Cloze = [Text, Back Extra]. */
  fields: [string, string]
  /** Cloze card number (c1 = 1); Basic is 1. */
  ordinal: number
  queue: number
  type: number
  /** New: position. Learning: epoch seconds. Review and day-learning: day number. */
  due: number
  reps: number
  mod: number
}

export type FakeAnki = {
  url: string
  cards: FakeCard[]
  decks: Set<string>
  limits: Record<string, { new: number; review: number }>
  newMix: Record<string, number>
  /** When set, new cards are capped by what is left of the review limit, like the real v3 scheduler on a real deck with these limits. */
  newCappedByReview: boolean
  media: Map<string, string>
  /** Note ids the fake reports for `added:1`. */
  notesAddedToday: number[]
  revlog: { id: number; cid: number; ease: number; kind: 'new' | 'learn' | 'review' }[]
  calls: { action: string; params: Record<string, unknown> }[]
  /** Epoch seconds the fake treats as now; defaults to the real clock. */
  nowSec: () => number
  today: number
  add(card: Partial<FakeCard> & { deck: string; fields: [string, string] }): FakeCard
  /** Someone answers the card inside Anki itself (not through the plugin). */
  answerInAnki(cardId: number, ease: number): void
  /** Edits a card behind the plugin's back: `mod` changes. */
  touch(cardId: number): void
  close(): Promise<void>
}

const SOUND = /\[sound:([^\]]+)\]/g
const ISO = (n: string) => `\u2068${n}\u2069`

export async function startFakeAnki(options: { decks?: string[]; closeAfterMs?: number } = {}): Promise<FakeAnki> {
  let nextId = 1_700_000_000_000
  let revSeq = 0
  const undo: { card: FakeCard; revId: number }[] = []
  const fake: FakeAnki = {
    url: '',
    cards: [],
    decks: new Set(options.decks ?? ['Default', 'Physics']),
    limits: {},
    newMix: {},
    newCappedByReview: false,
    media: new Map(),
    notesAddedToday: [],
    revlog: [],
    calls: [],
    nowSec: () => Math.floor(Date.now() / 1000),
    today: 1000,
    add(partial) {
      const card: FakeCard = {
        id: nextId++, model: 'Basic', ordinal: 1, queue: 0, type: 0, due: nextId, reps: 0, mod: fake.nowSec() - 5000, ...partial
      } as FakeCard
      fake.cards.push(card)
      return card
    },
    answerInAnki: (id, ease) => schedule(find(id), ease),
    touch(id) {
      find(id).mod += 1
    },
    close: async () => {}
  }

  const find = (id: number): FakeCard => {
    const c = fake.cards.find((x) => x.id === id)
    if (!c) throw new Error(`Card was not found: ${id}`)
    return c
  }
  const inTree = (card: FakeCard, deck: string) => card.deck === deck || card.deck.startsWith(`${deck}::`)
  const limit = (deck: string) => fake.limits[deck] ?? { new: 20, review: 200 }

  function schedule(card: FakeCard, ease: number): void {
    const now = fake.nowSec()
    const kind = card.queue === 2 ? 'review' : card.queue === 0 ? 'new' : 'learn'
    undo.push({ card: { ...card }, revId: 0 })
    card.reps += 1
    card.mod = now
    if (card.queue === 2) {
      if (ease === 1) Object.assign(card, { queue: 1, type: 3, due: now + 600 })
      else card.due = fake.today + [0, 0, 3, 6, 10][ease]
    } else if (card.queue === 0 || card.queue === 1) {
      if (ease === 1) Object.assign(card, { queue: 1, type: 1, due: now + 60 })
      else if (ease === 2) Object.assign(card, { queue: 1, type: 1, due: now + 360 })
      else if (ease === 3) Object.assign(card, { queue: 1, type: 1, due: now + 600 })
      else Object.assign(card, { queue: 2, type: 2, due: fake.today + 4 })
    } else if (card.queue === 3) {
      Object.assign(card, { queue: 2, type: 2, due: fake.today + 2 })
    }
    const revId = now * 1000 + revSeq++
    fake.revlog.push({ id: revId, cid: card.id, ease, kind })
    undo[undo.length - 1].revId = revId
  }

  const isDue = (c: FakeCard) =>
    ((c.queue === 2 || c.queue === 3) && c.due <= fake.today) || (c.queue === 1 && c.due <= fake.nowSec() + 1200)

  function search(query: string): number[] {
    const TOKEN = /-?deck:"(?:\\.|[^"\\])*"|-?is:\w+/g
    const tokens = query.match(TOKEN) ?? []
    if (query.replace(TOKEN, '').trim() !== '') throw new Error(`unsupported search: ${query}`)
    let out = fake.cards.slice()
    for (const t of tokens) {
      const negate = t.startsWith('-')
      const body = negate ? t.slice(1) : t
      let pred: (c: FakeCard) => boolean
      if (body.startsWith('deck:')) {
        const name = body.slice(6, -1).replace(/\\(.)/g, '$1')
        pred = (c) => inTree(c, name)
      } else {
        switch (body) {
          case 'is:due': pred = isDue; break
          case 'is:new': pred = (c) => c.type === 0; break
          case 'is:learn': pred = (c) => c.type === 1 || c.type === 3; break
          case 'is:suspended': pred = (c) => c.queue === -1; break
          case 'is:buried': pred = (c) => c.queue === -2 || c.queue === -3; break
          default: throw new Error(`unsupported search: ${t}`)
        }
      }
      out = out.filter((c) => (negate ? !pred(c) : pred(c)))
    }
    return out.map((c) => c.id)
  }

  function render(c: FakeCard): { question: string; answer: string; sounds: { q: string[]; a: string[] } } {
    const [f0, f1] = c.fields
    const names = c.model === 'Basic' ? ['Front', 'Back'] : ['Text', 'Back Extra']
    void names
    const style = '<style>.card {\n    font-family: arial;\n    color: black;\n    background-color: white;\n}\n</style>'
    const qSounds: string[] = []
    const aSounds: string[] = []
    const play = (side: 'q' | 'a', list: string[]) => (_m: string, name: string) => {
      list.push(name)
      return `[anki:play:${side}:${list.length - 1}]`
    }
    if (c.model === 'Basic') {
      const q = f0.replace(SOUND, play('q', qSounds))
      const a = f1.replace(SOUND, play('a', aSounds))
      return { question: `${style}${q}`, answer: `${style}${q}\n\n<hr id=answer>\n\n${a}`, sounds: { q: qSounds, a: aSounds } }
    }
    const cloze = (reveal: boolean) =>
      f0.replace(/\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g, (_m, n: string, text: string) =>
        Number(n) === c.ordinal
          ? reveal
            ? `<span class="cloze" data-ordinal="${n}">${text}</span>`
            : `<span class="cloze" data-cloze="${text}" data-ordinal="${n}">[...]</span>`
          : `<span class="cloze-inactive" data-ordinal="${n}">${text}</span>`
      )
    return { question: `${style}${cloze(false)}`, answer: `${style}${cloze(true)}<br>\n${f1}`, sounds: { q: [], a: [] } }
  }

  function info(c: FakeCard) {
    const r = render(c)
    const names = c.model === 'Basic' ? ['Front', 'Back'] : ['Text', 'Back Extra']
    return {
      cardId: c.id,
      fields: { [names[0]]: { value: c.fields[0], order: 0 }, [names[1]]: { value: c.fields[1], order: 1 } },
      question: r.question,
      answer: r.answer,
      modelName: c.model,
      ord: c.ordinal - 1,
      deckName: c.deck,
      queue: c.queue,
      type: c.type,
      due: c.due,
      reps: c.reps,
      mod: c.mod,
      nextReviews: [`<${ISO('1')}m`, `<${ISO('6')}m`, `<${ISO('10')}m`, `${ISO('3')}d`]
    }
  }

  function stats(deck: string) {
    const here = fake.cards.filter((c) => inTree(c, deck))
    const lim = limit(deck)
    // Like Anki, the daily limits count what was already answered today.
    const doneToday = (kind: string) => fake.revlog.filter((r) => r.kind === kind && inTree(find(r.cid), deck)).length
    const review = Math.min(Math.max(0, lim.review - doneToday('review')), here.filter((c) => c.queue === 2 && c.due <= fake.today).length)
    const learn =
      here.filter((c) => c.queue === 1 && c.due <= fake.nowSec() + 1200).length + here.filter((c) => c.queue === 3 && c.due <= fake.today).length
    const newLeft = Math.max(0, lim.new - doneToday('new'))
    const newCap = fake.newCappedByReview ? Math.min(newLeft, Math.max(0, lim.review - doneToday('review') - review)) : newLeft
    const fresh = Math.min(newCap, here.filter((c) => c.type === 0 && c.queue === 0).length)
    return { deck_id: deck.length, name: deck.split('::').pop(), new_count: fresh, learn_count: learn, review_count: review, total_in_deck: here.length }
  }

  function run(action: string, params: Record<string, unknown>): unknown {
    switch (action) {
      case 'version':
        return 6
      case 'deckNames':
        return [...fake.decks]
      case 'getDeckStats': {
        const out: Record<string, unknown> = {}
        for (const name of params.decks as string[]) {
          // Like the installed add-on: an unknown deck is CREATED.
          fake.decks.add(name)
          out[String(name.length)] = stats(name)
        }
        return out
      }
      case 'getDeckConfig':
        return { name: 'Default', newMix: fake.newMix[String(params.deck)] ?? 0, new: { perDay: limit(String(params.deck)).new }, rev: { perDay: limit(String(params.deck)).review } }
      case 'findCards':
        return search(String(params.query))
      case 'cardsInfo':
        return (params.cards as number[]).map((id) => {
          const c = fake.cards.find((x) => x.id === id)
          return c ? info(c) : {}
        })
      case 'cardsModTime':
        return (params.cards as number[]).map((id) => {
          const c = fake.cards.find((x) => x.id === id)
          return c ? { cardId: id, mod: c.mod } : {}
        })
      case 'answerCards':
        return (params.answers as { cardId: number; ease: number }[]).map((a) => {
          const c = fake.cards.find((x) => x.id === a.cardId)
          if (!c) return false
          schedule(c, a.ease)
          return true
        })
      case 'getLatestReviewID': {
        const ids = fake.revlog.filter((r) => fake.cards.find((c) => c.id === r.cid)?.deck === params.deck).map((r) => r.id)
        return ids.length === 0 ? 0 : Math.max(...ids)
      }
      case 'guiUndo': {
        const step = undo.pop()
        if (step) {
          const card = find(step.card.id)
          Object.assign(card, step.card)
          fake.revlog = fake.revlog.filter((r) => r.id !== step.revId)
        }
        return true
      }
      case 'getNumCardsReviewedToday':
        return fake.revlog.length
      case 'findNotes':
        if (params.query !== 'added:1') throw new Error(`unsupported search: ${String(params.query)}`)
        return fake.notesAddedToday
      case 'retrieveMediaFile': {
        const data = fake.media.get(String(params.filename))
        return data === undefined ? false : data
      }
      default:
        throw new Error('unsupported action')
    }
  }

  // A raw TCP server, because the real AnkiConnect hand-writes its HTTP: a bare status line, no
  // Connection header, then it closes the socket. `closeAfterMs` holds that close back, so a client that reuses the
  // socket meets the gap every time; by default the client may or may not see the close first (on Linux it does).
  function reply(text: string): string {
    const bytes = Buffer.byteLength(text)
    return `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\naccess-control-allow-origin: http://localhost\r\ncontent-length: ${bytes}\r\n\r\n${text}`
  }
  const server = createServer((socket) => {
    let raw = ''
    let answered = false
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('data', (chunk: string) => {
      if (answered) return socket.destroy()
      raw += chunk
      const split = raw.indexOf('\r\n\r\n')
      if (split < 0) return
      const length = Number(/content-length:\s*(\d+)/i.exec(raw.slice(0, split))?.[1] ?? 0)
      const body = raw.slice(split + 4)
      if (Buffer.byteLength(body) < length) return
      let answer: { result: unknown; error: string | null }
      try {
        const parsed = JSON.parse(body) as { action: string; params?: Record<string, unknown> }
        fake.calls.push({ action: parsed.action, params: parsed.params ?? {} })
        answer = { result: run(parsed.action, parsed.params ?? {}), error: null }
      } catch (error) {
        answer = { result: null, error: error instanceof Error ? error.message : String(error) }
      }
      answered = true
      if (options.closeAfterMs === undefined) return socket.end(reply(JSON.stringify(answer)))
      socket.write(reply(JSON.stringify(answer)))
      setTimeout(() => socket.end(), options.closeAfterMs)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  fake.url = `http://127.0.0.1:${server.address().port}`
  fake.close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  return fake
}
