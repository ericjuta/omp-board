import type { Entry, Snapshot } from "./snapshot.ts"
import { presenceStaleSeconds } from "./agents.ts"

export function missionHref(channel: string, mission: string) {
  return `/live?${new URLSearchParams({ channel, mission })}#mission-${mission}`
}

const goalOf = (entry: Entry) => entry.labels?.find(label => /^goal=[1-9]\d{0,127}$/.test(label))?.slice(5)
const kinds = { criterion: "Criteria", criteria: "Criteria", review: "Reviews", decision: "Decisions", evidence: "Evidence" } as const

/** Only explicit records, never a guessed verdict from task state or discussion. */
function records(entry: Entry) {
  const rows: { section: string; text: string; id: string }[] = []
  const add = (section: string, text: string) => rows.push({ section, text, id: entry.id })
  const sections = new Set<string>()
  for (const label of entry.labels ?? []) {
    const match = /^(?:kind|step)=(criterion|criteria|review|decision|evidence)$/.exec(label)
    if (match) sections.add(kinds[match[1] as keyof typeof kinds])
  }
  for (const section of sections) add(section, entry.text)
  let list: string | undefined
  for (const line of entry.text.split(/\r?\n/)) {
    const match = /^\s*(?:#{1,6} |[-*] )?(?:acceptance )?(criterion|criteria|review|decision|evidence):\s*(.*)$/i.exec(line)
    if (match) {
      const section = kinds[match[1]!.toLowerCase() as keyof typeof kinds]
      list = sections.has(section) ? undefined : section
      if (list && match[2]) add(list, match[2])
      continue
    }
    const item = /^\s*(?:[-*]|\d+\.)\s+(.+)$/.exec(line)
    if (list && item) add(list, item[1]!)
    else if (line.trim()) list = undefined
  }
  if (entry.hold?.kind === "needs_input" || entry.hold?.kind === "awaiting_approval") add("Decisions", `Pending · ${entry.hold.kind}: ${entry.hold.reason}`)
  if (entry.outcome) add("Evidence", `Reported outcome: ${entry.outcome}`)
  const v = entry.verification
  if (v) add("Evidence", `Verification: ${v.tier} · ${v.how} · ${v.at}`)
  return rows
}

export function missionsOf(snapshot: Snapshot) {
  const thread = snapshot.thread
  const entries = new Map([...snapshot.parents, ...snapshot.messages, ...(thread ? [thread.root, ...thread.replies, ...thread.goalTasks] : []),
    ...snapshot.tasks, ...snapshot.settled].map(e => [e.id, e]))
  const groups = new Map<string, Entry[]>()
  for (const entry of entries.values()) {
    const goal = goalOf(entry)
    if (!goal) continue
    const group = groups.get(goal) ?? []
    group.push(entry)
    groups.set(goal, group)
  }
  return Array.from(groups, ([id, members]) => {
    const tasks = members.filter(e => e.state).map(entry => {
      const needs = (entry.needs ?? []).map(n => ({ id: n.id, state: entries.get(n.id)?.state || n.state || "unknown" }))
      return { entry, needs, unmet: needs.some(n => n.state !== "completed") }
    })
    const roots = new Set([id, ...members.map(e => e.id)])
    const sources = [...entries.values()].filter(e => roots.has(e.id) || (!goalOf(e) && roots.has(e.rootId)))
    return { id, root: entries.get(id), tasks, records: sources.flatMap(records),
      completed: tasks.filter(t => t.entry.state === "completed").length,
      ready: tasks.filter(t => !t.unmet && !t.entry.hold && t.entry.state === "ready").length,
      waiting: tasks.filter(t => t.entry.state === "waiting" || (t.unmet && !["completed", "failed", "canceled"].includes(t.entry.state))).length }
  })
}

/** A recent post cannot refresh a heartbeat. Use the report timestamp even if a newer post exists. */
export function presenceRows(snapshot: Snapshot, now: number) {
  const reports = new Map<string, NonNullable<Snapshot["presence"]>[number]>()
  for (const p of snapshot.presence ?? []) {
    const prior = reports.get(p.author)
    if (!prior || !Number.isFinite(Date.parse(prior.at)) || Date.parse(p.at) > Date.parse(prior.at)) reports.set(p.author, p)
  }
  const observed = new Map<string, string>()
  for (const e of snapshot.messages) {
    if (!e.author || !Number.isFinite(Date.parse(e.at))) continue
    const prior = observed.get(e.author)
    if (!prior || Date.parse(e.at) > Date.parse(prior)) observed.set(e.author, e.at)
  }
  return Array.from(new Set([...reports.keys(), ...observed.keys()]), author => {
    const report = reports.get(author)
    const age = report ? now - Date.parse(report.at) : NaN
    const stale = !Number.isFinite(age) || age < 0 || age > presenceStaleSeconds * 1000
    return { author, report, stale, observed: observed.get(author) }
  })
}
