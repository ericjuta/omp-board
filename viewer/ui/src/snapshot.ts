import { Schema } from "effect"

/** One projected Board message, as `/api/live` returns it. Never the claim holder or task owner. */
export const Entry = Schema.Struct({
  id: Schema.String,
  replyTo: Schema.String,
  author: Schema.String,
  at: Schema.String,
  text: Schema.String,
  state: Schema.String,
  leaseUntil: Schema.optional(Schema.String),
  labels: Schema.optional(Schema.Array(Schema.String)),
  needs: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String }))),
  hold: Schema.optional(Schema.Struct({ kind: Schema.String, reason: Schema.String })),
  outcome: Schema.optional(Schema.String),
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
  settledPartial: Schema.optional(Schema.Boolean)
})
export type Snapshot = typeof Snapshot.Type
