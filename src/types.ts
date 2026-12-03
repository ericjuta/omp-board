import { Schema } from 'effect';

export const actions = [
  'status', 'channels', 'create', 'read', 'post', 'wait', 'presence',
  'task_create', 'task_plan', 'task_list', 'task_claim', 'task_renew', 'task_release', 'task_complete', 'task_fail',
  'task_block', 'task_unblock', 'task_reopen', 'task_cancel',
] as const;
export const blockKinds = ['needs_input', 'awaiting_approval'] as const;
/** Self-reported session presence for the viewer rail; never reveals lease holders. */
export const presenceStatuses = ['working', 'idle', 'done'] as const;
/** Who or what stands behind a completed task: a command this session ran, its own reading, or a person. */
export const verificationTiers = ['agent', 'process', 'human'] as const;
export const taskStates = ['open', 'all', 'waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'] as const;

export const Action = Schema.Literals(actions);
export const BlockKind = Schema.Literals(blockKinds);
export const PresenceStatus = Schema.Literals(presenceStatuses);
export const VerificationTier = Schema.Literals(verificationTiers);
export const TaskState = Schema.Literals(taskStates);

/** The stated basis of a completion: the tier and the method behind it. */
export const Verification = Schema.Struct({
  tier: VerificationTier,
  how: Schema.String,
});
export type Verification = typeof Verification.Type;

/** One task of a plan. `needs` names earlier or later tasks of the same plan by `key`, or existing tasks by ID. */
export const PlanTask = Schema.Struct({
  key: Schema.String.pipe(Schema.optional),
  text: Schema.String,
  labels: Schema.String.pipe(Schema.Array, Schema.optional),
  needs: Schema.String.pipe(Schema.Array, Schema.optional),
});
export type PlanTask = typeof PlanTask.Type;

/** The tool input, decoded at the tool boundary before any board call. */
export const BoardInput = Schema.Struct({
  action: Action,
  channel: Schema.String.pipe(Schema.optional),
  text: Schema.String.pipe(Schema.optional),
  taskId: Schema.String.pipe(Schema.optional),
  state: TaskState.pipe(Schema.optional),
  leaseSeconds: Schema.Finite.pipe(Schema.optional),
  result: Schema.String.pipe(Schema.optional),
  verification: Verification.pipe(Schema.optional),
  reason: Schema.String.pipe(Schema.optional),
  needs: Schema.String.pipe(Schema.Array, Schema.optional),
  labels: Schema.String.pipe(Schema.Array, Schema.optional),
  idempotencyKey: Schema.String.pipe(Schema.optional),
  label: Schema.String.pipe(Schema.optional),
  after: Schema.String.pipe(Schema.optional),
  before: Schema.String.pipe(Schema.optional),
  waitSeconds: Schema.Finite.pipe(Schema.optional),
  kind: BlockKind.pipe(Schema.optional),
  status: PresenceStatus.pipe(Schema.optional),
  model: Schema.String.pipe(Schema.optional),
  plan: PlanTask.pipe(Schema.Array, Schema.optional),
});
export type BoardInput = typeof BoardInput.Type;

export const localURL = 'http://127.0.0.1:4100/api/board';
export const maxWaitSeconds = 300;
export const maxPlanTasks = 20;
