import { digits } from "./navigation.ts"

/**
 * Browser-only BM25 ranking. The viewer sends no query anywhere: it fetches a
 * bounded page of the selected channel's text and ranks it here, in memory.
 */

export interface SearchDocument {
  id: string
  /** The thread root. Equal to `id` for a root message or a task. */
  thread: string
  title: string
  text: string
}

export interface Segment {
  text: string
  /** True for text that matched a query term, rendered as <mark>. */
  hit: boolean
}

export interface SearchHit {
  document: SearchDocument
  score: number
  excerpt: ReadonlyArray<Segment>
}

const split = /[^\p{L}\p{N}]+/u
/** Title terms count this many times a body term, so a title match outranks a mention. */
export const titleWeight = 3
const k1 = 1.2
const b = 0.75

export function tokenize(text: string): string[] {
  return text.toLowerCase().split(split).filter(Boolean)
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * A short window around the first matching term, with every matched term
 * marked. Whitespace is flattened so an excerpt stays one readable block.
 */
export function excerpt(text: string, terms: ReadonlyArray<string>, width = 200): Segment[] {
  const flat = text.replace(/\s+/g, " ").trim()
  if (!flat) return []
  if (!terms.length) return [{ text: flat.slice(0, width), hit: false }]
  const pattern = new RegExp(`(${terms.map(escape).join("|")})`, "giu")
  const first = pattern.exec(flat)
  const start = first ? Math.max(0, first.index - Math.floor(width / 3)) : 0
  const end = Math.min(flat.length, start + width)
  const window = flat.slice(start, end)
  const segments: Segment[] = []
  if (start > 0) segments.push({ text: "…", hit: false })
  let last = 0
  pattern.lastIndex = 0
  for (let match = pattern.exec(window); match; match = pattern.exec(window)) {
    if (match.index > last) segments.push({ text: window.slice(last, match.index), hit: false })
    segments.push({ text: match[0], hit: true })
    last = match.index + match[0].length
    if (match[0].length === 0) pattern.lastIndex++
  }
  if (last < window.length) segments.push({ text: window.slice(last), hit: false })
  if (end < flat.length) segments.push({ text: "…", hit: false })
  return segments
}

/**
 * Rank documents by BM25 with a title field boost, an exact-phrase boost, and
 * an exact ID/thread boost for numeric queries. Ties keep the server order,
 * which is newest first, so equal matches stay predictable.
 */
export function rank(documents: ReadonlyArray<SearchDocument>, query: string, limit = 50): SearchHit[] {
  const terms = [...new Set(tokenize(query))]
  if (!terms.length || !documents.length) return []
  const phrase = terms.join(" ")
  const trimmed = query.trim()
  const idQuery = digits.test(trimmed) && BigInt(trimmed) > 0n ? trimmed : undefined
  const prepared = documents.map((document, index) => {
    const titleTokens = tokenize(document.title)
    const textTokens = tokenize(document.text)
    const tf = new Map<string, number>()
    for (const token of titleTokens) tf.set(token, (tf.get(token) ?? 0) + titleWeight)
    for (const token of textTokens) tf.set(token, (tf.get(token) ?? 0) + 1)
    return {
      document,
      index,
      tf,
      length: titleTokens.length * titleWeight + textTokens.length,
      title: titleTokens.join(" "),
      text: textTokens.join(" ")
    }
  })
  const average = prepared.reduce((sum, doc) => sum + doc.length, 0) / prepared.length || 1
  const frequency = new Map<string, number>()
  for (const term of terms) frequency.set(term, prepared.filter(doc => doc.tf.has(term)).length)
  const hits: Array<SearchHit & { index: number }> = []
  for (const doc of prepared) {
    let score = 0
    for (const term of terms) {
      const tf = doc.tf.get(term)
      if (!tf) continue
      const df = frequency.get(term) ?? 0
      const idf = Math.log(1 + (prepared.length - df + 0.5) / (df + 0.5))
      score += idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * doc.length / average))
    }
    if (idQuery !== undefined) {
      if (doc.document.id === idQuery) score += 1000
      else if (doc.document.thread === idQuery) score += 100
    }
    if (score === 0) continue
    if (doc.title.includes(phrase)) score *= 2.5
    else if (doc.text.includes(phrase)) score *= 1.6
    hits.push({ document: doc.document, score, excerpt: excerpt(doc.document.text, terms), index: doc.index })
  }
  hits.sort((a, b) => b.score - a.score || a.index - b.index)
  return hits.slice(0, limit).map(({ index: _index, ...hit }) => hit)
}
