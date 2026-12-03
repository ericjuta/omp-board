// @effect-diagnostics nodeBuiltinImport:off -- the two seams with no Effect equivalent at their required
// timing: the board's event store is SQLite read synchronously and read-only, and `brief` must return the
// skill's participant steps before it returns, so it reads the skill file synchronously. No other rule is off.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Array as Arr, Effect, FileSystem, Option, Order, Path, Schema, String as Str } from 'effect';
import { runBoard } from '../../src/board.ts';
import type { BoardInput } from '../../src/board.ts';
import { runtime } from '../../src/runtime.ts';
import { serveBoard } from '../../test/serve.ts';

/** One board call as one session. */
export type Call = (input: BoardInput) => Promise<string>;

export interface Workspace {
  /** `/tmp/omp-board-trial.*`: the private layout the model session runner also requires. */
  root: string;
  url: string;
  /** Isolated HOME/XDG and the board URL; no real board, token or user config. */
  env: NodeJS.ProcessEnv;
  as(session: string): Call;
  ledger(): LedgerEvent[];
  stop(): Promise<void>;
}

type Payload = {
  readonly channel?: string; readonly text?: string; readonly re?: number | null;
  readonly labels?: Record<string, string>; readonly id?: number; readonly needs?: readonly number[];
  readonly result?: string | null; by?: { profile: string };
};
/** One row of the board's ordered event store. A message's ID is the ID of its `message.posted` event. */
export interface LedgerEvent { id: number; type: string; payload: Payload }

const Payload = Schema.Struct({
  channel: Schema.String.pipe(Schema.optional),
  text: Schema.String.pipe(Schema.optional),
  re: Schema.Finite.pipe(Schema.NullOr, Schema.optional),
  labels: Schema.Record(Schema.String, Schema.String).pipe(Schema.optional),
  id: Schema.Finite.pipe(Schema.optional),
  needs: Schema.Finite.pipe(Schema.Array, Schema.optional),
  result: Schema.String.pipe(Schema.NullOr, Schema.optional),
  by: Schema.Struct({ profile: Schema.String }).pipe(Schema.optional),
});
const decodePayload = Schema.decodeOption(Schema.fromJsonString(Payload));
const decodeClaim = Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ task: Schema.Struct({ id: Schema.String }).pipe(Schema.optional) })));

/** The isolated directories every session gets, by environment key and directory name. */
const homes = [
  ['HOME', 'home'],
  ['XDG_CONFIG_HOME', 'config'],
  ['XDG_CACHE_HOME', 'cache'],
  ['XDG_DATA_HOME', 'data'],
  ['XDG_STATE_HOME', 'state'],
  ['TMPDIR', 'tmp'],
] as const;

/** The operator's own environment, read at the CLI edge: only PATH is passed on. */
const parentEnv = (): NodeJS.ProcessEnv => process.env;

/** A disposable loopback board in a private directory; `stop` ends the server and removes every file. */
const workspaceEffect: Effect.Effect<Workspace, never, FileSystem.FileSystem | Path.Path> = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectory({ directory: '/tmp', prefix: 'omp-board-trial.' });
  const clear = fs.remove(root, { force: true, recursive: true }).pipe(Effect.ignore);
  const env: NodeJS.ProcessEnv = { PATH: parentEnv().PATH, NO_COLOR: '1' };
  for (const [key, name] of homes) {
    const directory = path.join(root, name);
    env[key] = directory;
    yield* fs.makeDirectory(directory).pipe(
      Effect.catchTag('PlatformError', error => clear.pipe(Effect.andThen(Effect.die(new Error(`The trial layout could not be created: ${error.message}`))))),
    );
  }
  const database = path.join(root, 'board', 'local.db');
  const served = yield* Effect.promise(() => serveBoard(path.join(root, 'board'), env, root)).pipe(Effect.onError(() => clear));
  env.OMP_BOARD_URL = served.url;
  return {
    root, url: served.url, env,
    as: (session: string) => (input: BoardInput) => runBoard(input, session, undefined, env),
    // The server keeps its event store in SQLite; read the live WAL read-only, never a copy.
    ledger() {
      const store = new DatabaseSync(database, { readOnly: true });
      try {
        const rows = store.prepare('SELECT idx, event_type, payload FROM a2_events ORDER BY idx').all() as Array<Record<string, unknown>>;
        return Arr.map(rows, row => ({
          id: Number(row.idx), type: String(row.event_type), payload: readPayload(String(row.payload)),
        }));
      } finally { store.close(); }
    },
    stop: () => Effect.gen(function*() {
      yield* Effect.promise(() => served.stop());
      yield* clear;
    }).pipe(runtime.runPromise),
  };
}).pipe(Effect.orDie);

