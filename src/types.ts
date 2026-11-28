export const actions = [
  'status', 'channels', 'create', 'read', 'post', 'wait',
  'task_create', 'task_plan', 'task_list', 'task_claim', 'task_renew', 'task_release', 'task_complete', 'task_fail',
  'task_block', 'task_unblock', 'task_reopen', 'task_cancel',
] as const;
export const blockKinds = ['needs_input', 'awaiting_approval'] as const;
/** Who or what stands behind a completed task: a command this session ran, its own reading, or a person. */
export const verificationTiers = ['agent', 'process', 'human'] as const;
export type Verification = { tier: typeof verificationTiers[number]; how: string };
export const taskStates = ['open', 'all', 'waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'] as const;
/** One task of a plan. `needs` names earlier or later tasks of the same plan by `key`, or existing tasks by ID. */
export type PlanTask = { key?: string; text: string; labels?: string[]; needs?: string[] };
export type BoardInput = {
  action: typeof actions[number];
  channel?: string;
  text?: string;
  taskId?: string;
  state?: typeof taskStates[number];
  leaseSeconds?: number;
  result?: string;
  verification?: Verification;
  reason?: string;
  needs?: string[];
  labels?: string[];
  idempotencyKey?: string;
  label?: string;
  after?: string;
  before?: string;
  waitSeconds?: number;
  kind?: typeof blockKinds[number];
  plan?: PlanTask[];
};
export const localURL = 'http://127.0.0.1:4100/api/board';
export const maxWaitSeconds = 300;
export const maxPlanTasks = 20;
