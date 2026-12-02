import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from '@effect/vitest';
import { brief, close, faults, grade, launch, lenses, participant, positions, workspace } from './consensus.ts';
import type { Fault, LedgerEvent, Lens, Verdict, Workspace } from './consensus.ts';

// One disposable board for the file, and one channel: every workflow below shares it,
// so the goal-ID labels are all that keeps their tasks apart.
const channel = 'omp/consensus';
let board: Workspace;
beforeAll(async () => { board = await workspace(); });
afterAll(() => board.stop());

/** Launch one workflow and run its three scripted sessions at once, as separate board identities. */
async function run(name: string, wrong?: { lens: Lens; fault: Fault }) {
  const launcher = board.as(`${name}:launcher`);
  const goal = await launch(launcher, channel);
  const sessions = () => Promise.all(lenses.map(lens =>
    participant(board.as(`${name}:${lens}`), channel, goal, lens, wrong?.lens === lens ? wrong.fault : undefined, 2)));
  return { goal, launcher, sessions };
}
const thread = (events: LedgerEvent[], goal: string) =>
  events.filter(event => event.type === 'message.posted' && event.payload.re === Number(goal));

let ratified: { goal: string; events: LedgerEvent[]; verdict: Verdict };

test('three sessions ratify in the goal thread, and only then does the launcher close it', { timeout: 120_000 }, async () => {
  const { goal, launcher, sessions } = await run('agreed');

  // A model session's brief is the skill's own participant steps, for this goal and lens.
  const steps = brief(channel, goal, 'operator');
  for (const part of [`do=${goal}:position:operator`, `do=${goal}:review`, `do=${goal}:vote:operator`, `"channel":"${goal}"`]) assert(steps.includes(part), part);
  assert(!/\b35\b|<lens>/.test(steps), 'the skill\'s example goal and lens placeholder are filled in');
  assert.match(steps, /while still holding that same claim/i);
  assert.match(steps, /do not release between posting and completing/i);

  // The graph does the sequencing: nobody reviews, drafts or votes early.
  const early = board.as('agreed:early');
  for (const step of ['review', 'draft', 'vote:operator']) {
    const answer = JSON.parse(await early({ action: 'task_claim', channel, label: `do=${goal}:${step}` }));
    assert.equal(answer.outcome, 'nothing_ready', `${step} must wait for what it needs`);
    assert(answer.open.length > 0 && answer.open.every((task: { state: string }) => task.state === 'waiting'));
  }

  await sessions();
  const events = board.ledger();
  const verdict = grade(events, goal);
  assert.deepEqual(verdict.findings, []);
  assert(verdict.complete && verdict.ratified);
  assert.deepEqual(verdict.steps.map(step => step.kind), ['position', 'position', 'position', 'review', 'review', 'review', 'draft', 'vote', 'vote', 'vote']);
  assert.equal(new Set(verdict.steps.map(step => step.holder)).size, lenses.length, 'three sessions, three board identities');
  assert.deepEqual(verdict.steps.filter(step => step.kind === 'review').map(step => step.lens).toSorted(), lenses.toSorted());

  // The seeded positions come back from the goal thread, word for word, and nothing was posted beside it.
  const replies = thread(events, goal).map(event => event.payload.text);
  for (const lens of lenses) assert(replies.includes(`[${lens}] POSITION\n${positions[lens]}`), `${lens} position is a reply in the goal thread`);
  assert.equal(replies.length, verdict.steps.length);

  assert.equal(await close(launcher, goal, verdict), `CLOSED: consensus draft #${verdict.draft} is ratified by every lens.`);
  const closed = board.ledger();
  assert.equal(thread(closed, goal).at(-1)?.payload.text?.startsWith('CLOSED'), true);
  assert.deepEqual(grade(closed, goal), verdict, 'the launcher closing is not a participant posting');
  ratified = { goal, events, verdict };
});

