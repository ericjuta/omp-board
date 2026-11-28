import { Command } from "@effect/ui"
import { Effect, Schema } from "effect"
import { go } from "./navigation.ts"
import { recordVisit, visitStorageKey } from "./presentation.ts"

/** Open a thread from the ID field: the URL is computed by the update, the history entry here. */
export const NavigateTo = Command.make("NavigateTo", { args: { url: Schema.String } }, ({ url }) => Effect.sync(() => go(url)))

/** Move focus to a rendered control, optionally scrolling it into view first. */
export const FocusElement = Command.make("FocusElement", {
  args: { id: Schema.String, scroll: Schema.Boolean }
}, ({ id, scroll }) => Effect.sync(() => {
  const element = document.getElementById(id)
  if (!element) return
  if (scroll) element.scrollIntoView({ block: "start" })
  element.focus({ preventScroll: !scroll })
}))

/** Leave a bounded per-channel digest for the next visit's New/Changed marks. */
export const RecordVisit = Command.make("RecordVisit", {
  args: {
    channel: Schema.String,
    at: Schema.String,
    digest: Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String }))
  }
}, ({ channel, at, digest }) => Effect.sync(() => {
  try {
    localStorage.setItem(visitStorageKey, recordVisit(localStorage.getItem(visitStorageKey), channel, digest, at))
  } catch {
    // Storage can be unavailable (private mode, quota); the next visit just starts without a delta.
  }
}))

export const ReadingAnchor = Schema.Struct({
  url: Schema.String, card: Schema.String, control: Schema.String, top: Schema.optional(Schema.Number)
})

export function captureReadingAnchor(): typeof ReadingAnchor.Type | undefined {
  const control = document.activeElement
  if (!(control instanceof HTMLElement) || !control.id) return undefined
  const card = control.closest<HTMLElement>("[data-reading-card]")
  if (!card) return undefined
  const rect = control.getBoundingClientRect()
  // A user may have scrolled on while leaving focus behind. Restore that focus if
  // needed, but do not pull them back to a control they scrolled offscreen.
  const top = rect.bottom > 0 && rect.top < window.innerHeight ? rect.top : undefined
  return { url: location.href, card: card.id, control: control.id, top }
}

export const RestoreReadingAnchor = Command.make("RestoreReadingAnchor", { args: ReadingAnchor.fields }, anchor => Effect.sync(() => {
  if (location.href !== anchor.url) return
  const card = document.getElementById(anchor.card)
  if (!card) return
  const active = document.activeElement
  const control = document.getElementById(anchor.control) ?? card.querySelector<HTMLElement>(".primary")
  if (!control?.getClientRects().length || (active !== control && active !== document.body)) return
  if (active !== control) control.focus({ preventScroll: true })
  if (anchor.top !== undefined) {
    // Preserve the control's viewport offset, not scrollY: the same card now sits
    // in a different lane. Read layout first so native scroll anchoring can settle.
    const delta = control.getBoundingClientRect().top - anchor.top
    if (Math.abs(delta) >= 1) window.scrollBy({ top: delta, behavior: "instant" })
  }
}))

export const RevealDisclosure = Command.make("RevealDisclosure", { args: { button: Schema.String } }, ({ button }) => Effect.sync(() => {
  const toggle = document.getElementById(button)
  const card = toggle?.closest("[data-reading-card]")
  if (!toggle || !card) return
  toggle.focus({ preventScroll: true })
  const start = card.getBoundingClientRect().top
  const control = toggle.getBoundingClientRect()
  const margin = 8
  // Keep the card start and toggle together if they fit. Otherwise show the
  // toggle: a task's hold question can be taller than the viewport by itself.
  const bottom = window.innerHeight - margin
  const delta = control.bottom > bottom ? control.bottom - bottom
    : start < margin && control.bottom - start <= bottom - margin ? start - margin
      : control.top < margin ? control.top - margin : 0
  if (delta) window.scrollBy({ top: delta, behavior: "instant" })
}))
