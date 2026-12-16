// This plugin may be shared, so nothing it ships may name one person's setup: no project folder, no agent
// title, no home-folder path. The patterns are built from pieces so this file does not match itself. A person
// adds their own words (name, project, tools) to src/personal-words.local.txt, one per line, case-insensitive;
// that file is untracked. The copy of KaTeX under panel/vendor is third-party code and is not scanned.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

const root = fileURLToPath(new URL('..', import.meta.url))
const J = (...p: string[]): string => p.join('')

const FORBIDDEN: Array<[string, RegExp]> = [
  ["a project folder of one person's setup", new RegExp(J('tech-lead', '-core'), 'i')],
  ['the agent title "xo" (as a word, or as part of an identifier)', /(^|[^A-Za-z])[xX][oO]([^a-z]|$)/],
  ['a macOS home folder path', new RegExp(J('/Us', 'ers', '/[A-Za-z0-9._-]+/'))]
]
try {
  const extra = readFileSync(join(root, 'src', 'personal-words.local.txt'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)
  for (const w of extra) FORBIDDEN.push(['a word from src/personal-words.local.txt', new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')])
} catch {
  /* no local list on this machine */
}

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === '.orca' || name === 'vendor') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) files(p, out)
    else if (/\.(ts|js|json|html|css|md)$/.test(name)) out.push(p)
  }
  return out
}

// The plugin's own public repository (manifest `repository`, its `owner/repo` slug in install lines and the
// `owner.id` plugin key Orca derives from it) is meant to be named, so it is taken out of a line before the line is checked.
const manifest = JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8')) as { id: string; repository?: string }
const repository = manifest.repository ?? ''
const slug = repository.replace(/^https:\/\/github\.com\//, '')
const PUBLIC = [repository, slug, `${slug.split('/')[0].toLowerCase()}.${manifest.id}`].filter((s) => s.length > manifest.id.length + 1)
const withoutPublic = (line: string): string => PUBLIC.reduce((l, s) => l.split(s).join(''), line)

const scan = (paths: string[], self: string): string[] => {
  const hits: string[] = []
  for (const f of paths) {
    if (f === self) continue
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      for (const [what, re] of FORBIDDEN) if (re.test(withoutPublic(line))) hits.push(`${relative(root, f)}:${i + 1}  ${what}: ${line.trim().slice(0, 100)}`)
    })
  }
  return hits
}

test('no shipped file names the author\'s own setup', () => {
  const self = fileURLToPath(import.meta.url)
  const all = files(root)
  assert.ok(all.some((f) => f.endsWith('panel/app.ts')) && all.some((f) => f.endsWith('README.md')) && all.length > 15, `scan found only ${all.length} files`)
  assert.ok(!all.some((f) => f.includes('/vendor/')))
  const hits = scan(all, self)
  assert.deepEqual(hits, [], `\n${hits.join('\n')}`)
})

test('control: the scan does find a home path, a project folder and the agent title', () => {
  for (const bad of [J('/Us', 'ers', '/someone/notes'), J('see tech-lead', '-core'), 'ask the XO', 'XO_TITLE']) assert.ok(FORBIDDEN.some(([, re]) => re.test(bad)), bad)
})

test('control: only the repository itself is let through, not other text on the same line', () => {
  assert.ok(PUBLIC.length === 3, `manifest repository: ${repository}`)
  assert.equal(withoutPublic(`install ${PUBLIC[1]} from ${PUBLIC[0]}, open ${PUBLIC[2]}`), 'install  from , open ')
  assert.ok(FORBIDDEN.some(([, re]) => re.test(withoutPublic(`${PUBLIC[0]} ${J('/Us', 'ers', '/someone/x')}`))))
})
