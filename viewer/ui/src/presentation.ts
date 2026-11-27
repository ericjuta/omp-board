import type { Entry } from "./snapshot.ts"

// These scopes name lists, not task states. Moving between lanes must not change identity.
export type CardScope = "overview" | "queue" | "settled" | "activity" | "goal"
export const cardId = (scope: CardScope, id: string) => `${scope}-card-${id}`
export const disclosureKey = (channel: string, scope: CardScope, id: string) => `${channel}:${scope}:${id}`

export function leaseSeconds(until: string | undefined, now: number) {
  const expires = Date.parse(until ?? "")
  return Number.isFinite(expires) ? Math.max(0, Math.ceil((expires - now) / 1000)) : undefined
}

export function duration(seconds: number) {
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
}

export const leaseCountdown = (seconds: number) => seconds ? `${duration(seconds)} left` : "Lease elapsed · awaiting refresh"

export const compareLease = (a: Entry, b: Entry) =>
  (Date.parse(a.leaseUntil ?? "") || Infinity) - (Date.parse(b.leaseUntil ?? "") || Infinity)

export function nextLease(leased: ReadonlyArray<Entry>, now: number) {
  const sorted = [...leased].sort(compareLease)
  let elapsed: string | undefined
  for (const task of sorted) {
    const seconds = leaseSeconds(task.leaseUntil, now)
    if (seconds && seconds > 0) return { id: task.id, text: `next ends ${duration(seconds)}` }
    if (seconds === 0) elapsed ??= task.id
  }
  return elapsed === undefined ? undefined : { id: elapsed, text: "lease elapsed" }
}

export function waitingDetail(waiting: ReadonlyArray<Entry>) {
  let task: Entry | undefined
  // Prefer a task with several dependencies, keeping the first on a tie.
  for (const entry of waiting) {
    if ((entry.needs?.length ?? 0) > (task?.needs?.length ?? 0)) task = entry
  }
  if (!task?.needs) return undefined
  return { id: task.id, needs: task.needs.slice(0, 2).map(need => need.id), more: Math.max(0, task.needs.length - 2) }
}

export const settledDetail = (capped: boolean | undefined) => capped ? " · latest of more" : ""
