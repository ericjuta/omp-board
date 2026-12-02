import assert from "node:assert/strict"
import { test } from "@effect/vitest"
import { excerpt, rank, tokenize } from "./search.ts"
import type { SearchDocument } from "./search.ts"

const doc = (id: string, title: string, text: string, thread = id): SearchDocument => ({ id, thread, title, text })

test("tokenize lowercases and splits on punctuation and symbols", () => {
  assert.deepEqual(tokenize("False new badges: #302!"), ["false", "new", "badges", "302"])
  assert.deepEqual(tokenize("  "), [])
})

test("a title match outranks a body mention of the same term", () => {
  const documents = [
    doc("11", "Unrelated", "the checkout migration mentions rollout once"),
    doc("12", "Rollout plan", "notes about the checkout migration")
  ]
  const hits = rank(documents, "rollout")
  assert.deepEqual(hits.map(hit => hit.document.id), ["12", "11"])
})

test("a rare term outranks a common one in the same query", () => {
  const documents = [
    doc("1", "Board", "board board board board board unrelated"),
    doc("2", "Board", "board board board board board visitrecency")
  ]
  const hits = rank(documents, "board visitrecency")
  assert.equal(hits[0]?.document.id, "2")
})

test("an exact phrase beats the same terms scattered", () => {
  const documents = [
    doc("1", "Notes", "false new badges appear when the record is stale"),
    doc("2", "Notes", "new badges are false when the record is stale")
  ]
  const hits = rank(documents, "false new badges")
  assert.equal(hits[0]?.document.id, "1")
})

test("a numeric query boosts the exact document, then its thread", () => {
  const documents = [
    doc("302", "Goal", "release v0.15.0 search", "302"),
    doc("330", "Review", "reply about #302", "302"),
    doc("400", "Other", "unrelated text mentioning 302", "400")
  ]
  const hits = rank(documents, "302")
  assert.deepEqual(hits.map(hit => hit.document.id), ["302", "330", "400"])
})

test("matches keep the newest-first server order on a tie", () => {
  const documents = [doc("9", "Same", "identical text"), doc("8", "Same", "identical text")]
  assert.deepEqual(rank(documents, "identical").map(hit => hit.document.id), ["9", "8"])
})

test("excerpt centers on the first match and marks every matched term", () => {
  const text = `${"padding ".repeat(40)}false new badges appear on reload ${"tail ".repeat(40)}`
  const segments = excerpt(text, ["false", "new", "badges"])
  const marked = segments.filter(segment => segment.hit).map(segment => segment.text)
  assert.deepEqual(marked, ["false", "new", "badges"])
  assert.ok(segments.some(segment => segment.text.includes("reload")))
  assert.ok(segments.length > 2)
  const joined = segments.map(segment => segment.text).join("")
  assert.ok(joined.startsWith("…") && joined.endsWith("…"))
})

test("excerpt treats query text literally and never throws on regex characters", () => {
  const segments = excerpt("cost is $5 (approx) a+b", ["$5", "(approx)", "a+b"])
  assert.deepEqual(segments.filter(segment => segment.hit).map(segment => segment.text), ["$5", "(approx)", "a+b"])
  assert.equal(rank([doc("1", "", "nothing here")], "(").length, 0)
})

test("empty queries and empty document sets rank nothing", () => {
  assert.deepEqual(rank([doc("1", "Title", "text")], "   "), [])
  assert.deepEqual(rank([], "text"), [])
  assert.deepEqual(excerpt("", ["text"]), [])
})
