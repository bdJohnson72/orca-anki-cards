// OPT-IN, READ ONLY: scans every note in the real Anki and reports how many hold math and how many typeset
// without a KaTeX error. Run with ANKI_SCAN=1 orca plugin test .
// Only findNotes and notesInfo go out (a guard refuses any other action before it is sent). Failing note ids
// are printed with the reason; field text is not printed.
import { assert, test } from 'orca/testing'
import katex from '../panel/vendor/katex/katex.js'
import { createClient, DEFAULT_URL, httpPost, type Post } from './anki'
import { typesetSpan, type MathHost, type MathRender } from './math'
import { sanitizeHtml } from './render'

const SCAN = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.ANKI_SCAN === '1'
const ALLOWED = new Set(['findNotes', 'notesInfo'])

const guarded: Post = (url, body, timeout) => {
  const action = (JSON.parse(body) as { action: string }).action
  if (!ALLOWED.has(action)) throw new Error(`math scan is read-only: refused ${action}`)
  return httpPost(url, body, timeout)
}

const parser: MathRender = (tex, h, settings) => {
  h.textContent = katex.renderToString(tex, settings as never)
}

function host(kind: string, encoded: string): MathHost & { attrs: Record<string, string> } {
  const attrs: Record<string, string> = { 'data-math': kind, 'data-tex': encoded }
  return { attrs, textContent: '', getAttribute: (n) => attrs[n] ?? null, setAttribute: (n, v) => void (attrs[n] = v), classList: { add: () => {} } }
}

test('scan: the guard refuses a write action (control)', async () => {
  let refused = false
  try {
    await guarded(DEFAULT_URL, JSON.stringify({ action: 'answerCards', version: 6 }), 1000)
  } catch {
    refused = true
  }
  assert.ok(refused)
})

test('scan: real notes', async () => {
  if (!SCAN) return
  const c = createClient(DEFAULT_URL, guarded)
  const ids = (await c.call('findNotes', { query: 'deck:*' })) as number[]
  const notes: { noteId: number; modelName: string; fields: Record<string, { value: string }> }[] = []
  for (let i = 0; i < ids.length; i += 100) notes.push(...((await c.call('notesInfo', { notes: ids.slice(i, i + 100) })) as typeof notes))
  const styles = { '\\( \\)': /\\\([\s\S]*?\\\)/, '\\[ \\]': /\\\[[\s\S]*?\\\]/, '[$] [/$]': /\[\$\][\s\S]*?\[\/\$\]/, '[$$] [/$$]': /\[\$\$\][\s\S]*?\[\/\$\$\]/, '[latex]': /\[latex\][\s\S]*?\[\/latex\]/ }
  const perStyle: Record<string, number> = Object.fromEntries(Object.keys(styles).map((k) => [k, 0]))
  let withMath = 0
  let spans = 0
  let ok = 0
  const failures: { note: number; kind: string; reason: string }[] = []
  const kinds: Record<string, number> = {}
  const noteFailed = new Set<number>()
  for (const n of notes) {
    let has = false
    const all = Object.values(n.fields).map((f) => f.value)
    for (const [name, re] of Object.entries(styles)) if (all.some((v) => re.test(v))) perStyle[name]++
    for (const value of all) {
      for (const m of sanitizeHtml(value).matchAll(/<span class="math" data-math="(\w+)" data-tex="([^"]*)"><\/span>/g)) {
        has = true
        spans++
        kinds[m[1]] = (kinds[m[1]] ?? 0) + 1
        const h = host(m[1], m[2])
        const r = typesetSpan(h, parser)
        if (r === 'error') {
          failures.push({ note: n.noteId, kind: m[1], reason: h.attrs['title'] ?? 'bad span' })
          noteFailed.add(n.noteId)
        } else ok++
      }
    }
    if (has) withMath++
  }
  console.log(JSON.stringify({ notes: notes.length, notesWithMath: withMath, notesWithMathFailing: noteFailed.size, notesWithMathClean: withMath - noteFailed.size, spans, spansOk: ok, spansByKind: kinds, notesPerDelimiterStyle: perStyle, failures }, null, 1))
  assert.ok(notes.length > 0)
})
