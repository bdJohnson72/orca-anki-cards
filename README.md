# Anki Review

Review your Anki cards without leaving Orca. The panel sits in Orca's right sidebar: pick a deck, see what is due, think, **Show answer** (Space), then rate it **Again / Hard / Good / Easy** (keys 1 to 4). Every rating goes to Anki through AnkiConnect, so Anki's own scheduler records it, exactly as if you had pressed the button in Anki. Math, images and sounds show in the panel.

It only reviews. It does **not** add, edit, suspend or delete cards.

![Anki Review in Orca: a due card with a typeset formula, the revealed answer with Again, Hard, Good and Easy buttons, and the next card](assets/cover.png)

| Pick a deck, see what's due | Show the answer, rate it | On to the next card |
| --- | --- | --- |
| ![The panel with the deck picker on a demo deck, 6 new cards due, and a question with a typeset formula](assets/screenshot-due-card.png) | ![The answer shown under the question, with Again, Hard, Good and Easy buttons and keys 1 to 4](assets/screenshot-answer.png) | ![After two answers: 4 new and 1 learning card due, and the next question](assets/screenshot-next-card.png) |

## What you need

- **Anki desktop, running**, on the same computer as Orca.
- **The [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on** (code `2055492159`), on its default address `127.0.0.1:8765`. In Anki: Tools > Add-ons > Get Add-ons, paste the code, restart Anki.

When Anki is closed or AnkiConnect is off, the panel says so and shows a Retry button (it also retries by itself every 15 s). Nothing breaks.

## Install

```sh
orca plugin install bdJohnson72/orca-anki-cards
```

Orca lists the access below and prints the same command with `--approve <fingerprint>`; run that to install. Then click the book icon in the right sidebar (or `orca plugin open bdjohnson72.anki-cards`).

## Access it asks for, and why

| asks for | why |
|---|---|
| `trusted-worker` (runs its own Node code) | The panel has no network. A small worker talks to AnkiConnect on `127.0.0.1:8765` (and nothing else) and hands the panel each card and media file. |
| `storage:own` | Remembers the last deck you picked and today's counts per deck, in the plugin's own storage folder. |

That is the complete list: no terminal, workspace, agent or secret access. The worker sends AnkiConnect only read actions plus `answerCards` (your rating) and `guiUndo` (when you press Undo).

## Tell me what you think

**[Tell me what you think](https://github.com/bdJohnson72/orca-anki-cards/issues/new?template=feedback.yml)**: three short questions, one of them required. You need a GitHub account, and the answer is public.

## Using it

- **Deck picker**: every deck in your collection. The last one you used is remembered.
- **Count line**: "6 new / 4 learning / 34 review due", straight from Anki's `getDeckStats` (your daily limits already applied), plus "12 done, 22 left" and a bar.
- **Buttons show Anki's next interval** ("<1m", "<10m", "3d"), from `cardsInfo.nextReviews`.
- **Keys**: Space shows the answer. 1, 2, 3, 4 rate, and only after the answer is showing. Held keys and a request in flight are ignored.
- **Cards**: Basic, Cloze and HTML fields, images and sounds. Media files are read from Anki's media folder through AnkiConnect (`retrieveMediaFile`); sounds play from a "Play sound" button. The panel follows Orca's theme, not the note type's CSS.
- **Done and later**: when nothing is due, "Deck finished" with a summary (answers by rating, time). When only learning cards are waiting, "come back in about N min", rechecked by itself.
- **Undo last answer**: one step, through AnkiConnect's `guiUndo` (see the limits).

## Limits

- **Reviews only.** No adding, editing, suspending, burying or deleting.
- **Inline SVG is dropped on purpose**, and `.svg` media files are not shown: SVG can carry script, and card HTML goes through an allowlist sanitizer (no scripts, event handlers, inline styles, links, frames or remote images). **PNG, JPEG, GIF, WebP, BMP and AVIF images in Anki's media folder work.** Remote images (`http://...`) do not load.
- **The note type's own CSS and card scripts are not used.** Cards look like Orca, not like your Anki template.
- **Review time is recorded as 0 ms.** AnkiConnect's `answerCards` starts and stops Anki's timer at once and has no way to pass a time, so Anki's time statistics under-count reviews made here.
- **The order is rebuilt, not read from Anki** (AnkiConnect has no action that returns the study queue). It matches Anki in the common cases; where it can differ is listed under "How close it gets to Anki's own order".
- **Undo is guarded, not perfect**: see below. One step only, and it is off after the worker restarts.
- **Math** is KaTeX, not full LaTeX (see "Math").
- Tested on macOS with Anki 25.09.5 and AnkiConnect API version 6.

## Math

| In the field | What the panel shows |
|---|---|
| `\( ... \)` | typeset, inline |
| `\[ ... \]` | typeset, display (scrolls sideways when wider than the panel) |
| `[$] ... [/$]`, `[$$] ... [/$$]` | typeset, inline / display |
| `[latex] ... [/latex]` | the source in a monospace block labelled "LaTeX source"; Anki's own picture replaces it when that file is in the media folder |
| a formula KaTeX refuses | the original text with its delimiters (monospace, reason in the tooltip); the rest of the card is untouched |

How it works (`src/math.ts`, used by `sanitizeHtml`): Anki rewrites `[$]`, `[$$]` and `[latex]` into `<img class=latex alt="<source>" src="latex-<hash>.png">` before AnkiConnect returns a card (the picture often does not exist), so the panel reads the source back out of `alt`. `\(` and `\[` stay as text. `protectMath` lifts every formula out of the HTML before the sanitizer runs, so the sanitizer never reads its backslashes, `<`, `>` or `&` as markup, and `restoreMath` puts back an empty `span.math` that carries the source percent-encoded in `data-tex` (no delimiter is left, so the panel's second sanitizer pass leaves it alone). The panel then calls `katex.render` on each span: it builds nodes through the DOM, not markup with style attributes. Entities and tags that Anki leaves inside a formula (`&gt;`, `&nbsp;`, `<br>`) are undone first. KaTeX runs with `trust: false` (no links or files from a card).

Why KaTeX and not MathJax: it is small (about 0.9 MB with fonts, one ES module plus woff2 files), synchronous, and typesets every formula in the deck it was built against without an error. MathJax would add several MB and an async loader for features (`\require`, `\ce`) no card uses; switch if a card needs them. Shipped under `panel/vendor/katex` (KaTeX 0.19.1, MIT, licence file included; the CSS lists woff2 fonts only). To update it: copy `dist/katex.mjs` as `katex.js`, `dist/katex.min.css` (delete the `.woff` / `.ttf` fallbacks) and `dist/fonts/*.woff2` from the npm package.

Limits: KaTeX covers what MathJax cards normally use, not all of LaTeX; `[$]` and `[$$]` are real LaTeX in Anki and are read here as KaTeX math. Script-size text can fall under 13 px in nested sub- and superscripts (KaTeX scales them).

## How close it gets to Anki's own order

The AnkiConnect this was built against (the 121-action add-on, API version 6) has **no action that returns Anki's study queue**. The plugin rebuilds it (`src/due.ts`):

1. `getDeckStats` for the counts: Anki applies the daily limits there.
2. `findCards` for `is:due` (reviews, day-learning, learning inside the learn-ahead window) and `is:new` (not suspended, not buried), plus `cardsInfo` for each card's queue, due and position.
3. Order: learning cards due now first (oldest first); then reviews (most overdue first, at most the review count) with new cards (lowest position first, at most the new count) mixed in as the deck's "new/review order" says (`getDeckConfig.newMix`: 0 mixed evenly, 1 after, 2 before); learning cards in the learn-ahead window last. Every answer is followed by a fresh pick, so a card you answered Again comes back when Anki would show it; the worker remembers how far through the new/review mix the session is, so the spread holds across those fresh picks.

Checked against Anki 25.09.5's own `get_queued_cards` on a scratch collection (`tools/queue-probe.py`; it builds a temporary collection, never yours): learning-now first, new/review spacing, limits and learn-ahead last all agree. **Where it can differ from Anki**: day-learning cards are placed among the reviews by due day (Anki spreads them evenly); review order is "due date" (Anki's default; random or interval orders are not copied); with more than 400 new cards in a deck, new cards fall back to creation order; a review you answer in Anki's own window while this panel is open is noticed only at the next card.

The only exact route is AnkiConnect's GUI group (`guiDeckReview`, `guiCurrentCard`, `guiShowAnswer`, `guiAnswerCard`). It drives Anki's own review window: it switches the desktop Anki to its review screen and shows each card there. This plugin does not use it.

Limits of the answer route:
- `answerCards` records **0 ms** review time (it starts and stops the timer at once). Anki's "time" statistics will under-count reviews made here. AnkiConnect has no way to pass a time.
- AnkiConnect's `answerCards` answers any card id: suspended, buried or already answered. The worker therefore re-reads the card before each answer and refuses when its deck is not the chosen deck, it is suspended or buried, or its `reps` or `mod` changed since it was shown (answered or edited in Anki meanwhile).
- **Undo** is guarded, not proof against everything. It uses `guiUndo`, which undoes whatever Anki did last, in the desktop window (Anki may show its own undo notice there; not checked on screen). The worker only sends it when the last answer was made by this panel and, since then, that card, the deck's latest review row, Anki's "cards reviewed today" count and the number of notes added today are all unchanged; it then confirms the card went back to its earlier state. It cannot see an edit, suspend or deck move you make in Anki in between; Undo could hit that instead. One step only, and the memory is lost when the worker restarts (Undo is then off).

## How it works

`panel/` is an HTML frame (a card needs real HTML, images, audio and key handling; Orca's component panels offer none of those). It never talks to Anki; it calls `orca.plugin.request`. `src/worker.ts` makes every AnkiConnect call over `node:http` to `127.0.0.1:8765` with `agent: false`: AnkiConnect closes its socket without saying so, and Node's pooled agent reuses the dead one (ECONNRESET on every second call).

- `src/anki.ts` client, error mapping, rating to ease, payload and search builders
- `src/due.ts` queue order and limits
- `src/render.ts` sanitizer, question/answer split, sound and media binding
- `src/math.ts` math: find every style, protect it from the sanitizer, typeset a span with a readable fallback
- `panel/vendor/katex/` the KaTeX copy (JS, CSS, woff2 fonts)
- `src/session.ts` panel counts, summary, key mapping (no DOM)
- `src/protocol.ts` the panel <-> worker contract
- `tools/queue-probe.py` the scratch-collection probe of Anki's own queue
- `src/fake-anki.ts` a raw TCP fake AnkiConnect with Anki-like scheduling, daily limits and `guiUndo`, including the closed-socket quirk and the installed add-on's missing checks

Every request takes the deck explicitly; the worker has no default deck. Storage keys: `lastDeck`, `session:<deck>` (today's answer counts and active time, so a tab switch does not reset them; a new day starts fresh) and `ankiUrl` (tests point it at a fake).

## Develop

```sh
orca plugin types .                 # typings into .orca/
orca plugin validate .
orca plugin test .                  # 100 tests: order, limits, ratings, payloads, errors, sanitizer, math, keys, worker vs a fake AnkiConnect, no personal strings
ANKI_REAL=1 orca plugin test .      # also the real round trip and the real math check (below)
ANKI_SCAN=1 orca plugin test .      # also a read-only scan of every note in Anki for math (findNotes + notesInfo only; prints counts and failing note ids)
npx tsc -p .                        # type check
```

CI runs `tools/ci.sh` (validate, type check, test, check) on every push and pull request, on Linux, with Orca unpacked from its own release. A test that skips fails it. A runner has no Anki, so CI covers the worker only against the fake AnkiConnect: the `ANKI_REAL=1` and `ANKI_SCAN=1` tests, the panel on screen and macOS are checked by hand.

`.github/email-guard.py` keeps private email addresses out of commits, tags, messages and files. CI runs it on every push, pull request and tag, and it is also a pre-push hook, because CI sees a leak only once it is public. Git does not clone hooks, so in a fresh clone run this once (and again when the script changes):

```sh
python3 .github/email-guard.py --install
git config user.email '<id>+<login>@users.noreply.github.com'   # yours is at github.com/settings/emails
```

`src/no-personal-strings.test.ts` fails on a project folder, an agent title or a home path in any shipped file (add your own words to an untracked `src/personal-words.local.txt`; the plugin's own repository URL is allowed). Each test group has a "control": the same assertion run against a deliberately wrong implementation must fail (a plain `findCards` order, a script-tag-only sanitizer, a key map that ignores the phase, a pooled-socket client, no-limit counts).

The real round trip (`src/real-anki.test.ts`, opt-in) creates a throwaway deck `OrcaReviewTest` with six notes (Basic, HTML with a script tag, Cloze, an image, a sound, plain), reviews it through the worker with every rating, undoes one answer, then deletes the notes, deck and media. A guard proxy between the worker and Anki refuses any write that is not `answerCards` or `guiUndo` on a test card, and the test compares `deckNames` and `getDeckStats` of every other deck before and after. A second real test adds two notes with every math style to the same deck, reads them back through the worker (`review.next` answers nothing), then deletes the notes. It leaves the throwaway cards' review log rows behind (Anki keeps revlog rows of deleted cards), so "cards reviewed today" counts them.

With the plugin loaded from a folder, check the worker reaches Anki (read-only):

```sh
orca plugin dev request . review.decks --data '{}'
orca plugin dev request . review.next --data '{"deck":"Default"}'   # shows the next card; answers nothing
```

## License

MIT, see [LICENSE](LICENSE). KaTeX (`panel/vendor/katex`) is MIT, its licence is in that folder.
