import { turnFailure, type TurnBoundary } from './turn-health.ts';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseFrontmatter } from '@oh-my-pi/pi-utils';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import boardExtension from '../../../index.ts';
import * as z from '@oh-my-pi/omptype/zod';
import type { AssistantMessage } from '@oh-my-pi/pi-ai';
import type { AgentEvent } from '@oh-my-pi/pi-agent-core';
import { Settings } from '@oh-my-pi/pi-coding-agent';
import { ModelRegistry } from '@oh-my-pi/pi-coding-agent/config/model-registry';
import { createAgentSession, discoverAuthStorage } from '@oh-my-pi/pi-coding-agent/sdk';
import { SessionManager } from '@oh-my-pi/pi-coding-agent/session/session-manager';
import { command, sessionProfile, type BoardInput } from '../../../src/board.ts';

/** Trusted fixture capability, bound by the caller to exactly one disposable board.
 * Do not pass the production board adapter (it resolves its destination from ambient config).
 * Return only model-visible board data; honor cancellation for in-flight operations.
 */
export interface DisposableBoard {
  execute(input: BoardInput, sessionId: string, signal?: AbortSignal): Promise<string>;
}

export interface SessionInput {
  board: DisposableBoard;
  prompt: string;
  /** Exact provider/model selector, not a role or fuzzy alias. */
  model?: string;
  timeoutMs?: number;
  /** Provider dispatches allowed before the session is stopped as an infrastructure error. */
  maxDispatches?: number;
  /** Bundled skills the session may read; `board` is always among them. */
  skills?: readonly SkillName[];
}

type ToolEvent = Extract<AgentEvent, { type: 'tool_execution_start' | 'tool_execution_end' }>;
type Usage = AssistantMessage['usage'];
export interface SessionResult {
  requestedModel: string;
  /** Final response's reported upstream model when available, otherwise OMP's model ID. */
  servedModel: { provider: string; id: string };
  usage: Usage;
  turns: Array<{ servedModel: SessionResult['servedModel']; usage: Usage; stopReason: AssistantMessage['stopReason'] }>;
  infrastructureError?: string;
  toolEvents: ToolEvent[];
  finalOutput: string;
  speaker: string;
  trace: Array<Record<string, unknown>>;
}

export class SessionInfrastructureError extends Error {
  override name = 'SessionInfrastructureError';
}

// Known tool-capable pilot options, in preference order; other providers require
// an explicit selector rather than dispatching to an arbitrary local endpoint.
const pilots = [
  'openai/gpt-5-mini', 'anthropic/claude-haiku-4-5-20251001',
  'anthropic/claude-haiku-4-5', 'openai-codex/gpt-5.3-codex',
  'google/gemini-2.5-flash',
];

async function resolvePilot(selector?: string) {
  const choices = selector === undefined ? pilots : [selector];
  if (choices.some(value => !/^[a-z0-9][a-z0-9-]*\/.+$/i.test(value))) {
    throw new SessionInfrastructureError('Specify an exact provider/model selector.');
  }
  try {
    // Read OMP's operator auth configuration without exposing it to the eval
    // session. No credential export, model refresh, or inference probe.
    const settings = await Settings.loadReadOnly({ cwd: '/' });
    const authStorage = await discoverAuthStorage(process.env.EVAL_OMP_AUTH_DIR, { settings, cwd: '/' });
    const registry = new ModelRegistry(authStorage, undefined, { settings, ignoreLocalModelConfig: true });
    const candidates = new Set(choices.map(value => value.slice(0, value.indexOf('/'))));
    const available = registry.getAvailableForProviders(candidates);
    for (const choice of choices) {
      const model = available.find(item => `${item.provider}/${item.id}` === choice);
      if (model) return { authStorage, registry, model };
    }
  } catch {
    throw new SessionInfrastructureError('OMP provider auth/catalog discovery failed. Check operator auth or broker configuration.');
  }
  throw new SessionInfrastructureError('No eligible pilot model found. Configure OMP provider auth or specify an available provider/model.');
}

/** Catalog/auth preflight only. A candidate is not proof of quota or serving access. */
export async function discoverPilotModel(selector?: string): Promise<string> {
  const { model } = await resolvePilot(selector);
  return `${model.provider}/${model.id}`;
}

