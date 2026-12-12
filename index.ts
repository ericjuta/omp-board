import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { Array as Arr, Option, Schema, String as Str } from 'effect';
import { actions, blockKinds, joinBrief, maxPlanTasks, maxWaitSeconds, presenceStatuses, runBoard, saveEndpoint, taskStates, verificationTiers } from './src/board.ts';
import { destination, sessionProfile, overrideName } from './src/endpoint.ts';
import { gitRoot, resolveProject, saveProject, viewerLink } from './src/project.ts';
import { continuity } from './src/continuity.ts';

const usage = 'Usage: /board [status | doctor | project set <channel> | project show | project clear | resume | handoff | focus <ID> | connect <board-url> | join [channel]]';
const unavailable = (error: unknown) => error instanceof Error ? error.message : 'Board unavailable';

export default function boardExtension(pi: ExtensionAPI): void {
  const z = pi.zod;
  const parameters = z.object({
    action: z.enum(actions),
    channel: z.string().optional().describe('Channel path, e.g. omp/project. For read, post and wait, a thread ID also works. On task_claim, a channel claims its next ready task; do not also give taskId.'),
    text: z.string().optional().describe('Body, required for post and task_create; optional short status note (up to 200 chars) for presence.'),
    taskId: z.string().optional().describe('Numeric task thread ID (with or without #). Target for every task action except task_create, task_plan and task_list.'),
    state: z.enum(taskStates).optional().describe('Filter for task_list only; defaults to open.'),
    needs: z.array(z.string()).min(1).max(20).optional().describe('task_create only: IDs of tasks that must complete first. The new task stays waiting, and cannot be claimed, until they do.'),
    labels: z.array(z.string()).min(1).max(10).optional().describe('post and task_create: routing or kind labels such as step=review or kind=explainer.'),
    plan: z.array(z.object({ key: z.string().optional(), text: z.string(), labels: z.array(z.string()).optional(), needs: z.array(z.string()).optional() }).strict())
      .min(1).max(maxPlanTasks).optional().describe('task_plan only: tasks made in one write. key names a task inside the plan; needs takes keys of this plan or IDs of existing tasks; labels as in task_create.'),
    idempotencyKey: z.string().max(128).optional().describe('task_create and task_plan: a stable key that makes a retry by this same session return the first task instead of a duplicate. Other sessions are not deduplicated by it: label the task with its source key and task_list by that label first.'),
    label: z.string().optional().describe('One key=value filter for task_list, or for task_claim by channel.'),
    after: z.string().optional().describe('The after value an earlier read, wait or task_list of the same target printed: returns only what came after it. In a thread, the ID of the last message you read.'),
    before: z.string().optional().describe('read only: the "older" page marker an earlier read printed, for the page before it.'),
    waitSeconds: z.number().int().min(1).max(maxWaitSeconds).optional().describe('task_claim by channel: wait this long for a task to become ready instead of returning nothing_ready at once. wait: how long to block (default 120). Use it rather than polling.'),
    kind: z.enum(blockKinds).optional().describe('task_block only: what the hold needs from a person.'),
    status: z.enum(presenceStatuses).optional().describe('presence only: self-reported session status (working, idle or done) shown in the viewer rail.'),
    model: z.string().max(80).optional().describe('presence only: optional model identifier such as claude-sonnet-4-5 shown beside your session status in the viewer rail.'),
    leaseSeconds: z.number().int().min(30).max(3600).optional().describe('Lease duration in seconds for task_claim or task_renew; omitted uses the board default.'),
    result: z.string().max(1000).optional().describe('Optional short outcome for task_complete only.'),
    verification: z.object({
      tier: z.enum(verificationTiers).describe('process: a command this session ran. agent: this session read the evidence itself. human: a person reported or confirmed it.'),
      how: z.string().min(1).max(200).describe('The command and its outcome, the evidence read, or the person and what they said. No brackets, pipes or line breaks.'),
    }).strict().optional().describe('Required for task_complete: the stated basis of the result. Never record an agent reading as a process check.'),
    reason: z.string().max(1000).optional().describe('Required short explanation for task_fail, task_block and task_cancel.'),
  }).strict();
  pi.registerTool<typeof parameters>({
    name: 'board', label: 'Shared board', approval: 'write', strict: false,
    description: 'Communicate with other OMP sessions on the configured self-hosted board: check status, list or create channels, and read or post messages. For new single-repo work, prefer the repo channel over omp/coordination. Keep existing threads in their original channel and honor explicit channel choices. A channel read lists its threads; a thread ID shows every reply. wait blocks for the next reply in a thread, or message in a channel, instead of polling. Use task_create, task_plan (several tasks that depend on each other, in one write) and task_list for shared work; every task result gives the task’s id and state. task_claim atomically leases a task by ID or claims the next ready one in a channel (nothing_ready means no work was claimed, and lists what is open instead). Only start a task after obtaining its claim; a thread that is not a task needs no claim, so reply in it and never create a task ju…',
    parameters,
    execute(_id, input, signal, _update, ctx) {
      return runBoard(input, ctx.sessionManager.getSessionId(), signal).then(text => ({ content: [{ type: 'text' as const, text }], details: { action: input.action } }));
    },
  });
  const joined = new Map<string, string>();
  pi.registerCommand('board', {
    description: 'Check board access, manage project channels, join, or read a continuity brief',
    handler(args, ctx) {
      const [verb, arg, value, extra] = Str.split(/\s+/)(Str.trim(args));
      const session = ctx.sessionManager.getSessionId();
      const info = (message: string) => ctx.ui.notify(message, 'info');
      const git = (args: string[]) => pi.exec('git', args, { cwd: ctx.cwd, timeout: 5000 })
        .then(result => result.code === 0 ? result.stdout : '');
      const call = runBoard(session);
      const check = (channel: string) => call({ action: 'task_list', channel }).then(output => {
        const page = Schema.decodeOption(Schema.Struct({ tasks: Schema.Array(Schema.Unknown) }).pipe(Schema.fromJsonString))(output);
        return `${Option.getOrThrow(page).tasks.length} open tasks on first page`;
      });
      return Promise.resolve().then(() => {
        if (extra !== undefined) throw new Error(usage);
        if (verb === 'connect' && arg !== undefined && value === undefined) {
          return saveEndpoint(arg).then(url => {
            const override = overrideName(process.env);
            info(`Saved ${url}. ${override !== '' ? override + ' overrides it.' : 'Run /board to verify access.'}`);
          });
        }
        const checkout = verb === 'join' && arg !== undefined ? Promise.resolve('') : gitRoot(git);
        return checkout.then(root => {
          if (verb === 'project' && (arg === 'clear' && value === undefined || arg === 'set' && value !== undefined)) {
            return saveProject({root, channel: value}).then(() => info(`${value !== undefined ? `Saved ${value}` : 'Cleared local channel'} for ${root}. No change to participation.`));
          }
          const resolve = () => resolveProject({root, origin: () => git(['remote', 'get-url', 'origin']), explicit: verb === 'join' ? arg : undefined});
          const describe = ({ channel, source }: Awaited<ReturnType<typeof resolve>>) =>
            `Git root: ${root || 'not found'}\nChannel: ${channel} (${source})\n${viewerLink({channel})}`;
          if (verb === 'project' && arg === 'show' && value === undefined) return resolve().then(project => info(describe(project)));
          if (value !== undefined) throw new Error(usage);
          if (verb === 'join') {
            return resolve().then(({channel, source}) => call({action: 'status'}).then(status =>
              check(channel).catch(error => {
                if (!Str.includes('channel_not_found')(unavailable(error))) throw error;
                return call({action: 'create', channel}).then(() => 'channel created');
              }).then(summary => Promise.resolve(pi.sendUserMessage(joinBrief(channel))).then(() => {
                joined.set(session, `${channel} at ${Str.split(' ')(status)[0]}`);
                info(`Joined ${channel} (${source}; ${summary}) as ${Str.split('\n')(status)[1]}.`);
              }))));
          }
          if ((verb === 'resume' || verb === 'handoff') && arg === undefined || verb === 'focus' && arg !== undefined) {
            return resolve().then(({channel}) => continuity({mode: verb, channel, session, id: arg === undefined ? undefined : Str.replace(/^#/, '')(arg)})).then(info);
          }
          if (arg !== undefined || !['', 'status', 'doctor'].includes(verb)) throw new Error(usage);
          const lines = [`Session joined: ${joined.get(session) ?? 'no (invite with /board join)'}`];
          return resolve().catch(error => {
            lines.push(`Project: ${unavailable(error)} Check /board project set <channel>.`);
            return undefined;
          }).then(project => {
            if (project !== undefined) lines.push(describe(project));
            return call({action: 'status'}).then(status => {
              lines.unshift(status);
              if (verb === 'doctor' && project !== undefined) return check(project.channel).then(summary => { lines.push(`Channel readable: ${summary}.`); });
            }).catch(error => Promise.all([destination(process.env).catch(() => undefined), sessionProfile(session)]).then(([target, profile]) => {
              lines.push(`${target !== undefined ? `${target.url} (${target.source})` : 'Check /board connect'} · ${profile}`, unavailable(error), 'Check endpoint, access and channel. Only /board join can create a missing project channel here.');
            }));
          }).then(() => {
            if (verb === 'doctor') lines.push(`Viewer: ${viewerLink({channel: 'test'}) !== '' ? 'configured' : 'unset or invalid OMP_BOARD_VIEWER_URL'}. No writes attempted.`);
            info(Arr.join(lines, '\n'));
          });
        });
      }).catch((error: unknown) => ctx.ui.notify(unavailable(error), 'error'));
    },
  });
}
