import { Schema } from "effect"

/** One projected Board message, as `/api/live` returns it. Never the claim holder or task owner. */
export const Entry = Schema.Struct({
  id: Schema.String,
  rootId: Schema.String,
  replyTo: Schema.String,
  author: Schema.String,
  at: Schema.String,
  text: Schema.String,
  state: Schema.String,
  leaseUntil: Schema.optional(Schema.String),
  labels: Schema.optional(Schema.Array(Schema.String)),
  labelsPartial: Schema.optional(Schema.Boolean),
  needs: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String }))),
  hold: Schema.optional(Schema.Struct({ kind: Schema.String, reason: Schema.String })),
  outcome: Schema.optional(Schema.String),
  /** Parsed from the completion result's `[verification: tier | how | at]` trailer. */
  verification: Schema.optional(Schema.Struct({ tier: Schema.String, how: Schema.String, at: Schema.String })),
  replies: Schema.optional(Schema.Number)
})
export type Entry = typeof Entry.Type

export const Snapshot = Schema.Struct({
  channel: Schema.String,
  /** Every channel the operator configured, default first. */
  channels: Schema.Array(Schema.String),
  checkedAt: Schema.String,
  messages: Schema.Array(Entry),
  tasks: Schema.Array(Entry),
  settled: Schema.Array(Entry),
  parents: Schema.Array(Entry),
  openCapped: Schema.optional(Schema.Boolean),
  settledCapped: Schema.optional(Schema.Boolean),
  thread: Schema.optional(Schema.Struct({
    root: Entry,
    replies: Schema.Array(Entry),
    partial: Schema.optional(Schema.Boolean),
    goalTasks: Schema.Array(Entry)
  })),
  settledPartial: Schema.optional(Schema.Boolean)
})
export type Snapshot = typeof Snapshot.Type
