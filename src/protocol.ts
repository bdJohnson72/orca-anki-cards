// The panel <-> worker contract, declared once: panel/app.ts and src/worker.ts both read it.
import type { DeckCounts } from './anki'

export type ButtonView = { ease: 1 | 2 | 3 | 4; label: string; /** Next interval Anki would give, e.g. "10m"; null when AnkiConnect sent none. */ interval: string | null }

export type CardView = {
  cardId: number
  deckName: string
  modelName: string
  state: 'new' | 'learning' | 'review'
  /** Sanitized HTML. Images carry data-media and sounds an audio-slot span; the panel asks `review.media` for the bytes. */
  questionHtml: string
  /** Shown under the question after "Show answer"; null for Cloze, which replaces the question with `answerFullHtml`. */
  answerOnlyHtml: string | null
  answerFullHtml: string
  buttons: ButtonView[]
  /** Proof of what was shown. `review.answer` refuses when the card has changed since. */
  token: { reps: number; mod: number }
  /** Every media file the two sides need. */
  media: string[]
}

export type NextResult =
  | { status: 'card'; counts: DeckCounts; card: CardView; undoable: boolean }
  | { status: 'later'; counts: DeckCounts; minutes: number | null; learning: number; undoable: boolean }
  | { status: 'done'; counts: DeckCounts; undoable: boolean }
  | { status: 'offline'; message: string }
  | { status: 'error'; message: string }

export type AnswerResult =
  | { status: 'ok'; undoable: boolean }
  /** Nothing was answered: the card changed in Anki, or is not in this deck, or cannot be answered. */
  | { status: 'refused'; message: string }
  | { status: 'offline'; message: string }
  | { status: 'error'; message: string }

export type UndoResult =
  | { status: 'ok'; ease: 1 | 2 | 3 | 4 }
  | { status: 'refused'; message: string }
  | { status: 'offline'; message: string }
  | { status: 'error'; message: string }

export type MediaResult =
  | { status: 'ok'; mime: string; base64: string }
  | { status: 'missing' }
  | { status: 'too-large'; bytes: number }
  | { status: 'unsupported' }
  | { status: 'offline'; message: string }

export type DecksResult = { online: boolean; error: string | null; decks: string[] }

declare module 'orca' {
  interface PluginRequests {
    /** Deck names from Anki; nothing else. */
    'review.decks': { input: Record<string, never>; output: DecksResult }
    /** The next card Anki would show in `deck`, with the deck's counts. `deck` is required: the worker has no default. */
    'review.next': { input: { deck: string }; output: NextResult }
    /** Answers one card through AnkiConnect's answerCards, after re-checking the card. */
    'review.answer': { input: { deck: string; cardId: number; ease: number; token: { reps: number; mod: number } }; output: AnswerResult }
    /** Undoes the answer this worker made last, if nothing else has happened to the card since. */
    'review.undo': { input: { deck: string }; output: UndoResult }
    /** One media file of the collection, as base64. */
    'review.media': { input: { filename: string }; output: MediaResult }
  }
}