test('a session that posts outside the goal thread leaves its lens out of the record; the launcher does not close', { timeout: 120_000 }, async () => {
  const expected: Record<Fault, { lens: Lens; findings: RegExp[] }> = {
    'position-as-topic': { lens: 'maintainer', findings: [/^position:maintainer: no reply in goal thread #\d+ while omp-[0-9a-f]{16} held task #\d+; it posted #\d+ as a new topic in omp\/consensus$/, /^stray: #\d+ by omp-[0-9a-f]{16} is a new topic in omp\/consensus, not a reply in goal thread #\d+$/] },
    'review-in-task-thread': { lens: 'operator', findings: [/^review \(task #\d+\): no reply in goal thread #\d+ .*; it posted #\d+ in thread #\d+$/, /^stray: #\d+ by omp-[0-9a-f]{16} is a reply in thread #\d+, not a reply in goal thread #\d+$/] },
    'vote-as-topic': { lens: 'newcomer', findings: [/^vote:newcomer: no reply in goal thread #\d+ .*; it posted #\d+ as a new topic in omp\/consensus$/, /^stray: #\d+ by omp-[0-9a-f]{16} is a new topic in omp\/consensus, not a reply in goal thread #\d+$/] },
    object: { lens: 'newcomer', findings: [] },
  };
  // All four workflows run at once in the channel the ratified one used.
  const runs = await Promise.all(faults.map(async fault => {
    const workflow = await run(fault, { lens: expected[fault].lens, fault });
    await workflow.sessions();
    return { fault, ...workflow };
  }));
  const events = board.ledger();
  for (const { fault, goal, launcher } of runs) {
    const verdict = grade(events, goal);
    const { findings } = expected[fault];
    assert.equal(verdict.findings.length, findings.length, `${fault}: ${verdict.findings.join(' | ')}`);
    findings.forEach((pattern, index) => assert.match(verdict.findings[index], pattern, fault));
    assert.equal(verdict.ratified, false, fault);
    // Every task of the workflow completed all the same: the board alone cannot tell this run from a good one.
    assert.equal(events.filter(event => event.type === 'task.completed' && verdict.steps.some(step => step.task === event.payload.id)).length, 10, fault);

    const closing = await close(launcher, goal, verdict);
    if (fault === 'object') {
      assert.equal(verdict.complete, true, 'an objection is a complete record');
      assert.deepEqual(verdict.objections.map(({ lens }) => lens), ['newcomer']);
      assert.match(closing ?? '', /^NOT CLOSED: dissent recorded from newcomer \(#\d+\) against draft #\d+\.$/);
    } else {
      assert.equal(verdict.complete, false, fault);
      assert.equal(closing, undefined, 'an incomplete record gets no closing post');
    }
  }
  const final = board.ledger();
  assert.equal(thread(final, runs[0].goal).some(event => /CLOSED/.test(event.payload.text ?? '')), false);
  assert.deepEqual(grade(final, ratified.goal), ratified.verdict, 'strays of other workflows in the channel are not charged to this one');
});

test('the grader names the step for every way a ratified record can be damaged', () => {
  const { goal, events, verdict } = ratified;
  const damaged = (change: (event: LedgerEvent) => LedgerEvent) => grade(events.map(event => change(structuredClone(event))), goal);
  const edit = (id: number | undefined, payload: Partial<LedgerEvent['payload']>) =>
    damaged(event => event.id === id ? { ...event, payload: { ...event.payload, ...payload } } : event);
  const name = (step: Verdict['steps'][number]) => step.kind === 'review' ? `review (task #${step.task})` : step.kind === 'draft' ? 'draft' : `${step.kind}:${step.lens}`;
  const starts = (result: Verdict, prefix: string) => result.findings.some(finding => finding.startsWith(prefix));
  const completion = (task: number) => events.find(event => event.type === 'task.completed' && event.payload.id === task)!;

  for (const step of verdict.steps) {
    for (const re of [null, step.task]) {
      const moved = edit(step.reply, { re });
      assert(!moved.complete && !moved.ratified && starts(moved, `${name(step)}: no reply in goal thread`) && starts(moved, `stray: #${step.reply} `), `${name(step)} moved to ${re ?? 'a new topic'}`);
    }
    const uncited = edit(completion(step.task).id, { result: 'done' });
    assert(!uncited.complete && starts(uncited, `${name(step)}: the completion of task #${step.task} does not start with its reply ID`), `${name(step)} uncited`);
    const unsigned = edit(step.reply, { text: step.kind === 'vote' ? 'RATIFY' : 'CONSENSUS DRAFT, unsigned' });
    assert(!unsigned.complete && unsigned.findings.some(finding => finding.includes(`reply #${step.reply} is not signed`)), `${name(step)} unsigned`);
    const open = damaged(event => event.type === 'task.completed' && event.payload.id === step.task ? { ...event, type: 'task.released' } : event);
    assert(starts(open, `${name(step)}: task #${step.task} was not claimed and completed`), `${name(step)} left open`);
  }

  const [operator, maintainer] = verdict.steps;
  const impersonated = damaged(event => {
    const { by } = event.payload;
    if (by && by.profile === maintainer.holder) by.profile = operator.holder!;
    return event;
  });
  assert(starts(impersonated, 'position:maintainer: ') && impersonated.findings.some(finding => finding.includes('already holds the operator lens')));

  const vote = verdict.steps.at(-1)!;
  const dissent = edit(vote.reply, { text: `[${vote.lens}] OBJECT: the sources contradict sentence 2.` });
  assert.deepEqual([dissent.complete, dissent.ratified, dissent.objections], [true, false, [{ lens: vote.lens, reply: vote.reply }]]);
  assert(starts(edit(vote.reply, { text: `[${vote.lens}] fine by me` }), `vote:${vote.lens}: reply #${vote.reply} says neither RATIFY nor OBJECT`));
  assert(starts(edit(verdict.draft, { text: `[${verdict.steps[6].lens}] my summary` }), `draft: reply #${verdict.draft} is not marked CONSENSUS DRAFT`));

  const draftTask = verdict.steps[6].task;
  const unordered = damaged(event => event.type === 'task.created' && event.payload.id === vote.task ? { ...event, payload: { ...event.payload, needs: [] } } : event);
  assert(starts(unordered, `plan: vote:${vote.lens} task #${vote.task} needs [], expected [${draftTask}]`));
  const missing = damaged(event => event.id === vote.task ? { ...event, payload: { ...event.payload, labels: {} } } : event);
  assert(starts(missing, `plan: expected one task labelled do=${goal}:vote:${vote.lens}, found 0`));
  assert.deepEqual(grade(events, String(vote.reply)).findings, [`goal: #${vote.reply} is not a topic on this board`]);
});
