import { assert, test } from 'orca/testing'
import katex from '../panel/vendor/katex/katex.js'
import { decodeTex, mathFallback, mathSettings, texFromHtml, typesetSpan, type MathHost, type MathRender } from './math'
import { mediaInHtml, sanitizeHtml, sanitizeText } from './render'

/** [name, field text, kind, tex] for every math style Anki supports. */
const STYLES: Array<[string, string, string, string]> = [
  ['\\( \\) inline', 'mean \\(\\bar{x}\\) here', 'inline', '\\bar{x}'],
  ['\\[ \\] display', 'so \\[\\frac{a}{b}\\] done', 'display', '\\frac{a}{b}'],
  ['[$] [/$] inline', 'mean [$]\\mu[/$] here', 'inline', '\\mu'],
  ['[$$] [/$$] display', 'so [$$]\\sum_{i=1}^{n} x_i[/$$] done', 'display', '\\sum_{i=1}^{n} x_i'],
  ['[latex] [/latex] source', 'see [latex]\\begin{align}a&=b\\end{align}[/latex] ok', 'latex', '\\begin{align}a&=b\\end{align}']
]

/** What a sanitized field must hold: one inert math span of that kind with that source, and none of the delimiters. */
const holdsMath = (impl: (html: string) => string, field: string, kind: string, tex: string) => {
  const out = impl(field)
  assert.ok(out.includes(`<span class="math" data-math="${kind}" data-tex="${encodeURIComponent(tex)}"></span>`), `no ${kind} math span for ${field}: ${out}`)
  assert.ok(!/\\\(|\\\[|\[\$|\[latex\]/.test(out), `a delimiter is left in ${out}`)
}

for (const [name, field, kind, tex] of STYLES) {
  test(`math: ${name} becomes a math span`, () => {
    holdsMath(sanitizeHtml, field, kind, tex)
  })
  test(`control: ${name} is not handled when the math step is removed`, () => {
    // sanitizeText is the sanitizer as it was before math support: the same check must fail on it.
    assert.throws(() => holdsMath(sanitizeText, field, kind, tex))
  })
}

/**
 * What AnkiConnect really returns for [$], [$$] and [latex] (captured from Anki 25.09 on a scratch note): the
 * delimiters are gone and an image tag carries the source, escaped, in its alt text. The image file may not exist.
 */
const ANKI_IMAGES: Array<[string, string, string, string]> = [
  ['[$] as Anki renders it', 'Front <img class=latex alt="&#x24;a&#x5F;1&#x24;" src="latex-1ab39d761413804680d26d972381f028001562f5.png">', 'inline', 'a_1'],
  ['[$$] as Anki renders it', 'Back <img class=latex alt="&#x5C;begin&#x7B;displaymath&#x7D;&#x5C;frac&#x7B;a&#x7D;&#x7B;b&#x7D;&#x5C;end&#x7B;displaymath&#x7D;" src="latex-ea59f2a5686b09680cb8e92c082cd04154a07c88.png">', 'display', '\\frac{a}{b}'],
  ['[latex] as Anki renders it', 'see <img class=latex alt="x&#x5E;2" src="latex-7046d961a8144b7b2c2da6066849a9f889ff2ac9.png"> ok', 'latex', 'x^2']
]
for (const [name, field, kind, tex] of ANKI_IMAGES) {
  test(`math: ${name} (an image tag with the source in alt) becomes a math span`, () => {
    const check = (impl: (html: string) => string) => {
      const out = impl(field)
      assert.ok(out.includes(`<span class="math" data-math="${kind}" data-tex="${encodeURIComponent(tex)}"`), `no ${kind} span in ${out}`)
    }
    check(sanitizeHtml)
    assert.throws(() => check(sanitizeText)) // control: the sanitizer without the math step must fail this
  })
}

test('math: a [latex] image keeps its file name so the panel can show the image when it exists; the error sentence is dropped', () => {
  const out = sanitizeHtml('<img class=latex alt="x&#x5E;2" src="latex-7046d961a8144b7b2c2da6066849a9f889ff2ac9.png">LaTeX image generation is disabled in the preferences.')
  assert.equal(out, '<span class="math" data-math="latex" data-tex="x%5E2" data-media="latex-7046d961a8144b7b2c2da6066849a9f889ff2ac9.png"></span>')
  assert.equal(sanitizeHtml(out), out)
  assert.deepEqual(mediaInHtml(out), ['latex-7046d961a8144b7b2c2da6066849a9f889ff2ac9.png'])
  // an inline [$] image needs no file: it is typeset
  assert.ok(!sanitizeHtml('<img class=latex alt="&#x24;y&#x24;" src="latex-1ab39d761413804680d26d972381f028001562f5.png">').includes('data-media'))
  // the sentence stays on a card that has no latex image (it is then the card's own text)
  assert.equal(sanitizeHtml('LaTeX image generation is disabled in the preferences.'), 'LaTeX image generation is disabled in the preferences.')
})

test('math: an ordinary image, or one only called latex, is left alone', () => {
  assert.equal(sanitizeHtml('<img src="cat.png" alt="x">'), '<img data-media="cat.png" alt="x">')
  assert.equal(sanitizeHtml('<img class=latex alt="x" src="cat.png">'), '<img class="latex" data-media="cat.png" alt="x">')
})

test('math: a real Cloze card — math inside the active cloze, math around a cloze, [...] left in the formula', () => {
  const answer = 'Mean <span class="cloze" data-ordinal="1">\\(\\bar{x}\\)</span> and \\(a + b\\)<br>\nextra \\(z\\)'
  const out = sanitizeHtml(answer)
  assert.equal((out.match(/class="math"/g) ?? []).length, 3)
  assert.ok(out.includes('<span class="cloze" data-ordinal="1"><span class="math" data-math="inline" data-tex="%5Cbar%7Bx%7D"></span></span>'))
  const question = 'Mean <span class="cloze-inactive" data-ordinal="1">\\(\\bar{x}\\)</span> and \\(a + [...]\\)'
  holdsMath(sanitizeHtml, question, 'inline', 'a + [...]')
  katex.renderToString('a + [...]', mathSettings('inline') as never)
})

test('math: the sample card (inline math in the back field) keeps its words and both formulas', () => {
  const back = "A sample mean \\(\\bar{x}\\) of the model's score over all possible runs (\\(\\mu\\)).<br><br>It's an <b>unbiased estimator</b>."
  const out = sanitizeHtml(back)
  assert.ok(out.startsWith("A sample mean <span class=\"math\" data-math=\"inline\" data-tex=\"%5Cbar%7Bx%7D\"></span> of the model's score over all possible runs (<span class=\"math\" data-math=\"inline\" data-tex=\"%5Cmu\"></span>).<br><br>It's an <b>unbiased estimator</b>."), out)
})

test('math: entities, tags and non-breaking spaces Anki leaves in a field are undone', () => {
  assert.equal(texFromHtml('c &gt; 1 &amp;&nbsp;d &lt; 2'), 'c > 1 & d < 2')
  assert.equal(texFromHtml('a<br>b'), 'a\nb')
  assert.equal(texFromHtml('<b>x</b>+<span style="color:red">y</span>'), 'x+y')
  assert.equal(texFromHtml('a<b and c>d'), 'a<b and c>d', 'a bare "<" in a formula is not a tag')
  assert.equal(texFromHtml('&#8804; &#x2264; &unknown;'), '≤ ≤ &unknown;')
  // the same through the sanitizer, as the stored field text has it
  holdsMath(sanitizeHtml, '\\(c &gt; 1\\)', 'inline', 'c > 1')
  holdsMath(sanitizeHtml, '\\(0 &lt; c &lt; 1\\)', 'inline', '0 < c < 1')
  holdsMath(sanitizeHtml, '\\(a_1&nbsp;+ a_2\\)', 'inline', 'a_1 + a_2')
})

test('math: a formula spans lines and tags; the text around it keeps its markup', () => {
  const out = sanitizeHtml('<div>Intro</div><div>\\(a +<br>b\\)</div><div><b>bold</b></div>')
  assert.equal(out, `<div>Intro</div><div><span class="math" data-math="inline" data-tex="${encodeURIComponent('a +\nb')}"></span></div><div><b>bold</b></div>`)
})

test('math: a cloze keeps math inside its span', () => {
  const out = sanitizeHtml('<span class="cloze" data-ordinal="1">\\(x^2\\)</span> and <span class="cloze" data-ordinal="1">[...]</span>')
  assert.ok(out.startsWith('<span class="cloze" data-ordinal="1"><span class="math" data-math="inline" data-tex="x%5E2"></span></span> and <span class="cloze" data-ordinal="1">[...]</span>'), out)
})

test('math: text that only looks like math stays text', () => {
  for (const same of ['costs $30 and $40', 'an open \\( with no end', 'empty \\(\\) pair', 'an open [$] tag', 'a [latex] with no end']) assert.equal(sanitizeHtml(same), same)
  assert.equal(sanitizeHtml('<b>x</b> \\(  \\) y'), '<b>x</b> \\(  \\) y')
})

test('math: the sanitizer is still idempotent with math in the field', () => {
  const samples = [...STYLES.map((s) => s[1]), '\\(\\text{a \\(b\\)}\\)', '\\(x\\) <b>1 &lt; 2</b> [$]y[/$]', '<img src="a.png" alt="\\(x\\)">', '\\(a%5Cb\\) [$$]%5B[/$$]']
  for (const sample of samples) {
    const once = sanitizeHtml(sample)
    assert.equal(sanitizeHtml(once), once, `second pass changed ${sample}`)
  }
})

test('math: markup inside a formula never reaches the page; an attribute holding a formula stays one attribute', () => {
  for (const hostile of ['\\(<script>window.__x=1</script>\\)', '\\(<img src=x onerror=alert(1)>\\)', '[$]"><script>x()</script>[/$]', '\\("onmouseover="x()\\)']) {
    const out = sanitizeHtml(hostile)
    assert.ok(!/<script|<img|\sonerror|\sonmouseover|"\s*on\w+=/i.test(out), `unsafe: ${out}`)
  }
  const img = sanitizeHtml('<img src="a.png" alt="\\(x\\) and \\(y&quot;z\\)">')
  assert.ok(!img.includes('<span'), img)
  assert.ok(img.startsWith('<img data-media="a.png" alt="\\(x\\) and \\(y'), img)
  assert.equal((img.match(/"/g) ?? []).length % 2, 0, `quotes unbalanced in ${img}`)
})

test('math: only a span the sanitizer wrote survives a sanitizer pass', () => {
  assert.ok(sanitizeHtml('<span class="math" data-math="inline" data-tex="x%5E2"></span>').includes('data-tex="x%5E2"'))
  for (const forged of ['<span class="math" data-math="inline" data-tex="<script>">', '<span class="math" data-math="evil" data-tex="x">', '<span class="math" data-math="inline" data-tex="\\(x\\)">', '<span class="math" data-math="inline">']) {
    assert.ok(!/data-tex/.test(sanitizeHtml(forged)), `kept ${forged}`)
  }
})

test('math: a source too long for the typesetter stays readable text', () => {
  const long = 'x'.repeat(21000)
  const out = sanitizeHtml(`\\(${long}\\)`)
  assert.ok(!out.includes('<span'))
  assert.ok(out.includes(long))
})

test('katex: every formula the styles and a real deck use typesets without an error; a broken one throws', () => {
  const formulas = [
    '\\bar{x}', '\\mu', '\\frac{a}{b}', '\\sum_{i=1}^{n} x_i', 'TP \\over TP + FP', 'F_1 ', '\\dfrac{1}{n}\\sum\\limits_{i=1}^{n}\\left(y_i - \\hat{y}_i\\right)^2',
    '\\mathbf{v} = \\begin{bmatrix} v_1 \\\\ v_2 \\\\ \\vdots \\\\ v_n \\end{bmatrix}', '\\|\\mathbf{v}\\| = \\sqrt{v_1^2 + \\dots + v_n^2}',
    '\\text{Attention}(Q, K, V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V', 'c > 1', '0 < c < 1', '\\theta = 90°', 'w\\,x + b', '\\alpha = 0.05'
  ]
  for (const tex of formulas) katex.renderToString(tex, mathSettings('inline') as never)
  assert.throws(() => katex.renderToString('\\frac{a', mathSettings('inline') as never))
  assert.throws(() => katex.renderToString('\\notacommand{x}', mathSettings('inline') as never))
  // trust is off: a card cannot make a link or load a file (KaTeX draws the command in its error colour, with no <a> or <img>)
  for (const risky of ['\\href{https://example.invalid}{x}', '\\url{https://example.invalid}', '\\includegraphics{x.png}']) {
    assert.ok(!/<a[\s>]|<img/.test(katex.renderToString(risky, mathSettings('inline') as never)), risky)
    // control: with trust on, KaTeX would draw the link (href and url; includegraphics needs a real image path)
    if (!risky.includes('includegraphics')) assert.ok(/<a[\s>]/.test(katex.renderToString(risky, { ...mathSettings('inline'), trust: true } as never)), `control: trust should make a link for ${risky}`)
  }
})

// ---- typesetSpan: what the panel does with each span ----
function host(kind: string, tex: string): MathHost & { attrs: Record<string, string>; classes: string[] } {
  const h = {
    attrs: { 'data-math': kind, 'data-tex': encodeURIComponent(tex) } as Record<string, string>,
    classes: [] as string[],
    textContent: '' as string | null,
    getAttribute(n: string) {
      return this.attrs[n] ?? null
    },
    setAttribute(n: string, v: string) {
      this.attrs[n] = v
    },
    classList: {
      add: (...n: string[]) => {
        h.classes.push(...n)
      }
    }
  }
  return h
}
/** A renderer that is the real KaTeX parser, writing the markup into textContent (the panel's real one writes DOM nodes). */
const realParser: MathRender = (tex, h, settings) => {
  h.textContent = katex.renderToString(tex, settings as never)
}
/** Wrong on purpose: no error handling, the first KaTeX error empties the card. */
const naiveTypeset = (h: MathHost, render: MathRender) => {
  h.textContent = ''
  render(decodeTex(h.getAttribute('data-tex') ?? '') ?? '', h, mathSettings('inline'))
}

test('typeset: a good formula is rendered and the span is not marked as an error', () => {
  const h = host('inline', '\\bar{x}')
  assert.equal(typesetSpan(h, realParser), 'ok')
  assert.ok(String(h.textContent).includes('katex'))
  assert.deepEqual(h.classes, [])
})

test('typeset: a broken formula leaves its source readable, never an empty span', () => {
  for (const [kind, shown] of [['inline', '\\(\\frac{a\\)'], ['display', '\\[\\frac{a\\]']] as const) {
    const h = host(kind, '\\frac{a')
    assert.equal(typesetSpan(h, realParser), 'error')
    assert.equal(h.textContent, shown)
    assert.ok(h.classes.includes('math-error'))
    assert.ok(/could not be typeset/.test(h.attrs['title']))
  }
})
test('control: the same check fails on a typesetter with no error handling', () => {
  assert.throws(() => naiveTypeset(host('inline', '\\frac{a'), realParser))
})

test('typeset: a renderer that crashes with something odd still leaves text', () => {
  const h = host('inline', 'x')
  assert.equal(typesetSpan(h, () => { throw 'boom' }), 'error')
  assert.equal(h.textContent, '\\(x\\)')
})

test('typeset: [latex] shows the source in a monospace block and says it is LaTeX source', () => {
  const h = host('latex', '\\int_0^1 x\\,dx')
  assert.equal(typesetSpan(h, () => { throw new Error('KaTeX must not be called for [latex]') }), 'source')
  assert.ok(h.classes.includes('latex-source'))
  assert.ok(/^LaTeX source/.test(String(h.textContent)))
  assert.ok(String(h.textContent).endsWith('\\int_0^1 x\\,dx'))
})

test('typeset: an environment KaTeX allows only in display mode is retried as display', () => {
  const h = host('inline', '\\begin{align} a &= b \\end{align}')
  const modes: boolean[] = []
  const r: MathRender = (tex, hh, settings) => {
    modes.push(settings['displayMode'] as boolean)
    hh.textContent = katex.renderToString(tex, settings as never)
  }
  assert.equal(typesetSpan(h, r), 'ok')
  assert.deepEqual(modes, [false, true])
})

test('typeset: a span with a bad kind or a bad encoding is emptied, not shown as junk', () => {
  const a = host('weird', 'x')
  assert.equal(typesetSpan(a, realParser), 'error')
  const b = host('inline', 'x')
  b.attrs['data-tex'] = '%E0%A4%A'
  assert.equal(typesetSpan(b, realParser), 'error')
  assert.equal(b.textContent, '')
})

test('fallback text names the delimiters it came from', () => {
  assert.equal(mathFallback('inline', 'x'), '\\(x\\)')
  assert.equal(mathFallback('display', 'x'), '\\[x\\]')
})
