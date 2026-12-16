import { assert, test } from 'orca/testing'
import { bindSounds, mediaInHtml, mediaName, mimeFor, plainText, questionSoundCount, sanitizeHtml, soundFiles, splitCard, stripStyle } from './render'

const HOSTILE = [
  '<script>window.__pwned=1</script>kept text',
  '<img src="x.png" onerror="alert(1)">',
  '<a href="javascript:alert(1)">click</a>',
  '<span style="color:#fff;background:#fff" onclick="x()">white</span>',
  '<iframe src="https://evil.example/"></iframe>after',
  '<svg onload="x()"><circle/></svg>',
  '<div onmouseover=alert(1) class="a b">hi</div>',
  '<style>body{display:none}</style>visible',
  '<!-- <script>x</script> -->hidden comment',
  '<img src="https://evil.example/t.png">',
  '<img src="../../etc/passwd">',
  '<SCRIPT >x</SCRIPT >Z',
  '<scr<script>ipt>alert(1)</scr</script>ipt>'
]
/** True when the output has no script, no handler, no style attribute, no link and no remote or relative image source. */
const unsafe = (out: string) => /<script|<iframe|<svg|<style|\son\w+\s*=|\sstyle\s*=|javascript:|<a[\s>]|\ssrc\s*=|<!--/i.test(out)

const assertSafe = (impl: (html: string) => string) => {
  for (const sample of HOSTILE) assert.ok(!unsafe(impl(sample)), `unsafe output for ${sample}: ${impl(sample)}`)
}

/** Wrong on purpose: the usual "strip <script> tags" fix. */
const naive = (html: string) => html.replace(/<script[\s\S]*?<\/script>/gi, '')

test('sanitize: scripts, handlers, styles, links, frames and remote sources never get through', () => {
  assertSafe(sanitizeHtml)
})
test('control: the same check fails on a script-tag-only strip', () => {
  assert.throws(() => assertSafe(naive))
})

test('sanitize keeps the text and the markup a card needs', () => {
  assert.equal(sanitizeHtml('<b>Bold</b> <i>it</i><br><ul><li>one</li></ul>'), '<b>Bold</b> <i>it</i><br><ul><li>one</li></ul>')
  assert.equal(sanitizeHtml('<script>x()</script>kept text'), 'kept text')
  assert.equal(sanitizeHtml('<a href="https://x.example">link text</a>'), 'link text')
  assert.equal(sanitizeHtml('<span class="cloze" data-ordinal="1">[...]</span>'), '<span class="cloze" data-ordinal="1">[...]</span>')
  assert.equal(sanitizeHtml('1 < 2 and 3 > 2'), '1 &lt; 2 and 3 &gt; 2')
  assert.equal(sanitizeHtml('a &amp; b'), 'a &amp; b')
})

test('sanitize: an image keeps only a plain media file name', () => {
  assert.equal(sanitizeHtml('<img src="my%20pic.png" width="40">'), '<img data-media="my pic.png" alt="" width="40">')
  assert.equal(sanitizeHtml('<img src="http://e.example/a.png">'), '<img alt="">')
  assert.equal(sanitizeHtml('<img src="sub/a.png">'), '<img alt="">')
  assert.equal(mediaName('..'), null)
  assert.equal(mediaName('a/b.png'), null)
  assert.equal(mediaName('c:evil'), null)
  assert.equal(mediaName('ok.png'), 'ok.png')
})

test('sanitize is idempotent', () => {
  for (const sample of HOSTILE) {
    const once = sanitizeHtml(sample)
    assert.equal(sanitizeHtml(once), once)
  }
})

test('splitCard: Basic splits at the answer rule, Cloze (no rule) replaces the question', () => {
  const style = '<style>.card{color:black}</style>'
  const basic = splitCard(`${style}Q text`, `${style}Q text\n\n<hr id=answer>\n\nThe answer`)
  assert.deepEqual(basic, { question: 'Q text', answerOnly: 'The answer', answerFull: 'Q text\n\n<hr id=answer>\n\nThe answer' })
  const cloze = splitCard(`${style}A <span class="cloze">[...]</span>`, `${style}A <span class="cloze">base</span><br>\nExtra`)
  assert.equal(cloze.answerOnly, null)
  assert.equal(cloze.answerFull, 'A <span class="cloze">base</span><br>\nExtra')
  assert.equal(stripStyle(`${style}x`), 'x')
})

test('sounds: question sounds first, then answer sounds, bound by field order', () => {
  const fields = { Front: { value: 'Listen [sound:q1.mp3] and [sound:q2.wav]', order: 0 }, Back: { value: 'Then [sound:a1.ogg]', order: 1 } }
  const files = soundFiles(fields)
  assert.deepEqual(files, ['q1.mp3', 'q2.wav', 'a1.ogg'])
  const question = 'Listen [anki:play:q:0] and [anki:play:q:1]'
  assert.equal(questionSoundCount(question), 2)
  const answer = 'Listen [anki:play:q:0] and [anki:play:q:1]<hr id=answer>Then [anki:play:a:0]'
  const boundQ = bindSounds(question, files, 2)
  const boundA = bindSounds(answer, files, 2)
  assert.equal(boundQ, 'Listen <span class="audio-slot" data-audio="q1.mp3"></span> and <span class="audio-slot" data-audio="q2.wav"></span>')
  assert.ok(boundA.endsWith('Then <span class="audio-slot" data-audio="a1.ogg"></span>'))
  // control: with the wrong question count the answer sound lands on a question file
  assert.ok(!bindSounds(answer, files, 1).endsWith('data-audio="a1.ogg"></span>'))
  // the slot span survives a second sanitize, a file name with a path does not
  assert.equal(sanitizeHtml(boundQ), boundQ)
  assert.equal(bindSounds('[sound:../x.mp3]', [], 0), '')
})

test('mediaInHtml lists each file once; mimeFor refuses svg (it can carry script) and unknown types', () => {
  assert.deepEqual(mediaInHtml('<img data-media="a.png"><img data-media="a.png"><span data-audio="s.mp3"></span>'), ['a.png', 's.mp3'])
  assert.equal(mimeFor('a.PNG'), 'image/png')
  assert.equal(mimeFor('s.mp3'), 'audio/mpeg')
  assert.equal(mimeFor('x.svg'), null)
  assert.equal(mimeFor('x.exe'), null)
})

test('plainText drops tags', () => {
  assert.equal(plainText('a<br>b &amp; <b>c</b>'), 'a\nb & c')
})

test('a file name with a percent sign survives both passes and the media list', () => {
  const once = sanitizeHtml('<img src="50%25%20off.png">')
  assert.equal(once, '<img data-media="50% off.png" alt="">')
  assert.equal(sanitizeHtml(once), once)
  assert.deepEqual(mediaInHtml(once), ['50% off.png'])
  assert.equal(bindSounds('[sound:50% off.mp3]', [], 0), '<span class="audio-slot" data-audio="50% off.mp3"></span>')
})
