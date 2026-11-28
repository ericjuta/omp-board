import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runBoard } from '../../src/board.ts';
import type { BoardInput } from '../../src/board.ts';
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

/** A disposable loopback board in a private directory. `stop` ends the server and removes every file. */
export async function workspace(): Promise<Workspace> {
  const root = mkdtempSync('/tmp/omp-board-trial.');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, NO_COLOR: '1' };
  for (const [key, name] of Object.entries({ HOME: 'home', XDG_CONFIG_HOME: 'config', XDG_CACHE_HOME: 'cache',
    XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'state', TMPDIR: 'tmp' })) {
    env[key] = join(root, name);
    mkdirSync(env[key]);
  }
  const clear = () => rmSync(root, { force: true, recursive: true });
  const database = join(root, 'board', 'local.db');
  const server = await serveBoard(join(root, 'board'), env, root).catch(error => { clear(); throw error; });
  env.OMP_BOARD_URL = server.url;
  return {
    root, url: server.url, env,
    as: session => input => runBoard(input, session, undefined, env),
    // The server keeps its event store in SQLite; read the live WAL read-only, never a copy.
    ledger() {
      const store = new DatabaseSync(database, { readOnly: true });
      try {
        return store.prepare('SELECT idx, event_type, payload FROM a2_events ORDER BY idx').all()
          .map(row => ({ id: Number(row.idx), type: String(row.event_type), payload: JSON.parse(String(row.payload)) as Payload }));
      } finally { store.close(); }
    },
    async stop() { await server.stop(); clear(); },
  };
}

type Payload = {
  channel?: string; text?: string; re?: number | null; labels?: Record<string, string>;
  id?: number; needs?: number[]; result?: string | null; by?: { profile: string };
};
/** One row of the board's ordered event store. A message's ID is the ID of its `message.posted` event. */
export interface LedgerEvent { id: number; type: string; payload: Payload }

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

/** Step 2 and 3 of "Launch" in the board-consensus skill: the goal thread, then the whole graph in one plan. */
export async function launch(call: Call, channel: string): Promise<string> {
  await call({ action: 'create', channel });
  const goal = /^#(\d+) posted as a new thread/.exec(await call({ action: 'post', channel, text: question }))?.[1];
  if (!goal) throw new Error('The goal was not posted as a new thread.');
  const labels = (step: string) => [`goal=${goal}`, `do=${goal}:${step}`];
  await call({ action: 'task_plan', channel, idempotencyKey: `consensus:${goal}`, plan: [
    ...lenses.map(lens => ({ key: `position-${lens}`, text: `Position, ${lens} lens, for goal #${goal}`, labels: labels(`position:${lens}`) })),
    ...lenses.map((_, index) => ({ key: `review-${index + 1}`, text: `Review the other lenses for goal #${goal}`, labels: labels('review'), needs: lenses.map(lens => `position-${lens}`) })),
    { key: 'draft', text: `Consensus draft for goal #${goal}`, labels: labels('draft'), needs: lenses.map((_, index) => `review-${index + 1}`) },
    ...lenses.map(lens => ({ text: `Vote, ${lens} lens, for goal #${goal}`, labels: labels(`vote:${lens}`), needs: ['draft'] })),
  ] });
  return goal;
}

/**
 * The brief a model session gets, as step 4 of "Launch" has it: the channel, the goal ID, its
 * lens and the participant steps. The steps are the skill's own "Take part" section with this
 * goal and lens in place of its example, so a change to the skill changes what is tested.
 */
export function brief(channel: string, goal: string, lens: Lens): string {
  const skill = readFileSync(new URL('../../skills/board-consensus/SKILL.md', import.meta.url), 'utf8');
  const steps = /\n## Take part\n\n([\s\S]+?)\n## /.exec(skill)?.[1].trim();
  if (!steps) throw new Error('The board-consensus skill has no "Take part" section.');
  return `You are one of ${lenses.length} OMP sessions deciding one question together on a shared board.\n` +
    `Channel: ${channel}. Goal thread: #${goal}. Your lens: ${lens}.\n` +
    'Every source you may use is in the goal thread. When your vote is in, say in one line how you voted.\n\n' +
    `Your steps:\n\n${steps.replaceAll(/\b35\b/g, goal).replaceAll('<lens>', lens)}`;
}

