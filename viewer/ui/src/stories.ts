import type { Entry } from "./snapshot.ts"

export const seenStoriesStorageKey = "omp-board:seen-stories"
export const maxStorySlides = 20
const maxStoredChannels = 20
const maxStoredSeenIds = 200
const digits = /^\d{1,128}$/

export interface Story {
  id: string
  author: string
  at: string
  title: string
  preview: string
  slides: ReadonlyArray<string>
  entry: Entry
}

/** Regular Board messages labeled `kind=explainer` surface as read-only Stories. */
export const isStory = (entry: Entry): boolean =>
  !entry.state && Boolean(entry.labels?.includes("kind=explainer"))

const stripHeading = (line: string): string =>
  line.replace(/^#{1,6}\s+/, "").replace(/\s+#+\s*$/, "").trim()

const titleFrom = (text: string, id: string): string => {
  for (const raw of text.split(/\r?\n/)) {
    const cleaned = stripHeading(raw).replace(/\s+/g, " ").trim()
    if (!cleaned || /^[-*_]{3,}$/.test(cleaned)) continue
    return cleaned.length > 120 ? `${cleaned.slice(0, 119)}…` : cleaned
  }
  return `Explainer #${id}`
}

const previewFrom = (text: string, title: string): string => {
  const parts: string[] = []
  let skippedTitle = false
  let fence: string | undefined
  for (const raw of text.split(/\r?\n/)) {
    const marker = isFence(raw)
    if (marker) {
      fence = fence === marker ? undefined : fence ?? marker
      continue
    }
    if (fence) continue
    const cleaned = stripHeading(raw).replace(/\s+/g, " ").trim()
    if (!cleaned || /^[-*_]{3,}$/.test(cleaned)) continue
    if (!skippedTitle && cleaned === title) {
      skippedTitle = true
      continue
    }
    parts.push(cleaned)
    if (parts.join(" ").length >= 160) break
  }
  const flat = (parts.length ? parts.join(" ") : text.replace(/\s+/g, " ").trim())
  return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat
}

const isFence = (line: string): string | undefined => {
  const match = /^\s*(`{3,}|~{3,})/.exec(line)
  return match ? match[1]![0] : undefined
}

const splitByRule = (lines: ReadonlyArray<string>): string[] => {
  const parts: string[] = []
  let current: string[] = []
  let fence: string | undefined
  for (const line of lines) {
    const marker = isFence(line)
    if (marker) {
      fence = fence === marker ? undefined : fence ?? marker
      current.push(line)
      continue
    }
    if (!fence && /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      const body = current.join("\n").trim()
      if (body) parts.push(body)
      current = []
      continue
    }
    current.push(line)
  }
  const tail = current.join("\n").trim()
  if (tail) parts.push(tail)
  return parts
}

const splitBySubheading = (lines: ReadonlyArray<string>): string[] => {
  const parts: string[] = []
  let current: string[] = []
  let fence: string | undefined
  let headingCount = 0
  for (const line of lines) {
    const marker = isFence(line)
    if (marker) {
      fence = fence === marker ? undefined : fence ?? marker
      current.push(line)
      continue
    }
    if (!fence && /^##\s+/.test(line)) {
      headingCount += 1
      const body = current.join("\n").trim()
      if (body) parts.push(body)
      current = [line]
      continue
    }
    current.push(line)
  }
  const tail = current.join("\n").trim()
  if (tail) parts.push(tail)
  return headingCount >= 2 ? parts : []
}

/**
 * Parse one `kind=explainer` Board message into a bounded step-by-step Story.
 * Slides split on Markdown horizontal rules (`---`) outside fenced code blocks,
 * falling back to multiple `## ` sections when no horizontal rules appear.
 */
export function parseStory(entry: Entry): Story {
  const lines = entry.text.split(/\r?\n/)
  const byRule = splitByRule(lines)
  let slides = byRule.length > 1 ? byRule : splitBySubheading(lines)
  if (slides.length === 0) {
    const whole = entry.text.trim()
    slides = [whole || "(Empty explainer)"]
  }
  const bounded = slides.slice(0, maxStorySlides)
  const title = titleFrom(entry.text, entry.id)
  return {
    id: entry.id,
    author: entry.author || "Unknown author",
    at: entry.at,
    title,
    preview: previewFrom(bounded[0]!, title),
    slides: bounded,
    entry
  }
}

type SeenMap = Record<string, string[]>

const parseSeenMap = (raw: string | null): SeenMap => {
  const result: SeenMap = Object.create(null)
  if (!raw) return result
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result
    for (const [channel, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!channel || channel.length > 500 || !Array.isArray(value)) continue
      const ids = value
        .filter((item): item is string => typeof item === "string" && digits.test(item))
        .slice(-maxStoredSeenIds)
      if (ids.length > 0) result[channel] = [...new Set(ids)]
    }
  } catch {
    return Object.create(null)
  }
  return result
}

/** Read the set of explainer IDs already opened in this browser for one channel. */
export function seenStoriesOf(raw: string | null, channel: string): ReadonlySet<string> {
  if (!channel) return new Set()
  const map = parseSeenMap(raw)
  return new Set(map[channel] ?? [])
}

/** Record one explainer ID as seen in this browser, keeping storage bounded per channel. */
export function markStorySeen(raw: string | null, channel: string, id: string): string {
  if (!channel || !digits.test(id)) return raw ?? "{}"
  const map = parseSeenMap(raw)
  const existing = map[channel] ?? []
  const next = [...existing.filter(item => item !== id), id].slice(-maxStoredSeenIds)
  delete map[channel]
  map[channel] = next
  const keys = Object.keys(map)
  if (keys.length > maxStoredChannels) {
    for (const stale of keys.slice(0, keys.length - maxStoredChannels)) delete map[stale]
  }
  return JSON.stringify(map)
}
