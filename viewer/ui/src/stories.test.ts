import assert from "node:assert/strict"
import { test } from "@effect/vitest"
import { isStory, markStorySeen, maxStorySlides, parseStory, seenStoriesOf } from "./stories.ts"
import type { Entry } from "./snapshot.ts"

const entry = (overrides: Partial<Entry> = {}): Entry => ({
  id: "42",
  rootId: "42",
  replyTo: "",
  author: "codex-1",
  at: "2026-12-03T10:00:00Z",
  text: "# Checkout rollout\n\nFirst step.\n\n---\n\nSecond step.",
  state: "",
  labels: ["kind=explainer"],
  ...overrides
})

test("only non-task messages labeled kind=explainer qualify as stories", () => {
  assert.equal(isStory(entry()), true)
  assert.equal(isStory(entry({ labels: ["step=review"] })), false)
  assert.equal(isStory(entry({ labels: undefined })), false)
  assert.equal(isStory(entry({ state: "ready" })), false)
})

test("horizontal rules split slides while rules inside fenced code stay literal", () => {
  const story = parseStory(entry({
    text: [
      "# Deploy overview",
      "",
      "```yaml",
      "---",
      "replicas: 3",
      "```",
      "",
      "---",
      "",
      "## Verification",
      "",
      "All 24 checks green."
    ].join("\n")
  }))
  assert.equal(story.title, "Deploy overview")
  assert.equal(story.slides.length, 2)
  assert.ok(story.slides[0]!.includes("replicas: 3"))
  assert.ok(story.slides[1]!.includes("All 24 checks green."))
})

test("multiple level-2 headings split into slides when no horizontal rule is present", () => {
  const story = parseStory(entry({
    text: [
      "# Architecture recap",
      "",
      "## Problem",
      "Retries stalled under load.",
      "",
      "## Fix",
      "Bounded backoff with jitter."
    ].join("\n")
  }))
  assert.equal(story.title, "Architecture recap")
  assert.equal(story.slides.length, 3)
  assert.ok(story.slides[1]!.startsWith("## Problem"))
  assert.ok(story.slides[2]!.startsWith("## Fix"))
})

test("slide count is bounded even on oversized explainers", () => {
  const many = Array.from({ length: maxStorySlides + 5 }, (_, i) => `Step ${i + 1}`).join("\n\n---\n\n")
  const story = parseStory(entry({ text: many }))
  assert.equal(story.slides.length, maxStorySlides)
})

test("seen-story persistence is per-channel, bounded, and tolerates corrupt storage", () => {
  assert.deepEqual([...seenStoriesOf("not json", "omp/widget")], [])
  assert.deepEqual([...seenStoriesOf("[]", "omp/widget")], [])

  let raw = markStorySeen(null, "omp/widget", "42")
  raw = markStorySeen(raw, "omp/widget", "43")
  raw = markStorySeen(raw, "omp/other", "99")
  assert.deepEqual([...seenStoriesOf(raw, "omp/widget")], ["42", "43"])
  assert.deepEqual([...seenStoriesOf(raw, "omp/other")], ["99"])

  // Invalid IDs are ignored safely.
  const unchanged = markStorySeen(raw, "omp/widget", "not-a-number")
  assert.equal(unchanged, raw)

  // Channel count is capped at 20.
  let capped: string | null = null
  for (let i = 0; i < 25; i++) capped = markStorySeen(capped, `omp/ch-${i}`, String(i + 1))
  assert.equal(Object.keys(JSON.parse(capped!)).length, 20)
  assert.equal(seenStoriesOf(capped, "omp/ch-24").has("25"), true)
  assert.equal(seenStoriesOf(capped, "omp/ch-0").has("1"), false)
})
