import { request, Agent } from 'node:http'
import { assert, test } from 'orca/testing'
import {
  AnkiError, buildAnswer, cleanInterval, createClient, deckSearch, describeError, easeFor, intervalLabels, mapAnkiError, parseDeckStats, queryDue, queryLearningLater, queryNew,
  RATINGS, type Post
} from './anki'
import { startFakeAnki } from './fake-anki'

test('rating -> ease: Again 1, Hard 2, Good 3, Easy 4, in Anki button order', () => {
  assert.deepEqual(RATINGS.map((r) => [r.label, r.ease]), [['Again', 1], ['Hard', 2], ['Good', 3], ['Easy', 4]])
  assert.equal(easeFor('again'), 1)
  assert.equal(easeFor('easy'), 4)
  // control: a swapped table would fail the pairs above
  assert.notDeepEqual(RATINGS.map((r) => r.ease), [4, 3, 2, 1])
})

test('answerCards payload: one answer with the card id and an ease of 1 to 4, nothing else passes', () => {
  assert.deepEqual(buildAnswer(1797101746423, 3), { answers: [{ cardId: 1797101746423, ease: 3 }] })
  for (const bad of [0, 5, -1, 2.5, '3', null, undefined]) assert.throws(() => buildAnswer(1, bad), (e: unknown) => e instanceof AnkiError)
  assert.throws(() => buildAnswer(0, 3), (e: unknown) => e instanceof AnkiError)
  assert.throws(() => buildAnswer(1.5, 3), (e: unknown) => e instanceof AnkiError)
})

test('search text: the deck name is quoted and escaped, subdecks come with it', () => {
  assert.equal(queryDue('Physics'), 'deck:"Physics" is:due -is:suspended -is:buried')
  assert.equal(queryNew('Physics'), 'deck:"Physics" is:new -is:suspended -is:buried')
  assert.equal(queryLearningLater('A'), 'deck:"A" is:learn -is:due -is:suspended -is:buried')
  assert.equal(deckSearch('Say "hi" *_\\'), 'deck:"Say \\"hi\\" \\*\\_\\\\"')
  // control: an unescaped quote would end the quoted name early
  assert.notEqual(deckSearch('a"b'), 'deck:"a"b"')
})

test('interval labels: direction marks removed, four labels or none', () => {
  assert.equal(cleanInterval('<⁨1⁩m'), '<1m')
  assert.deepEqual(intervalLabels(['<⁨1⁩m', '<⁨6⁩m', '<⁨10⁩m', '⁨3⁩d']), ['<1m', '<6m', '<10m', '3d'])
  assert.deepEqual(intervalLabels(['<1m', '<6m']), [null, null, null, null])
  assert.deepEqual(intervalLabels(undefined), [null, null, null, null])
  assert.deepEqual(intervalLabels([1, 2, 3, 4]), [null, null, null, null])
})

test('deck stats: the counts of the one deck asked for; bad numbers become 0', () => {
  assert.deepEqual(parseDeckStats({ '1700000000000': { name: 'Physics', new_count: 6, learn_count: 4, review_count: 34 } }), { new: 6, learning: 4, review: 34 })
  assert.deepEqual(parseDeckStats({}), { new: 0, learning: 0, review: 0 })
  assert.deepEqual(parseDeckStats({ x: { new_count: -3, learn_count: 'a', review_count: null } }), { new: 0, learning: 0, review: 0 })
  assert.deepEqual(parseDeckStats(null), { new: 0, learning: 0, review: 0 })
})

test('error mapping: socket codes mean offline, AnkiConnect texts keep their kind, the rest passes through', () => {
  assert.equal(mapAnkiError('connect ECONNREFUSED 127.0.0.1:8765'), 'offline')
  assert.equal(mapAnkiError('read ECONNRESET'), 'offline')
  assert.equal(mapAnkiError('timed out'), 'offline')
  assert.equal(mapAnkiError('deck was not found: X'), 'deck-missing')
  assert.equal(mapAnkiError('Card was not found: 5'), 'card-missing')
  assert.equal(mapAnkiError('valid api key must be provided'), 'other')
  assert.match(describeError('offline', ''), /Anki is not running/)
  assert.equal(describeError('other', 'raw text'), 'raw text')
})

test('client against the quirky fake: ten calls in a row work (no socket reuse)', async () => {
  const fake = await startFakeAnki()
  try {
    const client = createClient(fake.url)
    for (let i = 0; i < 10; i++) assert.equal(await client.call('version'), 6)
    await assert.rejects(client.call('nope'), (e: unknown) => e instanceof AnkiError && e.kind === 'other' && /unsupported action/.test(e.message))
  } finally {
    await fake.close()
  }
})

test('control: a client that pools sockets fails against the same fake', async () => {
  const fake = await startFakeAnki({ closeAfterMs: 50 })
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  const pooled: Post = (url, body) =>
    new Promise((resolve, reject) => {
      const req = request(url, { method: 'POST', agent, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } }, (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => (data += c))
        res.on('end', () => resolve(data))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end(body)
    })
  try {
    const client = createClient(fake.url, pooled)
    let failures = 0
    for (let i = 0; i < 10; i++) {
      try {
        await client.call('version')
      } catch {
        failures++
      }
    }
    assert.ok(failures > 0, 'expected the pooled client to hit a dead socket at least once')
    assert.equal(await createClient(fake.url).call('version'), 6)   // the plugin's own client is fine against it
  } finally {
    agent.destroy()
    await fake.close()
  }
})

test('client: a closed port is "offline" with a message a person can act on, not a crash', async () => {
  const gone = await startFakeAnki()
  const url = gone.url
  await gone.close()
  await assert.rejects(createClient(url).call('version'), (e: unknown) => e instanceof AnkiError && e.kind === 'offline' && /Anki is not running/.test(e.message) && /ECONNREFUSED/.test(e.detail))
})