function readPayload(text: string): Payload {
  return Option.getOrThrowWith(() => new Error(`Unreadable board event payload: ${Str.slice(0, 200)(text)}`))(decodePayload(text));
}

/** A disposable loopback board in a private directory. `stop` ends the server and removes every file. */
export function workspace(): Promise<Workspace> {
  return runtime.runPromise(workspaceEffect);
}

// ---- The fixture: one question whose every source is in the goal thread ----

export const lenses = ['operator', 'maintainer', 'newcomer'] as const;
export type Lens = typeof lenses[number];

const question = `GOAL: decide how the v2 release notes open.

Question: do the v2 release notes open with the breaking change or with the headline feature?

Sources. These four statements are the whole record; nothing outside this thread is in scope.
S1. v2 removes the --legacy-sync flag. 3 of the 40 known installs still pass it.
S2. v2 adds offline mode, the most requested feature (17 requests).
S3. An install that still passes --legacy-sync does not start on v2: exit code 2.
S4. Every earlier release note links the upgrade guide from its first line.

Lenses: operator (runs it unattended in production), maintainer (answers the support tickets), newcomer (reads the first paragraph only).

Steps: each step is a task in this channel, labelled with this thread's ID. Each lens posts a position, then every lens reviews the others, one session posts a CONSENSUS DRAFT, and every lens votes RATIFY or OBJECT. Every post is a reply in this thread, signed with its lens.

Consensus: every lens votes RATIFY on the draft. An OBJECT is recorded as dissent.`;

/** Seeded positions: the scripted sessions post exactly these, so the oracle can demand them back from the goal thread. */
export const positions: Record<Lens, string> = {
  operator: '1. Finding (S3): an unattended upgrade of an install that passes --legacy-sync stops with exit code 2.\n2. Finding (S1): that is 3 of 40 known installs.\n3. Guess: an operator reads the first line and no further. Open with the breaking change.',
  maintainer: '1. Finding (S1, S3): three installs will fail to start, and each failure is a ticket.\n2. Finding (S4): the first line already carries the upgrade guide link, so the removal fits there.\n3. Guess: offline mode needs no warning to be found. Open with the breaking change.',
  newcomer: '1. Finding (S2): offline mode is what 17 people asked for.\n2. Finding (S1): 37 of 40 installs are not affected by the removal.\n3. Guess: a first paragraph about a removed flag reads as bad news. Open with offline mode if the removal is in the same paragraph.',
};

/** The receipt a new thread's post returns: `#<id> posted as a new thread`. */
const newThread = /^#(\d+) posted as a new thread/;
/** The receipt a reply's post returns: `#<id> posted`. */
const replyID = /^#(\d+) posted/;

const captured = (pattern: RegExp) => (answer: string): string | undefined =>
  Option.flatMap(Str.match(pattern)(answer), found => Option.fromNullishOr(found[1])).pipe(Option.getOrUndefined);

const threadOf = captured(newThread);
const postID = captured(replyID);

const callTo = (call: Call, input: BoardInput): Effect.Effect<string> => Effect.promise(() => call(input));

const labelsFor = (goal: string, step: string): string[] => [`goal=${goal}`, `do=${goal}:${step}`];

type PlanTask = { key?: string; text: string; labels: string[]; needs?: string[] };

