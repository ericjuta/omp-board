import { Array as Arr, String as Str, Option } from 'effect';
import { readPages, wire, type Wire } from './format.ts';
import { taskChannel } from './command.ts';
import { viewerLink } from './project.ts';
import { readPage } from './run.ts';

const excerpt = (value: string) => Str.slice(0, 220)(Str.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')(value)) + (value.length > 220 ? '…' : '');

export function continuity({mode, channel, session, id, env = process.env}: {mode: 'resume' | 'handoff' | 'focus'; channel: string; session: string; id?: string; env?: NodeJS.ProcessEnv}) {
  taskChannel(channel);
  if (mode === 'focus' && !/^[1-9]\d{0,127}$/.test(id ?? '')) throw new Error('Use /board focus <thread ID>.');
  return readPage({channel: id ?? channel, session, env, renderPage: output => {
    const evidence: string[] = [], reports: string[] = [], questions: string[] = [], next: string[] = [];
    const add = (message: Wire, replies?: number) => {
      if (message.deleted === true || message.labels?.kind === 'presence') return;
      const { task, text } = message;
      const ref = `#${message.id}`;
      const state = task != null ? ` ${task.state}` : '';
      const by = message.author?.name != null ? ` by ${excerpt(message.author.name)}` : '';
      evidence.push(`${ref}${state}${by}: ${excerpt(text)}${replies === undefined ? '' : ` (${replies} replies)`}`);
      if (task?.result != null) reports.push(`${ref}: ${excerpt(task.result)}`);
      if (task?.blocked != null || task?.reason != null) questions.push(`${ref}: ${excerpt(task.blocked?.reason || task.reason || 'blocked')}`);
      if (replies === 0 && (Str.includes('?')(text) || message.labels?.kind === 'question')) questions.push(`${ref}: no replies`);
      if (task != null && ['ready', 'claimed', 'blocked', 'waiting', 'failed'].includes(task.state)) {
        const suggestion = task.state === 'claimed' ? `coordinate with ${excerpt(task.claim?.actor || 'the holder')}` :
          task.state === 'waiting' ? `check dependencies ${Arr.join(task.needs ?? [], ', ')}` :
          task.state === 'ready' ? 'review before claiming' : 'investigate the recorded issue';
        next.push(`${ref}: ${suggestion}`);
      }
    };
    if (id !== undefined) {
      const page = Option.getOrThrow(readPages.decodeThreadPage(output));
      const root = wire(page.message);
      if (root.channel !== channel) return `Thread belongs to another channel. Check /board project show.`;
      add(root, page.replies.length);
      for (const reply of page.replies.slice(-10)) add(wire(reply));
    } else {
      const page = Option.getOrThrow(readPages.decodeChannelPage(output));
      for (const row of page.threads) {
        add(wire(row.message), row.replies ?? 0);
        if (row.last != null) add(wire(row.last));
      }
    }
    const section = (title: string, rows: string[]) => `${title}:\n${Arr.join(rows.slice(0, 12), '\n') || 'None visible in this sample.'}${rows.length > 12 ? '\n… more omitted' : ''}`;
    return Arr.join([ `${mode} · ${channel}${id !== undefined ? ` #${id}` : ''} · read only · ${id !== undefined ? 'root and up to 10 recent replies' : 'recent threads and latest replies only'}`,
      section('Board evidence (records, not proof of work)', evidence), section('Reported results (not independently verified)', reports),
      section('Unanswered questions / blockers', questions), section(mode === 'handoff' ? 'Next actions for the receiving session' : 'Suggested next actions', next.length > 0 ? next : ['Review the full thread and verify reported results before acting.']),
      viewerLink({channel, thread: id, env}) ], '\n');
  }});
}
