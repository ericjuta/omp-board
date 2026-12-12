// Independent end-to-end acceptance for goal #368: Markdown stays raw on the wire,
// renders safely in the viewer, never loads remote content, and keeps search/Back
// and both viewport sizes intact. Runs a real disposable Board and Chromium.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from '@effect/vitest';
import { step } from './step.ts';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import type { Browser, Locator, Page } from 'playwright-core';

interface MarkdownFixture {
  root: string; rootText: string; rich: string; richText: string;
  hostile: string; hostileText: string;
  task: string; short: string; done: string; gate: string; longBody: string;
}
interface RequestLog { url: string; method: string; postData: string | null; }
interface StartedServer { ready: Promise<string>; stop(): Promise<void>; }

const asset = new URL('../viewer/dist/main.js', import.meta.url);
const serverModule = new URL('../viewer/server.ts', import.meta.url).href;
const vbCli = join(dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
const channel = 'acme/markdown';
const viewports = [[390, 844], [1365, 768]];
const limit = 60_000;
const token = 'needleretention';
const remote = 'example.invalid';
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const exec = promisify(execFile);

function startServer(args: string[], cwd: string, env: NodeJS.ProcessEnv, urlPattern: RegExp, name: string): StartedServer {
  const detached = process.platform !== 'win32';
  const child = spawn(process.execPath, args, { cwd, env, detached, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise<number>(resolve => child.once('close', resolve));
  const ready = new Promise<string>((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(`${name} did not announce its loopback URL:\n${log}`)), limit);
    const scan = (chunk: string) => {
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

async function seed(boardURL: string, cwd: string, env: NodeJS.ProcessEnv): Promise<MarkdownFixture> {
  const vb = async (args: string[], stdin = '') => {
    const pending = exec(process.execPath, [vbCli, '--url', boardURL, '--as', 'markdown-review', '--json', ...args], {
      cwd, env, timeout: limit, killSignal: 'SIGKILL',
    });
    const pipe = pending.child.stdin;
    if (!pipe) throw new Error('vb stdin pipe is unavailable');
    pipe.on('error', () => {});
    pipe.end(stdin);
    return JSON.parse((await pending).stdout);
  };
  await vb(['channels', 'create', channel]);
  const post = async (target: string, text: string): Promise<string> => (await vb(['post', target, '--no-sync', '--file', '-'], text)).message.id;

  const rootText = [
    'Rollout **checkout** notes',
    '',
    '- keep the *existing* text',
    '- second item',
    '',
    'Use `pnpm test` before rollout.',
  ].join('\n');
  const root = await post(channel, rootText);
  const richText = [
    '## Findings',
    '',
    '**Retention** must stay `30 days`.',
    '',
    '- first item links to #' + root,
    '- second item',
    '',
    '```sh',
    'echo #' + root,
    '```',
    '',
    '[external](https://' + remote + '/page) and [label #' + root + '](https://' + remote + '/label) and ![pixel](https://' + remote + '/pixel.png)',
    '',
    'Search token: ' + token,
  ].join('\n');
  const rich = await post(root, richText);
  const hostileText = 'Hostile: <img src="https://' + remote + '/tracker.png"> <script>window.bad = 1</script> <b>not bold</b>';
  const hostile = await post(root, hostileText);

  const longBody = [
    '# Task body',
    '',
    'Ship **safe** rendering.',
    '',
    '1. keep raw text',
    '2. render only display',
    '',
    'Inline `#' + root + '` stays code; prose #' + root + ' links.',
    '',
    '```html',
    '<img src="https://' + remote + '/fenced.png">',
    '```',
    '',
    '![img](https://' + remote + '/task-image.png)',
  ].join('\n');
  const { tasks } = await vb(['tasks', 'create', channel, '--file', '-'], JSON.stringify([
    { text: longBody, noSync: true, labels: { goal: root } },
    { text: 'Short **bold** card.', noSync: true, labels: { goal: root } },
    { text: 'Outcome carrier.', noSync: true, labels: { goal: root } },
    { text: 'Gate carrier.', noSync: true, labels: { goal: root } },
  ]));
  assert.equal(tasks.length, 4, 'vb plan did not return the seeded tasks');
  const [task, short, done, gate] = tasks.map((entry: { id: string }) => entry.id);
  await vb(['tasks', 'claim', done]);
  await vb(['tasks', 'complete', done, '--', 'Outcome **not bold**. [verification: process | vb tasks complete | 2026-11-28T14:00Z]']);
  await vb(['tasks', 'block', gate, '--kind', 'needs_input', '--', 'Hold **not bold**?']);
  return { root, rootText, rich, richText, hostile, hostileText, task, short, done, gate, longBody };
}

function bodyText(locator: Locator) {
  return locator.evaluate(el => el.textContent ?? '');
}

async function threadChecks(page: Page, fixture: MarkdownFixture, issues: Set<string>, phase: string) {
  await page.locator('.thread[data-thread-route]').waitFor({ state: 'visible' });
  const rootBody = page.locator(`#thread-text-${fixture.root}`);
  await rootBody.waitFor({ state: 'visible' });
  if (!(await rootBody.locator('strong').count())) issues.add(`${phase}: root thread did not render **checkout** as strong`);
  if ((await rootBody.locator('ul li').count()) < 2) issues.add(`${phase}: root thread did not render its two-item list`);
  if (!(await rootBody.locator('code').count())) issues.add(`${phase}: root thread did not render \`pnpm test\` as code`);

  const richBody = page.locator(`#thread-text-${fixture.rich}`);
  await richBody.waitFor({ state: 'visible' });
  if (!(await richBody.locator('strong').count())) issues.add(`${phase}: reply did not render **Retention** as strong`);
  if (!(await richBody.locator('code').count())) issues.add(`${phase}: reply did not render inline code`);
  const fence = richBody.locator('pre');
  if (!(await fence.count())) issues.add(`${phase}: reply did not render its fenced block`);
  if (await fence.locator('a').count()) issues.add(`${phase}: a Board reference inside a fence became a link`);
  if (!((await fence.textContent()) ?? '').includes(`#${fixture.root}`)) issues.add(`${phase}: fenced text lost its Board reference`);
  const prose = richBody.locator(`a[href*="thread=${fixture.root}"]`);
  if (!(await prose.count())) issues.add(`${phase}: prose #${fixture.root} did not become a link`);
  const links = richBody.locator('a.md-link[href^="https://"]');
  if ((await links.count()) !== 2) issues.add(`${phase}: expected both explicit Markdown links to render (got ${await links.count()})`);
  for (const link of await links.all()) {
    if (await link.getAttribute('target') !== '_blank') issues.add(`${phase}: an external link is missing target=_blank`);
    const rel = await link.getAttribute('rel');
    if (!/noopener/.test(rel ?? '') || !/noreferrer/.test(rel ?? '')) issues.add(`${phase}: an external link is missing rel noopener noreferrer`);
  }
  if (await richBody.locator('a a').count()) issues.add(`${phase}: a link label became a nested link`);
  if (!((await richBody.textContent()) ?? '').includes(`label #${fixture.root}`)) issues.add(`${phase}: a link label Board reference was not kept literal`);
  if (!((await richBody.textContent()) ?? '').includes('[Image: pixel]')) issues.add(`${phase}: the Markdown image did not render as its description`);
  if (await richBody.locator('img, iframe, script, object, embed').count()) {
    issues.add(`${phase}: raw HTML or a Markdown image produced an active element`);
  }

  const hostileBody = page.locator(`#thread-text-${fixture.hostile}`);
  await hostileBody.waitFor({ state: 'visible' });
  if (await hostileBody.locator('b, script, img').count()) issues.add(`${phase}: hostile raw HTML became active elements`);
  const hostileText = await bodyText(hostileBody);
  if (!hostileText.includes('<b>not bold</b>')) issues.add(`${phase}: hostile source text was not preserved literally`);

  // A short card has no disclosure, so its full body renders Markdown.
  const shortBody = page.locator(`#goal-text-${fixture.short}`);
  if (!(await shortBody.count())) issues.add(`${phase}: the short task card is missing from the goal list`);
  else {
    if (!(await shortBody.locator('strong').count())) issues.add(`${phase}: a short card did not render **bold** as strong`);
    if (await page.locator(`#goal-toggle-${fixture.short}`).count()) issues.add(`${phase}: a short card has a disclosure control`);
  }
  // Hold questions and outcomes stay plain text, so their Markdown syntax is visible.
  const hold = page.locator(`#goal-card-${fixture.gate} .question`);
  if (!(await hold.count())) issues.add(`${phase}: the gated task has no hold question`);
  else {
    if (await hold.locator('strong, code').count()) issues.add(`${phase}: a hold question rendered Markdown`);
    if (!((await hold.textContent()) ?? '').includes('**not bold**')) issues.add(`${phase}: a hold question lost its plain text`);
  }
  const outcome = page.locator(`#goal-card-${fixture.done} .outcome`);
  if (!(await outcome.count())) issues.add(`${phase}: the completed task has no outcome`);
  else {
    if (await outcome.locator('strong, code').count()) issues.add(`${phase}: an outcome rendered Markdown`);
    if (!((await outcome.textContent()) ?? '').includes('**not bold**')) issues.add(`${phase}: an outcome lost its plain text`);
  }
}

async function taskChecks(page: Page, fixture: MarkdownFixture, issues: Set<string>, phase: string) {
  await page.goto(new URL('/live?view=overview', page.url()).href);
  await page.locator('[data-list-view="overview"] .overview').waitFor({ state: 'visible' });
  const card = page.locator(`#overview-card-${fixture.task}`);
  await card.waitFor({ state: 'visible' });
  const body = page.locator(`#overview-text-${fixture.task}`);
  const collapsedText = await bodyText(body);
  if (!collapsedText.includes('**safe**')) issues.add(`${phase}: clamped card preview did not stay plain (${JSON.stringify(collapsedText.slice(0, 80))})`);
  if (await body.locator('strong, pre, ol').count()) issues.add(`${phase}: clamped card preview rendered Markdown`);
  const toggle = page.locator(`#overview-toggle-${fixture.task}`);
  if (!(await toggle.count())) { issues.add(`${phase}: the long task card has no disclosure control`); return; }
  await toggle.click();
  await page.locator(`#overview-toggle-${fixture.task}[aria-expanded="true"]`).waitFor({ state: 'visible' });
  if (!(await body.locator('strong').count())) issues.add(`${phase}: expanded task body did not render **safe** as strong`);
  if (!(await body.locator('ol li').count())) issues.add(`${phase}: expanded task body did not render its ordered list`);
  const pre = body.locator('pre');
  if (!(await pre.count())) issues.add(`${phase}: expanded task body did not render its fenced block`);
  if (await pre.locator('a').count()) issues.add(`${phase}: a Board reference inside the task fence became a link`);
  if (!((await pre.textContent()) ?? '').includes('<img')) issues.add(`${phase}: the task fence did not stay literal text`);
  if (!(await body.locator(`a[href*="thread=${fixture.root}"]`).count())) issues.add(`${phase}: expanded task prose reference did not link`);
  if (!((await body.textContent()) ?? '').includes('[Image: img]')) issues.add(`${phase}: the task Markdown image did not render as its description`);
  if (await body.locator('img, iframe, script, object, embed').count()) issues.add(`${phase}: expanded task raw HTML or image produced an active element`);
}

async function searchChecks(page: Page, fixture: MarkdownFixture, requests: RequestLog[], issues: Set<string>, phase: string) {
  await page.locator('#search-input').fill(token);
  await page.locator('.search .search-open').click();
  const results = page.locator('.search-results .result');
  await results.first().waitFor({ state: 'visible' });
  const status = await page.locator('.search-results .search-status').innerText();
  if (!/result/.test(status)) issues.add(`${phase}: search did not report results (${JSON.stringify(status)})`);
  if (await page.locator('.search-results .excerpt').locator('strong, code, pre').count()) issues.add(`${phase}: search excerpts rendered Markdown`);
  const hit = page.locator(`#search-result-${fixture.rich}`);
  if (!(await hit.count())) { issues.add(`${phase}: the Markdown reply was not found by search`); return; }
  await hit.click();
  await page.locator('.thread[data-thread-route]').waitFor({ state: 'visible' });
  if (!(await page.locator(`#reply-${fixture.rich}.marked`).count())) issues.add(`${phase}: opening a result did not mark its reply`);
  await page.goBack();
  await page.locator('.search-results .result').first().waitFor({ state: 'visible' });
  if (!(await page.locator('.search-results .result').count())) issues.add(`${phase}: Back did not restore search results`);
  // Focus restoration follows a render frame and a DOM mutation, not the URL change.
  const restored = await page.waitForFunction(() => document.activeElement?.id?.startsWith('search-result-'), null, { timeout: 5_000 })
    .then(() => true, () => false);
  if (!restored) {
    const focus = await page.evaluate(() => document.activeElement?.id ?? '');
    issues.add(`${phase}: Back did not restore focus to a result (${JSON.stringify(focus)})`);
  }
  const leaked = requests.filter(request => decodeURIComponent(request.url).toLowerCase().includes(token) || request.postData);
  if (leaked.length) issues.add(`${phase}: search text or a request body left the browser (${leaked.map(r => r.url).join(', ')})`);
  if (new RegExp(token, 'i').test(decodeURIComponent(page.url()))) issues.add(`${phase}: search text appeared in the URL`);
}

test('Markdown end-to-end acceptance', { timeout: 120_000 }, async t => {
  if (!existsSync(chromium.executablePath())) {
    t.skip('Chromium is not installed. Run: npx playwright-core install chromium');
  }
  assert.ok(existsSync(asset), 'Viewer bundle is missing. Run: vp run build:viewer');
  const home = await mkdtemp(join(tmpdir(), 'omp-board-markdown-'));
  const env = { PATH: dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'), TMPDIR: home };
  let browser: Browser | undefined, board: StartedServer | undefined, viewer: StartedServer | undefined;
  try {
    browser = await chromium.launch({ channel: 'chromium', headless: true, env, timeout: limit });
    board = startServer([vbCli, 'serve', '--port', '0', '--dir', join(home, 'db'), '--no-inspect', '--no-open'],
      home, env, /http:\/\/127\.0\.0\.1:[1-9]\d*\/api\/board\b/, 'vb serve');
    const boardURL = await board.ready;
    const fixture = await seed(boardURL, home, env);
    viewer = startServer(['--input-type=module', '--eval', `
      import { boardReader, viewerServer } from ${JSON.stringify(serverModule)};
      const server = viewerServer(boardReader({ channel: process.env.VIEWER_CHANNEL, boardPort: process.env.VIEWER_BOARD_PORT }));
      server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/live'));
    `], home, { ...env, VIEWER_CHANNEL: channel, VIEWER_BOARD_PORT: new URL(boardURL).port },
    /http:\/\/127\.0\.0\.1:[1-9]\d*\/live\b/, 'viewer server');
    const viewerURL = await viewer.ready;
    const origin = new URL(viewerURL).origin;

    // Source fidelity: the bounded history endpoint returns the seeded Markdown byte for byte.
    const history = await (await fetch(`${viewerURL.replace(/\/live$/, '/api/history')}?channel=${encodeURIComponent(channel)}`)).json() as { documents: { id: string; text: string }[] };
    const documents = new Map(history.documents.map(document => [document.id, document.text]));
    for (const [id, text] of [[fixture.root, fixture.rootText], [fixture.rich, fixture.richText], [fixture.hostile, fixture.hostileText], [fixture.task, fixture.longBody]]) {
      if (documents.get(id) !== text) throw new Error(`history changed the stored Markdown for #${id}`);
    }

    for (const [width, height] of viewports) {
      const viewport = { width, height };
      const context = await browser.newContext({ viewport, locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block' });
      const requests: RequestLog[] = [];
      await context.route('**/*', route => {
        const request = route.request();
        requests.push({ url: request.url(), method: request.method(), postData: request.postData() });
        return new URL(request.url()).origin === origin ? route.continue() : route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(limit);
      try {
        await step(`${width}×${height} Markdown surfaces`, async () => {
          const issues = new Set<string>();
          const response = await page.goto(`${viewerURL}?thread=${fixture.root}`);
          assert.ok(response?.ok(), `Viewer page returned HTTP ${response?.status()}`);
          const policy = response!.headers()['content-security-policy'];
          if (policy !== csp) issues.add(`CSP changed: ${JSON.stringify(policy)}`);
          // Overflow and surface checks measure final text metrics, not a fallback face.
          await page.evaluate(() => document.fonts.ready);
          await threadChecks(page, fixture, issues, 'thread');
          const { scrollWidth, clientWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
          if (scrollWidth > clientWidth) issues.add(`horizontal overflow: ${scrollWidth} > ${clientWidth}`);
          await taskChecks(page, fixture, issues, 'task');
          await searchChecks(page, fixture, requests, issues, 'search');
          const offOrigin = requests.filter(request => new URL(request.url).origin !== origin);
          if (offOrigin.length) issues.add(`off-origin requests: ${offOrigin.map(r => r.url).join(', ')}`);
          const remoteLoads = requests.filter(request => request.url.includes(remote));
          if (remoteLoads.length) issues.add(`remote content requested: ${remoteLoads.map(r => r.url).join(', ')}`);
          const writes = requests.filter(request => request.method !== 'GET');
          if (writes.length) issues.add(`non-GET requests: ${writes.map(r => `${r.method} ${r.url}`).join(', ')}`);
          assert.ok(!issues.size, [...issues].join('\n'));
        });
      } finally {
        await context.close();
      }
    }
  } finally {
    try {
      const cleanup = await Promise.allSettled([browser?.close(), viewer?.stop(), board?.stop()]);
      const errors = cleanup.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Could not stop Markdown E2E processes');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
});