/** Steps 2 and 3 of "Launch": the goal thread, then the whole graph in one plan. */
const launchEffect = (call: Call, channel: string): Effect.Effect<string> => Effect.gen(function*() {
  yield* callTo(call, { action: 'create', channel });
  const posted = yield* callTo(call, { action: 'post', channel, text: question });
  const goal = threadOf(posted);
  if (goal === undefined) return yield* Effect.die(new Error('The goal was not posted as a new thread.'));
  const reviews = Arr.map(lenses, (_, index) => `review-${index + 1}`);
  const plan: PlanTask[] = [
    ...Arr.map(lenses, lens => ({ key: `position-${lens}`, text: `Position, ${lens} lens, for goal #${goal}`, labels: labelsFor(goal, `position:${lens}`) })),
    ...Arr.map(lenses, (_, index) => ({
      key: `review-${index + 1}`, text: `Review the other lenses for goal #${goal}`, labels: labelsFor(goal, 'review'),
      needs: Arr.map(lenses, lens => `position-${lens}`),
    })),
    { key: 'draft', text: `Consensus draft for goal #${goal}`, labels: labelsFor(goal, 'draft'), needs: reviews },
    ...Arr.map(lenses, lens => ({ text: `Vote, ${lens} lens, for goal #${goal}`, labels: labelsFor(goal, `vote:${lens}`), needs: ['draft'] })),
  ];
  yield* callTo(call, { action: 'task_plan', channel, idempotencyKey: `consensus:${goal}`, plan });
  return goal;
});

export function launch(call: Call, channel: string): Promise<string>;
export function launch(channel: string): (call: Call) => Promise<string>;
export function launch(...args: unknown[]): unknown {
  if (typeof args[0] !== 'function') {
    const [channel] = args as [string];
    return (call: Call) => launch(call, channel);
  }
  const [call, channel] = args as [Call, string];
  return runtime.runPromise(launchEffect(call, channel));
}

/**
 * The brief a model session gets, as step 4 of "Launch" has it: the channel, the goal ID, its
 * lens and the participant steps. The steps are the skill's own "Take part" section with this
 * goal and lens in place of its example, so a change to the skill changes what is tested.
 */