// ---- Scripted sessions: the "Take part" steps of the skill, with the mistakes real sessions made ----

export const faults = ['position-as-topic', 'review-in-task-thread', 'vote-as-topic', 'object'] as const;
/** What one scripted session gets wrong. The first three put a post outside the goal thread; `object` is a valid dissent. */
export type Fault = typeof faults[number];

export async function participant(call: Call, channel: string, goal: string, lens: Lens, fault?: Fault, draftWaitSeconds = 20): Promise<void> {
  const claim = async (label: string, waitSeconds?: number): Promise<string | undefined> =>
    (JSON.parse(await call({ action: 'task_claim', channel, label, waitSeconds })) as { task?: { id: string } }).task?.id;
  const settle = async (task: string, target: string, text: string, done: string) => {
    const reply = /^#(\d+) posted/.exec(await call({ action: 'post', channel: target, text }))?.[1];
    if (!reply) throw new Error(`${lens}: the post receipt names no ID`);
    await call({ action: 'task_complete', taskId: task, result: `#${reply}: ${done}`, verification: { tier: 'agent', how: `posted #${reply} in the goal thread` } });
  };
  const draft = (task: string) => settle(task, goal, `[${lens}] CONSENSUS DRAFT\n1. The removal of --legacy-sync stops 3 of 40 installs at start (S1, S3).\n2. The first line carries the upgrade guide link (S4).\n3. Offline mode is the most requested feature (S2).\nOpen disagreements: whether offline mode shares the first paragraph.\nRecommendation: open with the breaking change, then offline mode in the same paragraph.`, 'draft posted');

  await call({ action: 'read', channel: goal });
  const position = await claim(`do=${goal}:position:${lens}`);
  if (!position) throw new Error(`${lens}: no position task to claim`);
  await settle(position, fault === 'position-as-topic' ? channel : goal, `[${lens}] POSITION\n${positions[lens]}`, 'position posted');

  const review = await claim(`do=${goal}:review`, 300);
  if (!review) throw new Error(`${lens}: no review became ready`);
  await call({ action: 'read', channel: goal });
  await settle(review, fault === 'review-in-task-thread' ? review : goal,
    `[${lens}] REVIEW\nAccept: S1 and S3 put the failure at start; S2 makes offline mode the headline.\nDispute: nothing the sources contradict.\nFor the consensus: open with the breaking change, offline mode in the same paragraph.`, 'review posted');

  const drafting = await claim(`do=${goal}:draft`, draftWaitSeconds);
  if (drafting) await draft(drafting);

  for (let round = 0; round < 3; round++) {
    const vote = await claim(`do=${goal}:vote:${lens}`, 300);
    if (vote) {
      await call({ action: 'read', channel: goal });
      await settle(vote, fault === 'vote-as-topic' ? channel : goal, fault === 'object'
        ? `[${lens}] OBJECT: "open with the breaking change" — S2 names offline mode as what users asked for, and S1 leaves 37 of 40 installs unaffected.`
        : `[${lens}] RATIFY`, 'vote posted');
      return;
    }
    // The vote still waits on the draft. If nobody took the draft, write it.
    const unclaimed = await claim(`do=${goal}:draft`);
    if (unclaimed) await draft(unclaimed);
  }
  throw new Error(`${lens}: the vote never became ready`);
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

/**
 * Grade one consensus workflow from the board's event store. Other workflows in the same
 * channel are ignored: tasks are found by their `goal` label, and posts are charged only to
 * profiles that held one of this goal's tasks.
 */
export function grade(events: LedgerEvent[], goal: string, expected: readonly string[] = lenses): Verdict {
  const goalId = Number(goal);
  const findings: string[] = [];
  const steps: Step[] = [];
  const objections: Verdict['objections'] = [];
  const posts = new Map(events.filter(event => event.type === 'message.posted').map(event => [event.id, event]));
  const root = posts.get(goalId);
  if (!root || root.payload.re != null) return { complete: false, ratified: false, objections, steps, findings: [`goal: #${goal} is not a topic on this board`] };

  type Task = { id: number; label: string; needs: number[] };
  const tasks: Task[] = events.flatMap(event => {
    const labels = event.type === 'task.created' && event.payload.id !== undefined ? posts.get(event.payload.id)?.payload.labels : undefined;
    return labels?.goal === goal ? [{ id: event.payload.id!, label: labels.do ?? '', needs: (event.payload.needs ?? []).toSorted((a, b) => a - b) }] : [];
  });
  const labelled = (step: string) => tasks.filter(task => task.label === `${goal}:${step}`);
  const one = (step: string): Task | undefined => {
    const found = labelled(step);
    if (found.length !== 1) findings.push(`plan: expected one task labelled do=${goal}:${step}, found ${found.length}`);
    return found[0];
  };
  const needs = (task: Task | undefined, name: string, prerequisites: (Task | undefined)[]) => {
    const want = prerequisites.flatMap(item => item ? [item.id] : []).toSorted((a, b) => a - b);
    if (task && task.needs.join() !== want.join()) findings.push(`plan: ${name} task #${task.id} needs [${task.needs.join()}], expected [${want.join()}]`);
  };
  const positionTasks = expected.map(lens => one(`position:${lens}`));
  const reviewTasks = labelled('review');
  if (reviewTasks.length !== expected.length) findings.push(`plan: expected ${expected.length} tasks labelled do=${goal}:review, found ${reviewTasks.length}`);
  const draftTask = one('draft');
  const voteTasks = expected.map(lens => one(`vote:${lens}`));
  if (tasks.length !== 3 * expected.length + 1) findings.push(`plan: ${tasks.length} tasks labelled goal=${goal}, expected ${3 * expected.length + 1}`);
  for (const task of reviewTasks) needs(task, 'review', positionTasks);
  needs(draftTask, 'draft', reviewTasks);
  voteTasks.forEach((task, index) => needs(task, `vote:${expected[index]}`, [draftTask]));

  // A step is in the record when its holder claimed the task, replied in the goal thread, then completed it.
  const settle = (kind: Step['kind'], name: string, task: Task, lens?: string): Step => {
    const step: Step = { kind, lens, task: task.id };
    steps.push(step);
    const done = events.find(event => event.type === 'task.completed' && event.payload.id === task.id);
    const holder = done?.payload.by?.profile;
    const claimed = done && events.findLast(event => event.type === 'task.claimed' && event.payload.id === task.id && event.id < done.id && event.payload.by?.profile === holder);
    if (!done || !holder || !claimed) { findings.push(`${name}: task #${task.id} was not claimed and completed`); return step; }
    step.holder = holder;
    const during = [...posts.values()].filter(post => post.id > claimed.id && post.id < done.id && post.payload.by?.profile === holder);
    const replies = during.filter(post => post.payload.re === goalId);
    const cited = Number(/^#?(\d+)/.exec(done.payload.result ?? '')?.[1]);
    const reply = replies.find(post => post.id === cited) ?? replies[0];
    if (!reply) {
      const elsewhere = during.map(post => post.payload.re == null ? `#${post.id} as a new topic in ${post.payload.channel}` : `#${post.id} in thread #${post.payload.re}`);
      findings.push(`${name}: no reply in goal thread #${goal} while ${holder} held task #${task.id}${elsewhere.length ? `; it posted ${elsewhere.join(' and ')}` : ''}`);
      return step;
    }
    step.reply = reply.id;
    if (reply.id !== cited) findings.push(`${name}: the completion of task #${task.id} does not start with its reply ID #${reply.id}`);
    return step;
  };
  const text = (step: Step) => step.reply === undefined ? undefined : posts.get(step.reply)!.payload.text ?? '';

  const lensOf = new Map<string, string>();
  expected.forEach((lens, index) => {
    const task = positionTasks[index];
    if (!task) return;
    const { holder } = settle('position', `position:${lens}`, task, lens);
    if (!holder) return;
    if (lensOf.has(holder)) findings.push(`position:${lens}: ${holder} already holds the ${lensOf.get(holder)} lens; each lens is its own session`);
    else lensOf.set(holder, lens);
  });
  const reviewed = new Set<string>();
  for (const task of reviewTasks) {
    const step = settle('review', `review (task #${task.id})`, task);
    if (!step.holder) continue;
    step.lens = lensOf.get(step.holder);
    if (!step.lens) findings.push(`review (task #${task.id}): held by ${step.holder}, which holds no lens`);
    else if (reviewed.has(step.lens)) findings.push(`review (task #${task.id}): the ${step.lens} lens reviewed twice; each lens reviews once`);
    else reviewed.add(step.lens);
  }
  let draft: number | undefined;
  if (draftTask) {
    const step = settle('draft', 'draft', draftTask);
    if (step.holder) {
      step.lens = lensOf.get(step.holder);
      if (!step.lens) findings.push(`draft: held by ${step.holder}, which holds no lens`);
    }
    draft = step.reply;
    if (text(step) !== undefined && !/consensus draft/i.test(text(step)!)) findings.push(`draft: reply #${step.reply} is not marked CONSENSUS DRAFT`);
  }
  expected.forEach((lens, index) => {
    const task = voteTasks[index];
    if (!task) return;
    const step = settle('vote', `vote:${lens}`, task, lens);
    if (step.holder && lensOf.get(step.holder) !== lens) findings.push(`vote:${lens}: cast by ${step.holder}, not the session that holds the ${lens} lens`);
    const word = /\b(RATIFY|OBJECT)\b/.exec(text(step) ?? '')?.[1];
    if (step.reply !== undefined && !word) findings.push(`vote:${lens}: reply #${step.reply} says neither RATIFY nor OBJECT`);
    if (step.reply !== undefined && word === 'OBJECT') objections.push({ lens, reply: step.reply });
  });
  for (const step of steps) {
    if (step.lens && text(step) !== undefined && !text(step)!.toLowerCase().includes(step.lens)) findings.push(`${step.kind}${step.kind === 'review' ? '' : `:${step.lens}`}: reply #${step.reply} is not signed with the ${step.lens} lens`);
  }

  // Whatever a participant posted outside the goal thread is a topic no other participant reads.
  const taskIds = new Set(tasks.map(task => task.id));
  const participants = new Set(events.flatMap(event => event.type === 'task.claimed' && taskIds.has(event.payload.id!) && event.payload.by ? [event.payload.by.profile] : []));
  for (const post of posts.values()) {
    const author = post.payload.by?.profile;
    if (post.id <= goalId || !author || !participants.has(author) || post.payload.re === goalId) continue;
    findings.push(`stray: #${post.id} by ${author} is ${post.payload.re == null ? `a new topic in ${post.payload.channel}` : `a reply in thread #${post.payload.re}`}, not a reply in goal thread #${goal}`);
  }

  const complete = findings.length === 0;
  return { complete, ratified: complete && objections.length === 0, draft, objections, findings, steps };
}

/**
 * Step 5 of "Launch": close in the goal thread. An incomplete record gets no closing post:
 * a lens is missing from it, and the findings go to the operator instead.
 */
export async function close(call: Call, goal: string, verdict: Verdict): Promise<string | undefined> {
  if (!verdict.complete) return undefined;
  const text = verdict.ratified
    ? `CLOSED: consensus draft #${verdict.draft} is ratified by every lens.`
    : `NOT CLOSED: dissent recorded from ${verdict.objections.map(({ lens, reply }) => `${lens} (#${reply})`).join(', ')} against draft #${verdict.draft}.`;
  await call({ action: 'post', channel: goal, text });
  return text;
}
