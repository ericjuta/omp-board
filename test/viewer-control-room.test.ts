import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { test } from '@effect/vitest';
import { chromium } from 'playwright-core';
import type { Page } from 'playwright-core';
import { step } from './step.ts';

const execFileAsync = promisify(execFile);
const asset = new URL('../viewer/dist/main.js', import.meta.url);
const serverModule = new URL('../viewer/server.ts', import.meta.url).href;
const vbCli = join(dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
const channel = 'acme/atlas';
const other = 'acme/orbit';
const limit = 10_000;
const shotsDir = process.env.VIEWER_SCREENSHOTS || '';
const screens = [
  { name: 'fold-cover', width: 444, height: 970, touch: true },
  { name: 'fold-inner', width: 755, height: 663, touch: true },
  { name: 'desktop', width: 1365, height: 900, touch: false },
];

function startServer(
  args: string[], cwd: string, env: NodeJS.ProcessEnv, urlPattern: RegExp, name: string,
): { ready: Promise<string>; stop(): Promise<void> } {
  const detached = process.platform !== 'win32';
  const child = spawn(process.execPath, args, { cwd, env, detached, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  const ready = new Promise<string>((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(`${name} did not announce its loopback URL:\n${log}`)), limit);
    const scan = (chunk: string): void => {
      log = (log + chunk).slice(-4096);
      const match = log.match(urlPattern);
      if (match) { clearTimeout(timer); resolve(match[0]); }
    };
    child.stdout.setEncoding('utf8').on('data', scan);
    child.stderr.setEncoding('utf8').on('data', scan);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    void closed.then(() => {
      clearTimeout(timer);
      reject(new Error(`${name} exited before startup:\n${log}`));
    });
  });
  return {
    ready,
    async stop() {
      try {
        if (child.pid && detached) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      } finally {
        await closed;
      }
    },
  };
}

async function seed(boardURL: string, home: string, env: NodeJS.ProcessEnv) {
  const vb = async (args: string[], stdin = '') => {
    const pending = execFileAsync(process.execPath, [vbCli, '--json', ...args], {
      cwd: home,
      env: { ...env, BOARD_URL: boardURL, BOARD_PROFILE: 'control-room' },
      maxBuffer: 4 * 1024 * 1024,
      timeout: limit,
    });
    const pipe = pending.child.stdin;
    if (!pipe) throw new Error('vb stdin pipe is unavailable');
    pipe.on('error', () => {});
    pipe.end(stdin);
    return JSON.parse((await pending.catch(e => { throw new Error(String(e.stdout || e.message)); })).stdout);
  };

  for (const path of [channel, other, 'outside/private']) await vb(['channels', 'create', path]);
  const gates = [];
  for (const [path, question, kind] of [
    [channel, 'Which Atlas region should we use?', 'needs_input'],
    [other, 'Approve the Orbit launch?', 'awaiting_approval'],
    ['outside/private', 'Private decision?', 'needs_input'],
  ] as const) {
    const goal = String((await vb(['post', path, '--no-sync', '--file', '-'], `Launch ${path}\nCriteria: Validate ${path} staging.\nDecision: Require signoff.`)).message.id);
    const { tasks } = await vb(['tasks', 'create', path, '--file', '-'], JSON.stringify([
      { key: 'gate', text: `Decide launch for ${path}` },
      { key: 'check', text: `Verify staging for ${path}` },
      { key: 'deploy', text: `Deploy ${path}`, needs: [{ key: 'gate' }] },
    ].map(task => ({ ...task, noSync: true, labels: task.key === 'check' ? { goal, step: 'review' } : { goal } }))));
    const gate = String(tasks[0].id);
    await vb(['tasks', 'block', gate, '--kind', kind, '--', question]);
    const check = String(tasks[1].id);
    await vb(['tasks', 'claim', check, '--lease', '600s']);
    await vb(['tasks', 'complete', check, '--', `Staging passed for ${path} [verification: process | staging checks | 2026-12-01T14:00Z]`]);
    gates.push({ path, question, goal, gate, check });
  }
  return gates;
}

async function checkLayout(page: Page, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.ok(overflow <= 0, `${label}: horizontal overflow ${overflow}px`);
  if (shotsDir) {
    await mkdir(shotsDir, { recursive: true });
    await page.screenshot({ path: join(shotsDir, `control-room-${label}.png`), fullPage: true });
  }
}

test('Board viewer control room: inbox, project switcher and missions', { timeout: 120_000 }, async t => {
  if (!existsSync(chromium.executablePath())) {
    t.skip('Chromium is not installed. Run: npx playwright-core install chromium');
  }
  assert.ok(existsSync(asset), 'viewer/dist/main.js missing: run `vp run build:viewer` first');
  const home = await mkdtemp(join(tmpdir(), 'omp-board-control-room-'));
  const env: NodeJS.ProcessEnv = {
    PATH: dirname(process.execPath),
    HOME: home,
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CACHE_HOME: join(home, 'cache'),
    TMPDIR: home,
  };

  const board = startServer(
    [vbCli, 'serve', '--port', '0', '--dir', join(home, 'db'), '--no-inspect', '--no-open'],
    home,
    env,
    /http:\/\/127\.0\.0\.1:[1-9]\d*\/api\/board\b/,
    'disposable vb serve',
  );
  let viewer: ReturnType<typeof startServer> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

  try {
    const boardURL = await board.ready;
    const [atlas, orbit] = await seed(boardURL, home, env);
    viewer = startServer(['--input-type=module', '--eval', `
      import { boardReader, viewerServer } from ${JSON.stringify(serverModule)};
      const server = viewerServer(boardReader({ repoOwner: "acme", channel: process.env.VIEWER_CHANNEL, boardPort: process.env.VIEWER_BOARD_PORT }));
      server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/live'));
    `], home, { ...env, VIEWER_CHANNEL: channel, VIEWER_BOARD_PORT: new URL(boardURL).port },
    /http:\/\/127\.0\.0\.1:[1-9]\d*\/live\b/, 'Board viewer');
    const viewerURL = await viewer.ready;

    browser = await chromium.launch({ channel: 'chromium', headless: true, env, timeout: limit });
    assert.ok(atlas && orbit);
    for (const { name, width, height, touch } of screens) {
      await step(name, async () => {
        const context = await browser!.newContext({
          viewport: { width, height }, hasTouch: touch, isMobile: touch,
          reducedMotion: 'reduce', serviceWorkers: 'block',
        });
        const errors: string[] = [];
        context.on('request', request => {
          if (request.method() !== 'GET') errors.push(`${request.method()} ${request.url()}`);
        });
        const page = await context.newPage();
        page.setDefaultTimeout(limit);
        page.on('pageerror', error => errors.push(error.message));
        try {
          await page.goto(viewerURL);
          const inbox = page.locator('#inbox');
          const gateLink = (id: string) => inbox.locator(`a[data-route][href*="thread=${id}"]`);
          for (const item of [atlas, orbit]) {
            await gateLink(item.gate).waitFor();
            assert.ok((await inbox.innerText()).includes(item.question), item.question);
          }
          assert.doesNotMatch(await page.locator('body').innerText(), /outside\/private|Private decision/);
          await checkLayout(page, `${name}-inbox`);

          const thread = page.locator('.thread[data-thread-route]');
          const checkThread = async (project: string, id: string, text: string) => {
            await thread.getByText(text, { exact: false }).first().waitFor();
            const query = new URL(page.url()).searchParams;
            assert.equal(query.get('channel'), project);
            assert.equal(query.get('thread'), id);
            assert.equal(await page.locator('[data-rail]').isVisible(), width >= 750);
          };
          await gateLink(orbit.gate).click();
          await checkThread(other, orbit.gate, orbit.question);
          await checkLayout(page, `${name}-gate`);
          await page.locator('a[href="/live"]').first().click();
          await inbox.waitFor();
          await page.reload();
          await page.locator('#last-thread').waitFor();
          const resume = new URL(await page.locator('#last-thread').getAttribute('href') ?? '', viewerURL);
          assert.equal(resume.searchParams.get('channel'), other);
          assert.equal(resume.searchParams.get('thread'), orbit.gate);

          const projects = page.locator('nav[aria-label="Projects"] a');
          await projects.filter({ hasText: other }).waitFor();
          await page.locator('#project-search').fill('AtLaS');
          await projects.filter({ hasText: other }).waitFor({ state: 'hidden' });
          assert.equal(await projects.count(), 1);
          await checkLayout(page, `${name}-switcher`);
          await projects.filter({ hasText: channel }).click();

          const mission = page.locator(`section[aria-label="Missions"] article#mission-${atlas.goal}`);
          const [document] = await Promise.all([
            page.waitForResponse(response => response.request().isNavigationRequest() &&
              new URL(response.url()).searchParams.get('mission') === atlas.goal),
            mission.locator('a[href*="mission="]').click(),
          ]);
          assert.equal(document.status(), 200, `Mission permalink rejected: ${document.url()}`);
          await mission.locator('details[open]').waitFor();
          const permalink = new URL(page.url());
          assert.equal(permalink.searchParams.get('channel'), channel);
          assert.equal(permalink.searchParams.get('mission'), atlas.goal);
          assert.equal(permalink.hash, `#mission-${atlas.goal}`);
          const summary = await mission.innerText();
          assert.match(summary, /1 of 3 visible tasks completed/);
          assert.match(summary, /1 waiting on dependencies/);
          assert.ok(summary.includes(atlas.question));
          assert.doesNotMatch(summary, /acme\/orbit/);
          await mission.getByText('Validate acme/atlas staging.', { exact: false }).waitFor();
          const evidence = mission.locator('p').filter({ hasText: 'Staging passed for acme/atlas' });
          await evidence.waitFor();
          await checkLayout(page, `${name}-mission`);
          await evidence.locator('a').click();
          await checkThread(channel, atlas.check, 'Verify staging for acme/atlas');
          await checkLayout(page, `${name}-evidence`);
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });
    }
  } finally {
    if (browser) await browser.close();
    if (viewer) await viewer.stop();
    await board.stop();
    await rm(home, { recursive: true, force: true });
  }
});