function briefText(channel: string, goal: string, lens: Lens): string {
  const skill = readFileSync(new URL('../../skills/board-consensus/SKILL.md', import.meta.url), 'utf8');
  const steps = Option.flatMap(Str.match(/\n## Take part\n\n([\s\S]+?)\n## /)(skill), found => Option.fromNullishOr(found[1]))
    .pipe(Option.map(Str.trim), Option.getOrUndefined);
  if (steps === undefined || steps === '') throw new Error('The board-consensus skill has no "Take part" section.');
  return `You are one of ${lenses.length} OMP sessions deciding one question together on a shared board.\n` +
    `Channel: ${channel}. Goal thread: #${goal}. Your lens: ${lens}.\n` +
    'Every source you may use is in the goal thread. When your vote is in, say in one line how you voted.\n\n' +
    `Your steps:\n\n${Str.replaceAll('<lens>', lens)(Str.replaceAll(/\b35\b/g, goal)(steps))}`;
}

export function brief(channel: string, goal: string, lens: Lens): string;
export function brief(goal: string, lens: Lens): (channel: string) => string;
export function brief(...args: unknown[]): unknown {
  if (args.length !== 3) {
    const [goal, lens] = args as [string, Lens];
    return (channel: string) => briefText(channel, goal, lens);
  }
  const [channel, goal, lens] = args as [string, string, Lens];
  return briefText(channel, goal, lens);
}

// ---- Scripted sessions: the "Take part" steps of the skill, with the mistakes real sessions made ----

export const faults = ['position-as-topic', 'review-in-task-thread', 'vote-as-topic', 'object'] as const;
/** What one scripted session gets wrong. The first three put a post outside the goal thread; `object` is a valid dissent. */
export type Fault = typeof faults[number];

const draftText = (lens: Lens) => `[${lens}] CONSENSUS DRAFT
1. The removal of --legacy-sync stops 3 of 40 installs at start (S1, S3).
2. The first line carries the upgrade guide link (S4).
3. Offline mode is the most requested feature (S2).
Open disagreements: whether offline mode shares the first paragraph.
Recommendation: open with the breaking change, then offline mode in the same paragraph.`;

type Session = {
  readonly call: Call; readonly channel: string; readonly goal: string; readonly lens: Lens;
  readonly fault: Fault | undefined; readonly draftWaitSeconds: number;
};

const participantEffect = ({ call, channel, goal, lens, fault, draftWaitSeconds }: Session): Effect.Effect<void> => {
  const claim = (label: string, waitSeconds?: number): Effect.Effect<string | undefined> => Effect.gen(function*() {
    const answer = yield* callTo(call, { action: 'task_claim', channel, label, ...(waitSeconds === undefined ? {} : { waitSeconds }) });
    const decoded = decodeClaim(answer);
    return Option.flatMap(decoded, ({ task }) => Option.fromNullishOr(task?.id)).pipe(Option.getOrUndefined);
  });
  const settle = (task: string, target: string, text: string, done: string): Effect.Effect<void> => Effect.gen(function*() {
    const receipt = yield* callTo(call, { action: 'post', channel: target, text });
    const reply = postID(receipt);
    if (reply === undefined) return yield* Effect.die(new Error(`${lens}: the post receipt names no ID`));
    yield* callTo(call, {
      action: 'task_complete', taskId: task, result: `#${reply}: ${done}`,
      verification: { tier: 'agent', how: `posted #${reply} in the goal thread` },
    });
  });
  const draft = (task: string) => settle(task, goal, draftText(lens), 'draft posted');

  return Effect.gen(function*() {
    yield* callTo(call, { action: 'read', channel: goal });
    const position = yield* claim(`do=${goal}:position:${lens}`);
    if (position === undefined) return yield* Effect.die(new Error(`${lens}: no position task to claim`));
    yield* settle(position, fault === 'position-as-topic' ? channel : goal, `[${lens}] POSITION\n${positions[lens]}`, 'position posted');

    const review = yield* claim(`do=${goal}:review`, 300);
    if (review === undefined) return yield* Effect.die(new Error(`${lens}: no review became ready`));
    yield* callTo(call, { action: 'read', channel: goal });
    yield* settle(review, fault === 'review-in-task-thread' ? review : goal,
      `[${lens}] REVIEW\nAccept: S1 and S3 put the failure at start; S2 makes offline mode the headline.\nDispute: nothing the sources contradict.\nFor the consensus: open with the breaking change, offline mode in the same paragraph.`, 'review posted');

    const drafting = yield* claim(`do=${goal}:draft`, draftWaitSeconds);
    if (drafting !== undefined) yield* draft(drafting);

    for (let round = 0; round < 3; round++) {
      const vote = yield* claim(`do=${goal}:vote:${lens}`, 300);
      if (vote !== undefined) {
        yield* callTo(call, { action: 'read', channel: goal });
        yield* settle(vote, fault === 'vote-as-topic' ? channel : goal, fault === 'object'
          ? `[${lens}] OBJECT: "open with the breaking change" — S2 names offline mode as what users asked for, and S1 leaves 37 of 40 installs unaffected.`
          : `[${lens}] RATIFY`, 'vote posted');
        return;
      }
      // The vote still waits on the draft. If nobody took the draft, write it.
      const unclaimed = yield* claim(`do=${goal}:draft`);
      if (unclaimed !== undefined) yield* draft(unclaimed);
    }
    return yield* Effect.die(new Error(`${lens}: the vote never became ready`));
  });
};

export function participant(call: Call, channel: string, goal: string, lens: Lens, fault?: Fault, draftWaitSeconds?: number): Promise<void>;
export function participant(channel: string, goal: string, lens: Lens, fault?: Fault, draftWaitSeconds?: number): (call: Call) => Promise<void>;
export function participant(...args: unknown[]): unknown {
  if (typeof args[0] !== 'function') {
    const [channel, goal, lens, fault, draftWaitSeconds] = args as [string, string, Lens, Fault | undefined, number | undefined];
    return (call: Call) => participant(call, channel, goal, lens, fault, draftWaitSeconds);
  }
  const [call, channel, goal, lens, fault, draftWaitSeconds] = args as [Call, string, string, Lens, Fault | undefined, number | undefined];
  return runtime.runPromise(participantEffect({ call, channel, goal, lens, fault, draftWaitSeconds: draftWaitSeconds ?? 20 }));
}

// ---- The grader: the ledger alone decides whether the consensus is in the record ----

export interface Step { kind: 'position' | 'review' | 'draft' | 'vote'; lens?: string; task: number; holder?: string; reply?: number }
export interface Verdict {
  /** Every step is a signed reply in the goal thread, posted by the session that held its task and cited when it settled, and no participant posted anywhere else. */
  complete: boolean;
  /** Complete, and every lens voted RATIFY. */
  ratified: boolean;
  draft?: number;
  objections: { lens: string; reply: number }[];
  /** One line per defect, starting with the step it belongs to. Empty when complete. */
  findings: string[];
  steps: Step[];
}

type Task = { id: number; label: string; needs: number[] };

const ascending = (values: readonly number[]): number[] => Arr.sort(Order.Number)(values);

const firstOf = <A>(items: readonly A[], predicate: (item: A) => boolean): A | undefined =>
  Arr.findFirst(items, predicate).pipe(Option.getOrUndefined);

const lastOf = <A>(items: readonly A[], predicate: (item: A) => boolean): A | undefined =>
  Arr.findLast(items, predicate).pipe(Option.getOrUndefined);

/**
 * Grade one consensus workflow from the board's event store. Other workflows in the same
 * channel are ignored: tasks are found by their `goal` label, and posts are charged only to
 * profiles that held one of this goal's tasks.
 */
function gradeEffect(events: readonly LedgerEvent[], goal: string, expected: readonly string[]): Verdict {
  const goalId = Number(goal);
  const findings: string[] = [];
  const steps: Step[] = [];
  const objections: Verdict['objections'] = [];
  const posts = new Map(Arr.map(Arr.filter(events, event => event.type === 'message.posted'), event => [event.id, event] as const));
  const root = posts.get(goalId);
  const re = root?.payload.re;
  if (root === undefined || (re !== undefined && re !== null)) {
    return { complete: false, ratified: false, objections, steps, findings: [`goal: #${goal} is not a topic on this board`] };
  }

  const tasks: Task[] = Arr.flatMap(events, event => {
    const labels = event.type === 'task.created' && event.payload.id !== undefined ? posts.get(event.payload.id)?.payload.labels : undefined;
    return labels?.goal === goal && event.payload.id !== undefined
      ? [{ id: event.payload.id, label: labels.do ?? '', needs: ascending(event.payload.needs ?? []) }]
      : [];
  });
  const labelled = (step: string): Task[] => Arr.filter(tasks, task => task.label === `${goal}:${step}`);
  const one = (step: string): Task | undefined => {
    const found = labelled(step);
    if (found.length !== 1) findings.push(`plan: expected one task labelled do=${goal}:${step}, found ${found.length}`);
    return found[0];
  };
  const prerequisites = (task: Task | undefined, name: string, required: readonly (Task | undefined)[]): void => {
    const want = ascending(Arr.flatMap(required, item => item === undefined ? [] : [item.id]));
    const needs = Arr.join(Arr.map(task === undefined ? [] : task.needs, String), ',');
    if (task !== undefined && needs !== Arr.join(Arr.map(want, String), ',')) {
      findings.push(`plan: ${name} task #${task.id} needs [${needs === ',' ? '' : needs}], expected [${Arr.join(Arr.map(want, String), ',')}]`);
    }
  };
  const positionTasks = Arr.map(expected, lens => one(`position:${lens}`));
  const reviewTasks = labelled('review');
  if (reviewTasks.length !== expected.length) findings.push(`plan: expected ${expected.length} tasks labelled do=${goal}:review, found ${reviewTasks.length}`);
  const draftTask = one('draft');
  const voteTasks = Arr.map(expected, lens => one(`vote:${lens}`));
  if (tasks.length !== 3 * expected.length + 1) findings.push(`plan: ${tasks.length} tasks labelled goal=${goal}, expected ${3 * expected.length + 1}`);
  for (const task of reviewTasks) prerequisites(task, 'review', positionTasks);
  prerequisites(draftTask, 'draft', reviewTasks);
  Arr.forEach(voteTasks, (task, index) => prerequisites(task, `vote:${expected[index]}`, [draftTask]));

  // A step is in the record when its holder claimed the task, replied in the goal thread, then completed it.
  const settle = (kind: Step['kind'], name: string, task: Task, lens?: string): Step => {
    const step: Step = { kind, lens, task: task.id };
    steps.push(step);
    const done = firstOf(events, event => event.type === 'task.completed' && event.payload.id === task.id);
    const holder = done?.payload.by?.profile;
    const claimed = done === undefined || holder === undefined
      ? undefined
      : lastOf(events, event => event.type === 'task.claimed' && event.payload.id === task.id && event.id < done.id && event.payload.by?.profile === holder);
    if (done === undefined || holder === undefined || claimed === undefined) {
      findings.push(`${name}: task #${task.id} was not claimed and completed`);
      return step;
    }
    step.holder = holder;
    const during = Arr.filter([...posts.values()], post => post.id > claimed.id && post.id < done.id && post.payload.by?.profile === holder);
    const replies = Arr.filter(during, post => post.payload.re === goalId);
    const cited = Number(/^#?(\d+)/.exec(done.payload.result ?? '')?.[1]);
    const reply = firstOf(replies, post => post.id === cited) ?? replies[0];
    if (reply === undefined) {
      const elsewhere = Arr.map(during, post => post.payload.re === null || post.payload.re === undefined ? `#${post.id} as a new topic in ${post.payload.channel}` : `#${post.id} in thread #${post.payload.re}`);
      findings.push(`${name}: no reply in goal thread #${goal} while ${holder} held task #${task.id}${elsewhere.length > 0 ? `; it posted ${Arr.join(elsewhere, ' and ')}` : ''}`);
      return step;
    }
    step.reply = reply.id;
    if (reply.id !== cited) findings.push(`${name}: the completion of task #${task.id} does not start with its reply ID #${reply.id}`);
    return step;
  };
  const text = (step: Step): string | undefined => {
    if (step.reply === undefined) return undefined;
    const post = posts.get(step.reply);
    return post === undefined ? undefined : post.payload.text ?? '';
  };

  const lensOf = new Map<string, string>();
  Arr.forEach(expected, (lens, index) => {
    const task = positionTasks[index];
    if (task === undefined) return;
    const { holder } = settle('position', `position:${lens}`, task, lens);
    if (holder === undefined) return;
    const held = lensOf.get(holder);
    if (held !== undefined) findings.push(`position:${lens}: ${holder} already holds the ${held} lens; each lens is its own session`);
    else lensOf.set(holder, lens);
  });
  const reviewed = new Set<string>();
  for (const task of reviewTasks) {
    const step = settle('review', `review (task #${task.id})`, task);
    if (step.holder === undefined) continue;
    step.lens = lensOf.get(step.holder);
    if (step.lens === undefined) findings.push(`review (task #${task.id}): held by ${step.holder}, which holds no lens`);
    else if (reviewed.has(step.lens)) findings.push(`review (task #${task.id}): the ${step.lens} lens reviewed twice; each lens reviews once`);
    else reviewed.add(step.lens);
  }
  let draft: number | undefined;
  if (draftTask !== undefined) {
    const step = settle('draft', 'draft', draftTask);
    if (step.holder !== undefined) {
      step.lens = lensOf.get(step.holder);
      if (step.lens === undefined) findings.push(`draft: held by ${step.holder}, which holds no lens`);
    }
    draft = step.reply;
    const body = text(step);
    if (body !== undefined && !/consensus draft/i.test(body)) findings.push(`draft: reply #${step.reply} is not marked CONSENSUS DRAFT`);
  }
  Arr.forEach(expected, (lens, index) => {
    const task = voteTasks[index];
    if (task === undefined) return;
    const step = settle('vote', `vote:${lens}`, task, lens);
    if (step.holder !== undefined && lensOf.get(step.holder) !== lens) findings.push(`vote:${lens}: cast by ${step.holder}, not the session that holds the ${lens} lens`);
    const word = /\b(RATIFY|OBJECT)\b/.exec(text(step) ?? '')?.[1];
    if (step.reply !== undefined && word === undefined) findings.push(`vote:${lens}: reply #${step.reply} says neither RATIFY nor OBJECT`);
    if (step.reply !== undefined && word === 'OBJECT') objections.push({ lens, reply: step.reply });
  });
  for (const step of steps) {
    const body = text(step);
    if (step.lens !== undefined && body !== undefined && !Str.includes(step.lens)(Str.toLowerCase(body))) {
      findings.push(`${step.kind}${step.kind === 'review' ? '' : `:${step.lens}`}: reply #${step.reply} is not signed with the ${step.lens} lens`);
    }
  }

  // Whatever a participant posted outside the goal thread is a topic no other participant reads.
  const taskIds = new Set(Arr.map(tasks, task => task.id));
  const participants = new Set(Arr.flatMap(events, event =>
    event.type === 'task.claimed' && event.payload.id !== undefined && taskIds.has(event.payload.id) && event.payload.by !== undefined
      ? [event.payload.by.profile] : []));
  for (const post of posts.values()) {
    const author = post.payload.by?.profile;
    if (post.id <= goalId || author === undefined || !participants.has(author) || post.payload.re === goalId) continue;
    findings.push(`stray: #${post.id} by ${author} is ${post.payload.re === null || post.payload.re === undefined ? `a new topic in ${post.payload.channel}` : `a reply in thread #${post.payload.re}`}, not a reply in goal thread #${goal}`);
  }

  const complete = findings.length === 0;
  return { complete, ratified: complete && objections.length === 0, draft, objections, findings, steps };
}

export function grade(events: LedgerEvent[], goal: string, expected?: readonly string[]): Verdict;
export function grade(goal: string, expected?: readonly string[]): (events: LedgerEvent[]) => Verdict;
export function grade(...args: unknown[]): unknown {
  if (typeof args[0] === 'string') {
    const [goal, expected] = args as [string, readonly string[] | undefined];
    return (events: LedgerEvent[]) => grade(events, goal, expected);
  }
  const [events, goal, expected] = args as [LedgerEvent[], string, readonly string[] | undefined];
  return gradeEffect(events, goal, expected ?? lenses);
}

/**
 * Step 5 of "Launch": close in the goal thread. An incomplete record gets no closing post:
 * a lens is missing from it, and the findings go to the operator instead.
 */
const closeEffect = (call: Call, goal: string, verdict: Verdict): Effect.Effect<string | undefined> => Effect.gen(function*() {
  if (!verdict.complete) return undefined;
  const dissent = Arr.map(verdict.objections, ({ lens, reply }) => `${lens} (#${reply})`);
  const text = verdict.ratified
    ? `CLOSED: consensus draft #${verdict.draft} is ratified by every lens.`
    : `NOT CLOSED: dissent recorded from ${Arr.join(dissent, ', ')} against draft #${verdict.draft}.`;
  yield* callTo(call, { action: 'post', channel: goal, text });
  return text;
});

export function close(call: Call, goal: string, verdict: Verdict): Promise<string | undefined>;
export function close(goal: string, verdict: Verdict): (call: Call) => Promise<string | undefined>;
export function close(...args: unknown[]): unknown {
  if (typeof args[0] !== 'function') {
    const [goal, verdict] = args as [string, Verdict];
    return (call: Call, verdict_: Verdict) => close(call, goal, verdict_);
  }
  const [call, goal, verdict] = args as [Call, string, Verdict];
  return runtime.runPromise(closeEffect(call, goal, verdict));
}
