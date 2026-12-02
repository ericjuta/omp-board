import assert from "node:assert/strict"
import { test } from "@effect/vitest"
import { historyUrl } from "./history.ts"

test("the history request carries only the channel and cursor, never a query", () => {
  assert.equal(historyUrl("acme/widget", null), "/api/history?channel=acme%2Fwidget")
  assert.equal(historyUrl("acme/widget", "190"), "/api/history?channel=acme%2Fwidget&before=190")
  assert.equal(historyUrl("", null), "/api/history")
  assert.ok(!historyUrl("acme/widget", "190").includes("q="))
})
