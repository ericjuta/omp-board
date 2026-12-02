import type { Entry } from "./snapshot.ts"

/**
 * One dependency in an indented chain. The viewer only reads what the snapshot
 * already carries: a task's `needs`, and the entry each id resolves to.
 */
export interface ChainNode {
  id: string
  /** The snapshot's state for this id, or the state the parent reported; empty when neither says. */
  state: string
  children: ReadonlyArray<ChainNode>
  /** Dependency rows omitted at this node by the width bound. */
  hidden: number
  /** True when this id already appears above it, so the chain stops rather than loops. */
  cycle: boolean
  /** True when the snapshot has dependencies below this node but the depth bound stopped the chain. */
  deeper: boolean
}

export interface DependencyTree {
  nodes: ReadonlyArray<ChainNode>
  /** Dependencies of the task itself that the width bound omitted. */
  hidden: number
}

/** Levels of dependencies opened below the task. */
export const maxTreeDepth = 3
/** Dependency rows shown at one level before the disclosure appears. */
export const maxTreeBreadth = 4
/** Dependency rows shown at the task's own level once its tree is opened; the Board itself caps at 20. */
export const maxTreeRoot = 20

export interface TreeBounds {
  depth?: number
  breadth?: number
  /** Rows at the task's own level; the task can list up to 20, so expanding is still bounded. */
  rootBreadth?: number
}

/**
 * Build the bounded dependency chain for one task. Every level is capped at
 * `breadth` rows and the chain at `depth` levels below the task; a repeated id
 * on the same path is marked rather than followed again.
 */
export function dependencyTree(entry: Entry, entries: ReadonlyMap<string, Entry>,
  { depth = maxTreeDepth, breadth = maxTreeBreadth, rootBreadth = breadth }: TreeBounds = {}): DependencyTree {
  const levels = Math.max(0, Math.floor(depth))
  const root = Math.max(0, Math.floor(rootBreadth))
  const width = Math.max(0, Math.floor(breadth))
  function build(parent: Entry, remaining: number, path: ReadonlySet<string>, level: number): DependencyTree {
    const needs = parent.needs ?? []
    const limit = level === 0 ? root : width
    const nodes = needs.slice(0, limit).map(need => {
      const known = entries.get(need.id)
      const state = known?.state || need.state
      const repeats = path.has(need.id)
      if (repeats || !known?.needs?.length) return { id: need.id, state, children: [], hidden: 0, cycle: repeats, deeper: false }
      if (remaining <= 0) return { id: need.id, state, children: [], hidden: 0, cycle: false, deeper: true }
      const below = build(known, remaining - 1, new Set([...path, need.id]), level + 1)
      return { id: need.id, state, children: below.nodes, hidden: below.hidden, cycle: false, deeper: false }
    })
    return { nodes, hidden: Math.max(0, needs.length - nodes.length) }
  }
  return build(entry, levels, new Set([entry.id]), 0)
}
