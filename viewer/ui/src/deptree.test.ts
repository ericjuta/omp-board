import assert from "node:assert/strict"
import { test } from "@effect/vitest"
import { dependencyTree, maxTreeBreadth, maxTreeDepth } from "./deptree.ts"
import type { Entry } from "./snapshot.ts"

const now = Date.parse("2026-12-02T12:00:00Z")
const at = (ms: number) => new Date(now + ms).toISOString()
const entry = (id: string, rest: Partial<Entry> = {}): Entry => ({
  id, rootId: id, replyTo: "", author: "ops", at: at(0), text: `Task ${id}`, state: "waiting", ...rest
})
const need = (id: string, state = "") => ({ id, state })
const snapshot = (...entries: Entry[]) => new Map(entries.map(item => [item.id, item]))

test("a chain follows known dependencies one level at a time, using the live state", () => {
  const entries = snapshot(
    entry("1", { needs: [need("2", "claimed")] }),
    entry("2", { state: "ready", needs: [need("3")] }),
    entry("3", { state: "completed" })
  )
  const tree = dependencyTree(entries.get("1")!, entries)
  assert.equal(tree.hidden, 0)
  assert.deepEqual(tree.nodes.map(node => [node.id, node.state, node.cycle, node.deeper]), [["2", "ready", false, false]])
  assert.deepEqual(tree.nodes[0]!.children.map(node => [node.id, node.state]), [["3", "completed"]])
  assert.deepEqual(tree.nodes[0]!.children[0]!.children, [])
})

test("an id the snapshot does not carry keeps the state the parent reported", () => {
  const entries = snapshot(entry("1", { needs: [need("99", "claimed")] }))
  const tree = dependencyTree(entries.get("1")!, entries)
  assert.deepEqual(tree.nodes.map(node => [node.id, node.state]), [["99", "claimed"]])
  assert.equal(tree.nodes[0]!.deeper, false)
})

test("a repeated id on the same path is marked instead of followed", () => {
  const entries = snapshot(
    entry("1", { needs: [need("2")] }),
    entry("2", { needs: [need("1")] })
  )
  const tree = dependencyTree(entries.get("1")!, entries)
  const two = tree.nodes[0]!
  assert.equal(two.id, "2")
  assert.deepEqual(two.children.map(node => [node.id, node.cycle]), [["1", true]])
  assert.deepEqual(two.children[0]!.children, [])
})

test("a self-referencing task stops at itself", () => {
  const entries = snapshot(entry("1", { needs: [need("1")] }))
  const tree = dependencyTree(entries.get("1")!, entries)
  assert.deepEqual(tree.nodes.map(node => [node.id, node.cycle]), [["1", true]])
})

test("a shared (diamond) dependency is only a cycle along one path, not across siblings", () => {
  const entries = snapshot(
    entry("1", { needs: [need("2"), need("3")] }),
    entry("2", { needs: [need("4")] }),
    entry("3", { needs: [need("4")] }),
    entry("4", {})
  )
  const tree = dependencyTree(entries.get("1")!, entries)
  assert.deepEqual(tree.nodes.map(node => node.id), ["2", "3"])
  assert.deepEqual(tree.nodes.map(node => node.children[0]?.id), ["4", "4"])
  assert.equal(tree.nodes.every(node => node.children[0]!.cycle === false), true)
})

test("breadth is capped at one level, with the remainder disclosed", () => {
  const entries = snapshot(entry("1", { needs: ["2", "3", "4", "5", "6", "7"].map(id => need(id)) }))
  const tree = dependencyTree(entries.get("1")!, entries)
  assert.equal(tree.nodes.length, maxTreeBreadth)
  assert.equal(tree.hidden, 6 - maxTreeBreadth)
  assert.deepEqual(tree.nodes.map(node => node.id), ["2", "3", "4", "5"])
})

test("depth stops three levels below the task and marks dependencies it did not open", () => {
  const entries = snapshot(
    entry("1", { needs: [need("2")] }), entry("2", { needs: [need("3")] }),
    entry("3", { needs: [need("4")] }), entry("4", { needs: [need("5")] }),
    entry("5", {})
  )
  const tree = dependencyTree(entries.get("1")!, entries)
  // maxTreeDepth levels of dependencies opened: #2, #3, #4, then #5 (a leaf).
  const chain: string[] = []
  for (let node = tree.nodes[0]; node; node = node.children[0]) chain.push(node.id)
  assert.deepEqual(chain, ["2", "3", "4", "5"])
  assert.equal(chain.length, maxTreeDepth + 1)
  const fourth = tree.nodes[0]!.children[0]!.children[0]!
  assert.equal(fourth.id, "4")
  assert.equal(fourth.deeper, false)
})

test("a task without dependencies has an empty tree", () => {
  const entries = snapshot(entry("1", { state: "ready" }))
  assert.deepEqual(dependencyTree(entries.get("1")!, entries), { nodes: [], hidden: 0 })
})

test("custom bounds are honoured, including a wider task level", () => {
  const entries = snapshot(entry("1", { needs: [need("2"), need("3"), need("4")] }), entry("2", {}))
  const narrow = dependencyTree(entries.get("1")!, entries, { depth: 0, breadth: 2 })
  assert.deepEqual(narrow.nodes.map(node => node.id), ["2", "3"])
  assert.equal(narrow.hidden, 1)
  const wide = dependencyTree(entries.get("1")!, entries, { rootBreadth: 3, breadth: 1 })
  assert.deepEqual(wide.nodes.map(node => node.id), ["2", "3", "4"])
  assert.equal(wide.hidden, 0)
})