const bundledSkills = ['board', 'omp-board', 'configure-factory-board', 'board-consensus'] as const;
type SkillName = typeof bundledSkills[number];
const skillNames: readonly SkillName[] = ['board', 'omp-board', 'configure-factory-board'];
const readParams = z.object({ path: z.string().describe('An exact skill:// URI from the system prompt') }).strict();

// Capture the real plugin tool without registering commands/hooks or permitting
// discovery. In particular, the model cannot invoke /board connect.
function nativeBoardTool() {
  type Definition = Parameters<ExtensionAPI['registerTool']>[0];
  let definition: Definition | undefined;
  boardExtension({ zod: z, registerTool: (tool: Definition) => { definition = tool; }, registerCommand() {} } as unknown as ExtensionAPI);
  if (!definition || definition.name !== 'board') throw new SessionInfrastructureError('Native board tool registration failed.');
  return definition;
}

const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });

/** Run with Bun from this checkout. Makes real provider calls; invoke only with an approved budget. */
export async function runSession(input: SessionInput): Promise<SessionResult> {
  return (await invokeSession(input, false))!;
}

async function invokeSession({ board, prompt, model: selector, timeoutMs = 85_000, maxDispatches = 10, skills: names = skillNames }: SessionInput, preflight: boolean) {
  if (!board || typeof board.execute !== 'function') throw new TypeError('A disposable board capability is required.');
  if (!prompt?.trim()) throw new TypeError('A nonblank prompt is required.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('Invalid timeoutMs.');
  const executeBoard = board.execute.bind(board);
  const { authStorage, registry, model } = await resolvePilot(selector);
  const native = nativeBoardTool();
  const skills = [...new Set<SkillName>(['board', ...names])].map(name => {
    const text = readFileSync(new URL(`../../../skills/${name}/SKILL.md`, import.meta.url), 'utf8');
    const { frontmatter, body } = parseFrontmatter(text);
    if (frontmatter.name !== name || typeof frontmatter.description !== "string") throw new Error(`Invalid skill metadata: ${name}`);
    return { uri: `skill://${name}`, description: frontmatter.description, body };
  });
  const skillBodies = new Map(skills.map(skill => [skill.uri, skill.body]));
  const sessionManager = SessionManager.inMemory(process.cwd());
  const sessionId = sessionManager.getSessionId();
  let dispatches = 0;
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    settings: Settings.isolated({
      'retry.enabled': false, 'compaction.enabled': false, 'compaction.midTurnEnabled': false,
      'providers.cacheRetention': 'none', 'telemetry.otlpExportEnabled': false,
      'memory.backend': 'off', 'autolearn.enabled': false, includeWorkspaceTree: false,
    }),
    authStorage, modelRegistry: registry, model: { ...model, maxTokens: Math.min(model.maxTokens ?? 1024, 1024) },
    sessionManager,
    agentId: `board-eval-${sessionId}`,
    bindProcessState: false,
    disableModelFallback: true, disableServerSideFallback: true,
    assertDispatchModel(dispatched) {
      if (preflight || ++dispatches > maxDispatches) {
        throw new SessionInfrastructureError('Provider dispatch limit reached.');
      }
      if (dispatched.provider !== model.provider || dispatched.id !== model.id) {
        throw new SessionInfrastructureError('OMP tried to dispatch an unapproved model.');
      }
    },
    autoTitle: false, cacheWarming: 'off', thinkingLevel: 'off', deferHintCompression: true,
    disableExtensionDiscovery: true, enableMCP: false, enableLsp: false, enableIrc: false,
    skipPythonPreflight: true, hasUI: false, autoApprove: true,
    noContextFiles: true, contextFiles: [], rules: [], skills: [], promptTemplates: [], slashCommands: [],
    toolNames: ['read', 'board'], restrictToolNames: true, allowRestrictedCustomTools: true,
    systemPrompt: ['Available skills (read by exact URI):\n' +
      skills.map(({ uri, description }) => `${uri} — ${description}`).join('\n')],
    customTools: [
      {
        name: 'read', label: 'Read skill', description: 'Read an allowlisted skill:// URI. No filesystem or network access.',
        parameters: readParams, approval: 'read', loadMode: 'essential', readsSkillUris: true,
        async execute(_id: string, { path }: { path: string }) {
          const body = skillBodies.get(path);
          if (body === undefined) throw new Error('Only the listed skill:// URIs are available.');
          return result(body);
        },
      },
      {
        ...native, loadMode: 'essential',
        async execute(_id: string, params: unknown, _update: unknown, _ctx: unknown, signal?: AbortSignal) {
          const input = params as BoardInput;
          signal?.throwIfAborted();
          command(input); // Reuse native action, channel and message validation; never execute the CLI.
          try {
            return result((await executeBoard(input, sessionId, signal)).slice(0, 8_000));
          } catch {
            throw new Error(input.action === 'post' ? 'Board post failed; read before retrying.' : 'Disposable board operation failed.');
          }
        },
      },
    ],
  });

  const toolEvents: ToolEvent[] = [];
  const responses: AssistantMessage[] = [];
  const trace: Array<Record<string, unknown>> = [];
  const args = new Map<string, unknown>();
  const visible = (content: Array<{ type: string; text?: string }> = []) =>
    content.filter(block => block.type === 'text').map(block => block.text).join('\n');
  let streamedToolStarts = 0;
  let streamedToolEnds = 0;
  let boundary: TurnBoundary | undefined;
  const unsubscribe = session.agent.subscribe(event => {
    if (event.type === 'message_start' && event.message.role === 'assistant') {
      streamedToolStarts = streamedToolEnds = 0;
    } else if (event.type === 'message_update') {
      if (event.assistantMessageEvent.type === 'toolcall_start') streamedToolStarts++;
      if (event.assistantMessageEvent.type === 'toolcall_end') streamedToolEnds++;
    }
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
      toolEvents.push(structuredClone(event));
      if (event.type === 'tool_execution_start') args.set(event.toolCallId, structuredClone(event.args));
      else trace.push({ role: 'tool', name: event.toolName, content: visible(event.result?.content),
        toolCallId: event.toolCallId, args: args.get(event.toolCallId), isError: !!event.isError });
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      responses.push(event.message);
      boundary = { stopReason: event.message.stopReason, streamedToolStarts, streamedToolEnds,
        finalToolCalls: event.message.content.filter(block => block.type === 'toolCall').length };
      trace.push({ role: 'assistant', content: visible(event.message.content as Array<{ type: string; text?: string }>),
        toolCalls: event.message.content.filter(block => block.type === 'toolCall'), boundary });
    }
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; session.agent.abort(); }, timeoutMs);
  try {
    if (session.getActiveToolNames().sort().join(',') !== 'board,read' ||
        session.agent.state.tools.map(tool => tool.name).sort().join(',') !== 'board,read') {
      throw new SessionInfrastructureError('OMP did not install the exact tool allowlist.');
    }
    if (preflight) {
      const tool = (name: string) => session.agent.state.tools.find(item => item.name === name)!;
      const signal = AbortSignal.timeout(15_000);
      const read = tool('read');
      const skill = await read.execute('preflight-skill', { path: 'skill://board' }, signal);
      if (visible(skill.content) !== skillBodies.get('skill://board')) {
        throw new SessionInfrastructureError('The restricted skill read failed.');
      }
      const denied = await read.execute('preflight-deny', { path: 'skill://board/../../README.md' }, signal)
        .then(() => false, () => true);
      if (!denied) throw new SessionInfrastructureError('The skill read did not reject an unlisted URI.');
      const status = await tool('board').execute('preflight-board', { action: 'status' }, signal, () => {});
      if (!visible(status.content).includes(await sessionProfile(sessionId))) {
        throw new SessionInfrastructureError('Native board status did not confirm the session speaker.');
      }
      return;
    }
    // Submit literal content to the OMP loop, bypassing slash commands, @file
    // expansion and the interactive prompt pipeline (including auxiliary models).
    await session.agent.prompt({ role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() });
    const final = responses.at(-1);
    const infrastructureError = turnFailure(boundary, timedOut);
    if (!final) throw new SessionInfrastructureError(infrastructureError ?? 'missing_assistant_response');
    const turns = responses.map(response => ({
      servedModel: { provider: response.upstreamProvider ?? response.provider, id: response.upstreamModel ?? response.model },
      usage: structuredClone(response.usage), stopReason: response.stopReason,
    }));
    if (turns.some(({ servedModel, stopReason }) => stopReason !== 'error' && stopReason !== 'aborted' &&
        (servedModel.provider !== model.provider || servedModel.id !== model.id))) {
      throw new SessionInfrastructureError('Provider reported an unexpected serving model.');
    }
    const usage = turns.reduce<Usage>((sum, { usage: next }) => {
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) sum[key] += next[key];
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) sum.cost[key] += next.cost[key];
      return sum;
    }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
    return {
      requestedModel: `${model.provider}/${model.id}`, servedModel: turns.at(-1)!.servedModel, usage, turns, toolEvents, infrastructureError,
      speaker: await sessionProfile(sessionId), trace,
      finalOutput: final.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'),
    };
  } finally {
    clearTimeout(timer);
    unsubscribe();
    await session.dispose();
  }
}

