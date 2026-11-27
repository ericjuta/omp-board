import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/**
 * Start the locked `vb serve` on a free loopback port and return its board URL.
 * Nothing of a real board is inherited: the caller supplies the whole environment.
 * The port comes from the server after it has bound and written its local token file.
 */
export async function serveBoard(data: string, env: NodeJS.ProcessEnv, cwd: string): Promise<{ url: string; stop(): Promise<void> }> {
  const cli = join(dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
  const child = spawn(process.execPath, [cli, 'serve', '--port', '0', '--dir', data, '--no-inspect', '--no-open'], { cwd, env });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const stop = async () => { child.kill('SIGKILL'); await closed; };
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let log = '';
      const timeout = setTimeout(() => reject(new Error(`vb serve did not start:\n${log}`)), 10_000);
      void closed.then(() => { clearTimeout(timeout); reject(new Error(`vb serve exited:\n${log}`)); });
      child.once('error', reject);
      const scan = (text: string) => {
        log += text;
        const match = log.match(/http:\/\/127\.0\.0\.1:[1-9]\d*\/api\/board/);
        if (match) { clearTimeout(timeout); resolve(match[0]); }
      };
      child.stdout.setEncoding('utf8').on('data', scan);
      child.stderr.setEncoding('utf8').on('data', scan);
    });
    return { url, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
