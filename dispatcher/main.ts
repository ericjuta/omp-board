import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { checkChannel, endpoint, localBoard } from './board.ts';
import { dispatchOnce } from './dispatch.ts';
import { prepareWorker } from './worker.ts';

async function main() {
  if (process.argv.length !== 5 || process.argv[2] !== '--once') {
    throw new Error('Usage: dispatcher/run --once omp/queue /absolute/offline-worker');
  }
  const [, , , channel, worker] = process.argv;
  checkChannel(channel);
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    // Both reports go to this invocation's stderr and nowhere else, so the
    // operator sees why a launch did not succeed. A worker report is untrusted
    // and may quote task text; the launcher already bounds it and reduces it to
    // printable ASCII.
    const run = await prepareWorker(worker, shutdown.signal, (source, detail) => {
      console.error(`${source === 'preflight' ? 'Sandbox preflight' : 'Offline worker'}: ${detail}`);
    });
    const xdg = process.env.XDG_CONFIG_HOME;
    const config = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
    const key = createHash('sha256').update(endpoint).digest('hex').slice(0, 32);
    const credential = JSON.parse(await readFile(join(config, 'board', 'local', `${key}.json`), 'utf8'));
    if (credential.url !== endpoint || typeof credential.token !== 'string') throw new Error('Local Board credential missing or invalid.');
    const result = await dispatchOnce(localBoard(channel, credential.token), run, shutdown.signal);
    console.log(`Dispatcher: ${result}.`);
    if (result === 'lost' || result === 'failed') process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

// Never print Board bodies, task text, or arbitrary exception strings. The only
// worker output printed is the bounded stderr tail reported above.
main().catch(() => {
  console.error('Dispatcher stopped: check invocation, sandbox prerequisites, and local Board access. Read the task state before retrying.');
  process.exitCode = 1;
});
