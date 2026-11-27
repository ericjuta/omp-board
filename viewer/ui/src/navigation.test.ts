import assert from "node:assert/strict"
import { test } from "node:test"
import { baseOf, href, routeFrom, targetForRoute, targetOf } from "./navigation.ts"

const parse = (url: string) => routeFrom(new URL(url, "http://viewer.invalid"))

test("the default route omits the channel, overview, and thread", () => {
  const route = parse("/live?view=overview")
  assert.deepEqual(route, { channel: "", view: "overview", thread: "", reply: "" })
  assert.equal(href(route), "/live")
})

test("canonical reply links preserve channel and view while using the reply ID for Board lookup", () => {
  const url = "/live?channel=acme%2Fwidget&view=activity&thread=4#reply-8"
  const route = parse(url)
  assert.equal(href(route), url)
  assert.equal(href(baseOf(route)), "/live?channel=acme%2Fwidget&view=activity")
  assert.deepEqual(targetOf(route), { channel: "acme/widget", thread: "8" })
  assert.equal(targetOf(parse("/live?thread=8")).thread, "8")
  assert.equal(targetOf(parse("/live?thread=4#main")).thread, "4")
})

const message = (id: string, rootId = id) => ({ id, rootId, replyTo: rootId === id ? "" : rootId, author: "Ops", at: "2026-11-27T19:45:00Z", text: `Message ${id}`, state: "" })
const activeThread = (lookup = "35") => ({
  target: { channel: "", thread: lookup },
  snapshot: {
    channel: "acme/widget", channels: ["acme/widget"], checkedAt: "2026-11-27T19:45:00Z",
    messages: [], tasks: [], settled: [], parents: [],
    thread: { root: message("35"), replies: [message("84", "35"), message("103", "35")], goalTasks: [] }
  }
})

test("same-thread fragment navigation and Back/Forward retain the active read for a loaded reply", () => {
  const before = parse("/live?view=activity&thread=35")
  const after = parse("/live?view=activity&thread=35#reply-84")
  for (const active of [activeThread(), activeThread("103")]) {
    for (const route of [after, before, after]) assert.deepEqual(targetForRoute(route, active), active.target)
  }
  assert.notEqual(href(before), href(after), "the reply remains a separate history entry")
})

test("missing replies, fresh deep links, other channels and other roots still look up the requested ID", () => {
  const active = activeThread()
  for (const path of ["/live?thread=35#reply-104", "/live?thread=4#reply-8", "/live?channel=acme%2Fquiet&thread=35#reply-84"]) {
    const route = parse(path)
    assert.deepEqual(targetForRoute(route, active), targetOf(route))
  }
  const reload = parse("/live?thread=35#reply-84")
  assert.deepEqual(targetForRoute(reload, { target: targetOf(reload) }), { channel: "", thread: "84" })
})
