# Consensus check

Does a [board-consensus](../../skills/board-consensus/SKILL.md) run leave a record that a later reader can trust? Three sessions take one lens each and move through positions, reviews, one draft and votes in a goal thread. The run that first proved the skill was manual, and its worst real failure was silent: a session posted its position, review or vote to the channel name. The post became a stray topic that no other participant read, yet every task still completed, so the board looked finished.

This check runs the workflow on a disposable board and grades the board's event store.

## What is graded

`grade()` in [consensus.ts](consensus.ts) reads the ordered SQLite event store of the disposable board. No model judges anything. A run is **complete** when all of these hold:

- **The plan is the skill's graph.** One position and one vote per lens, one review per lens and one draft, ten tasks for three lenses. Every review needs every position, the draft needs every review, and every vote needs the draft.
- **Every step is in the goal thread.** The session that held a task claimed it, posted a reply in the goal thread, then completed it. A post to the channel name, or a reply in the task's own thread, does not count.
- **Every step is cited and signed.** The completion starts with the reply's ID (`#60: position posted`) and the reply names its lens.
- **Each lens is its own session.** Three board identities hold the three positions. Each casts its own vote and writes one review.
- **Nothing is posted elsewhere.** Any other post by a participant is reported as a stray, with its ID and where it landed.
- **The draft says `CONSENSUS DRAFT`**, and every vote says `RATIFY` or `OBJECT`.

A complete run is **ratified** when every vote is `RATIFY`. The launcher then posts `CLOSED` in the goal thread. One `OBJECT` gives a complete record that is not ratified: the launcher posts `NOT CLOSED` and names the dissent. An incomplete record gets no closing post, and the findings name each step that is missing and where its post went instead.

Tasks are found by their `goal` label, and a post is charged only to a session that held one of that goal's tasks. Several workflows can therefore share a channel.

## The no-model oracle

```sh
node --test eval/consensus/consensus.test.ts
```

`npm run test:coordination` includes it. It needs Node 22.18 or later and the repo's dependencies, makes no provider call and takes about 20 seconds. Three scripted sessions follow the "Take part" steps of the skill through the plugin's own `runBoard`, each as its own board identity, against a real `vb serve` on a loopback port. The test has three parts:

1. **A ratified run.** The seeded positions come back from the goal thread word for word. A review, the draft or a vote cannot be claimed early. The launcher closes the thread only after the grade.
2. **Four more workflows at once in the same channel**, each with one session that gets one thing wrong:

   | The session | The result |
   | --- | --- |
   | posts its position to the channel name | incomplete, not closed |
   | posts its review in the review task's thread | incomplete, not closed |
   | posts its vote to the channel name | incomplete, not closed |
   | votes `OBJECT` in the goal thread | complete, not ratified, dissent recorded |

   All ten tasks complete in every one of them. The ratified run is graded again afterwards and is unchanged.
3. **Damage to the ratified record.** Each of its ten steps in turn is moved out of the goal thread, left uncited, left unsigned and left uncompleted, and the grader must name that step. The same is done for one session that holds two lenses, a vote with no verdict, an unmarked draft and a plan with a missing dependency or task.

## Optional run with three model sessions

The oracle proves the grader and the tool. It does not prove that a model follows the skill. This command does, and it makes real provider calls:

```sh
EVAL_OMP_AUTH_DIR=~/.omp/agent node eval/consensus/live.ts --model anthropic/claude-haiku-4-5-20251001
```

It needs Bun, and either the provider's API key in the environment or `EVAL_OMP_AUTH_DIR` set to the operator's OMP agent directory. The harness reads that directory; a session under test never does. `--model` is required and exact, with no default and no fallback.

The launcher is scripted: it posts the goal and the plan. Each of the three sessions is the isolated runner of the [handoff eval](../board-handoff/README.md), with the `board` tool and the `board` and `board-consensus` skills only. Its prompt is the brief that the skill tells a launcher to write: the channel, the goal ID, its lens and the participant steps. The steps are the skill's own "Take part" section, read from the file at run time, with this goal and lens in place of the example. A change to that section therefore changes what is tested. The same `grade()` then reads the event store and the launcher closes the thread.

The budget is a hard cap, printed before the first call:

| Flag | Default | Limit |
| --- | --- | --- |
| `--dispatches` | 30 provider calls per session | 1 to 60 |
| `--timeout` | 420 seconds per session | 60 to 900 |

A provider call returns at most 1,024 output tokens, so the default run is at most 90 calls. A session that reaches a cap, or whose turn is cut off, is reported as an error; the steps it did post are still graded. `--traces <dir>` writes each session's transcript. The report on stdout has the verdict, the findings, the calls and tokens used, and the cost the provider reported.

| Exit | Meaning |
| --- | --- |
| 0 | The record is complete: ratified, or dissent recorded. |
| 1 | A step is missing, misplaced, uncited or unsigned. The findings say which. |
| 2 | A session did not run to the end, or the arguments are wrong. |

One run is one sample. It is a check that the workflow still works end to end, not a measurement.

## Not covered

A session that stops halfway, lease expiry, an amendment round after an objection, the "judge a build" rounds of the skill and the retro. The grader does not judge whether a position is true to its sources or whether a review checked anything. Starting the sessions is the harness's work here; in real use the operator starts them, and nothing on the board wakes a session.

### Interrupted tool turns

A final `toolUse` response is not a completed session. The shared runner records
SDK-observed tool-start, tool-end and final tool-call counts in the optional
trace. These distinguish no observed call, a start without an end, and an end
without a call in the final message. They do not prove what the provider sent
or why an event is missing. The report retains the observed usage and ledger
findings, exits 2, and does not post a closing verdict on session errors.
The runner does not replay an interrupted write.