async function readStdin() {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 131_072) throw new Error('Trial request is too large.');
  }
  return text;
}

// The CLI is launched as a fresh process by trial.py. Pin the actual plugin to
// the fixture endpoint before creating the session. No BOARD_* fallback or
// operator home is available to the native board subprocess.
async function cli() {
  if (process.argv[2] === '--discover') {
    console.log(await discoverPilotModel(process.argv[3]));
    return;
  }
  const request: unknown = JSON.parse(await readStdin());
  const { url, prompt, model, timeoutMs, maxDispatches, skills } = z.object({
    url: z.string(), prompt: z.string(), model: z.string().optional(),
    timeoutMs: z.number().int().min(1_000).max(900_000).optional(),
    maxDispatches: z.number().int().min(1).max(60).optional(),
    skills: z.array(z.enum(bundledSkills)).min(1).optional(),
  }).strict().parse(request);
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/api\/board$/.exec(url);
  if (!match || match[0] !== url || Number(match[1]) > 65535 || Number(match[1]) === 4100 || Number(match[1]) < 1024) {
    throw new SessionInfrastructureError('Expected the disposable loopback endpoint, not the live board port.');
  }
  const root = dirname(realpathSync(process.cwd()));
  if (!/^\/tmp\/omp-board-trial\.[^/]+$/.test(root) || statSync(root).uid !== process.getuid?.() ||
      (statSync(root).mode & 0o077) !== 0) throw new SessionInfrastructureError('Expected a private trial workspace.');
  for (const [key, name] of Object.entries({ HOME: 'home', XDG_CONFIG_HOME: 'config', XDG_CACHE_HOME: 'cache',
    XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'state', TMPDIR: 'tmp' })) {
    const expected = join(root, name);
    if (process.env[key] !== expected || realpathSync(expected) !== expected || !statSync(expected).isDirectory()) {
      throw new SessionInfrastructureError('Unsafe trial HOME/XDG configuration.');
    }
  }
  for (const key of Object.keys(process.env)) if (/^(?:OMP_)?BOARD_/i.test(key)) delete process.env[key];
  delete process.env.NODE_EXTRA_CA_CERTS;
  process.env.OMP_BOARD_URL = url;
  const native = nativeBoardTool();
  const preflight = process.argv[2] === '--preflight';
  const output = await invokeSession({ prompt, model, timeoutMs, maxDispatches, skills, board: {
    async execute(input, sessionId, signal) {
      if (process.env.OMP_BOARD_URL !== url) throw new Error('Disposable board binding changed.');
      const response = await native.execute('board-eval', input, signal, undefined,
        { sessionManager: { getSessionId: () => sessionId } } as Parameters<typeof native.execute>[4]);
      return response.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
    },
  } }, preflight);
  if (preflight) { console.log(JSON.stringify({ ok: true })); return; }
  if (!output) throw new SessionInfrastructureError('No session output.');
  console.log(JSON.stringify({ model: `${output.servedModel.provider}/${output.servedModel.id}`, stopReason: output.turns.at(-1)!.stopReason,
    infrastructureError: output.infrastructureError, usage: output.usage, trace: output.trace, final: output.finalOutput, speaker: output.speaker, toolEvents: output.toolEvents }));
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  try { await cli(); }
  catch (error) {
    console.error(error instanceof SessionInfrastructureError ? error.message : 'OMP board session failed.');
    process.exitCode = 1;
  }
}
