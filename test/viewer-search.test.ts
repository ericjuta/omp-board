import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from '@effect/vitest';
import { step } from './step.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import type { Locator, Page } from 'playwright-core';

const asset = new URL('../viewer/dist/main.js', import.meta.url);
const serverModule = new URL('../viewer/server.ts', import.meta.url).href;
const vbCli = join(dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
const widget = 'acme/widget';
const quiet = 'acme/quiet';
const limit = 5_000;
const phrase = 'false new badges';
const archive = 'zebra quokka';

interface SavedCredential { url?: string; token: string }
interface SeedFixture { archiveRoot: string; archiveReply: string; newest: string; target: string; quietMessage: string }
interface MessageInput { channel?: string; re?: string; text: string }
interface PostedMessage { message: { id: string } }
type Call = (method: string, path: string, body?: unknown) => Promise<any>;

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

/**
 * Seed one disposable Board through the same local credential vb serve writes.
 * One process, batched writes: a search fixture needs more messages than the
 * newest history page, and a message-per-CLI-process seed is needlessly slow.
 */
async function seed(boardURL: string, home: string): Promise<SeedFixture> {
  const hash = createHash('sha256').update(boardURL).digest('hex').slice(0, 32);
  const tokenFile = join(home, 'config', 'board', 'local', `${hash}.json`);
  let saved: SavedCredential | undefined;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      saved = JSON.parse(await readFile(tokenFile, 'utf8'));
      break;
    } catch {
      await delay(50);
    }
  }
  assert.equal(saved?.url, boardURL, 'the seeded Board credential was not written');
  const call: Call = async (method, path, body) => {
    const response = await fetch(boardURL + path, {
      method,
      headers: {
        authorization: `Bearer ${saved.token}`,
        'x-board-profile': 'search-e2e',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${await response.text()}`);
    return response.json();
  };
  const post = async (input: MessageInput): Promise<string> => ((await call('POST', '/messages', { ...input, noSync: true })) as PostedMessage).message.id;
  for (const path of [widget, quiet]) await call('POST', '/channels', { path });
  const batch = async (inputs: MessageInput[]): Promise<void> => {
    for (let index = 0; index < inputs.length; index += 8) {
      await Promise.all(inputs.slice(index, index + 8).map(post));
    }
  };
  // The archive thread is the oldest; enough newer messages push it past the
  // 200-message first history page, so only Search older can reach it.
  const archiveRoot = await post({ channel: widget, text: 'Archive thread: release notes.' });
  const archiveReply = await post({ re: archiveRoot, text: `Archive note: the ${archive} regression only appears in the archive.` });
  const routine: MessageInput[] = [];
  for (let thread = 1; thread <= 8; thread++) {
    const root = await post({ channel: widget, text: `Thread ${thread}: routine review notes.` });
    for (let n = 1; n <= 24; n++) {
      routine.push({ re: root, text: `Routine note ${n} in thread ${thread}: checked the queue and recorded the result.` });
    }
  }
  await batch(routine);
  const newest = await post({ channel: widget, text: 'Thread 9: the viewer search acceptance review.' });
  const target = await post({ re: newest, text: 'Confirmed: false new badges appear on reload after the visit record is evicted.' });
  const decoys: MessageInput[] = [];
  for (let n = 1; n <= 30; n++) {
    decoys.push({ re: newest, text: `Decoy ${n}: the new badges are false only when the visit record is stale.` });
  }
  await batch(decoys);
  const quietMessage = await post({ channel: quiet, text: 'Quiet channel note: false new badges appear on reload.' });
  return { archiveRoot, archiveReply, newest, target, quietMessage };
}

async function waitFor(locator: Locator, state: 'attached' | 'detached' | 'hidden' | 'visible' = 'visible'): Promise<void> {
  await locator.waitFor({ state, timeout: limit });
}

async function statusText(page: Page): Promise<string> {
  return (await page.locator('.search-results .search-status').innerText()).trim();
}

async function resultIds(page: Page): Promise<string[]> {
  return page.locator('.search-results .result .result-link').evaluateAll(links => links.map(link => link.id.replace('search-result-', '')));
}

async function submitQuery(page: Page, text: string): Promise<void> {
  const input = page.locator('#search-input');
  await input.fill(text);
  await page.locator('.search .search-open').click();
}

test('Board viewer search: browser-only ranking, reply navigation, older coverage, isolation', { timeout: 120_000 }, async t => {
  if (!existsSync(chromium.executablePath())) {
    t.skip('Chromium is not installed. Run: npx playwright-core install chromium');
  }
  assert.ok(existsSync(asset), 'Viewer bundle is missing. Run: vp run build:viewer');
  const home = await mkdtemp(join(tmpdir(), 'omp-board-search-'));
  const env = { PATH: dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'), TMPDIR: home };
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let board: { ready: Promise<string>; stop(): Promise<void> } | undefined;
  let viewer: { ready: Promise<string>; stop(): Promise<void> } | undefined;
  try {
    board = startServer([vbCli, 'serve', '--port', '0', '--dir', join(home, 'db'), '--no-inspect', '--no-open'],
      home, env, /http:\/\/127\.0\.0\.1:[1-9]\d*\/api\/board\b/, 'vb serve');
    const boardURL = await board.ready;
    const fixture = await seed(boardURL, home);
    viewer = startServer(['--input-type=module', '--eval', `
      import { boardReader, viewerServer } from ${JSON.stringify(serverModule)};
      const server = viewerServer(boardReader({ channel: process.env.VIEWER_CHANNEL, boardPort: process.env.VIEWER_BOARD_PORT }));
      server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/live'));
    `], home, { ...env, VIEWER_CHANNEL: `${widget},${quiet}`, VIEWER_BOARD_PORT: new URL(boardURL).port },
    /http:\/\/127\.0\.0\.1:[1-9]\d*\/live\b/, 'viewer server');
    const viewerURL = await viewer.ready;
    browser = await chromium.launch({ channel: 'chromium', headless: true, env, timeout: limit });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block' });
    try {
      const origin = new URL(viewerURL).origin;
      const requests: { url: string; method: string; postData: string | null }[] = [];
      await context.route('**/*', route => {
        const request = route.request();
        requests.push({ url: request.url(), method: request.method(), postData: request.postData() });
        return new URL(request.url()).origin === origin ? route.continue() : route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(limit);
      await page.goto(`${viewerURL}?view=overview`);
      await waitFor(page.locator('.search'));
      await page.waitForFunction(() => document.querySelector('.freshness #status')?.textContent === 'Live', null, { timeout: limit });

      await step('the one field keeps the ID jump and searches words', async () => {
        const label = await page.locator('.search input#search-input').getAttribute('aria-describedby');
        assert.equal(label, 'search-hint');
        assert.equal(await page.locator('#search-hint').getAttribute('role'), 'status');
        await submitQuery(page, `#${fixture.newest}`);
        await waitFor(page.locator('.thread[data-thread-route]'));
        assert.match(page.url(), new RegExp(`thread=${fixture.newest}`));
        assert.match(await page.locator('.thread h2').innerText(), new RegExp(`#${fixture.newest}`));
        await page.goto(`${viewerURL}?view=overview`);
        await waitFor(page.locator('.search'));
        await submitQuery(page, phrase);
        await waitFor(page.locator('.search-results'));
        await page.waitForFunction(() => !document.querySelector('.search-results .search-status')?.textContent?.includes('Searching'), null, { timeout: limit });
        assert.match(await statusText(page), /\d+ results? in \d+ scanned messages/);
      });

      await step('the query never travels: no request carries it, and the URL stays clean', async () => {
        const searchStart = requests.findIndex(request => request.url.includes('/api/history'));
        assert.ok(searchStart >= 0, 'search did not read history');
        const terms = ['false', 'badges', 'q=false', 'zebra', 'quokka'];
        for (const request of requests.slice(searchStart)) {
          assert.equal(request.method, 'GET', `${request.method} ${request.url}`);
          assert.equal(request.postData, null, `a request carried a body: ${request.url}`);
          const decoded = decodeURIComponent(request.url);
          for (const term of terms) assert.ok(!decoded.toLowerCase().includes(term), `${term} travelled in ${request.url}`);
        }
        const url = new URL(page.url());
        assert.equal(url.searchParams.get('q'), null);
        assert.ok(!decodeURIComponent(url.href).toLowerCase().includes('badges'), page.url());
        assert.equal(url.hash, '');
        // A history read names only the channel and, later, an opaque older cursor.
        const history = requests.filter(request => request.url.includes('/api/history'));
        assert.ok(history.length >= 1);
        for (const request of history) {
          const params = new URL(request.url).searchParams;
          assert.deepEqual([...params.keys()].sort(), params.get('before') === null ? ['channel'] : ['before', 'channel']);
        }
      });

      await step('the matching reply is in the top three and another channel is not searched', async () => {
        const ids = await resultIds(page);
        assert.ok(ids.length > 0);
        assert.ok(ids.slice(0, 3).includes(fixture.target), `top three ${JSON.stringify(ids.slice(0, 3))} did not include ${fixture.target}`);
        assert.ok((await page.locator('.search-results .result .excerpt mark').count()) > 0, 'no matched term was marked');
        assert.equal(await page.locator(`#search-result-${fixture.quietMessage}`).count(), 0, 'a quiet-channel message leaked into results');
        assert.ok(!(await page.locator('.search-results').innerText()).includes('Quiet channel note'));
      });

      await step('opening a reply marks and focuses it, and Back restores results, scroll and focus', async () => {
        const ids = await resultIds(page);
        const chosen = ids[Math.min(12, ids.length - 1)];
        const link = page.locator(`#search-result-${chosen}`);
        await link.scrollIntoViewIfNeeded();
        const before = await page.evaluate(() => scrollY);
        await link.click();
        await waitFor(page.locator('.thread[data-thread-route]'));
        assert.match(page.url(), new RegExp(`#reply-${chosen}`));
        const reply = page.locator(`#reply-${chosen}`);
        await waitFor(reply);
        assert.ok((await reply.getAttribute('class'))?.includes('marked'), 'the opened reply is not marked');
        assert.equal(await page.evaluate(() => document.activeElement?.id), `reply-${chosen}`, 'the opened reply did not take focus');
        await page.goBack();
        await waitFor(page.locator('.search-results'));
        assert.deepEqual(await resultIds(page), ids, 'Back did not restore the results');
        assert.equal(await page.evaluate(() => document.activeElement?.id), `search-result-${chosen}`, 'Back did not restore focus to the result');
        const after = await page.evaluate(() => scrollY);
        assert.ok(Math.abs(after - before) <= 4, `Back restored scrollY ${after}, not ${before}`);
      });

      await step('older history is honest and Search older reaches the archive', async () => {
        await page.locator('.search-clear').click();
        await waitFor(page.locator('.overview'));
        await submitQuery(page, archive);
        await waitFor(page.locator('.search-results'));
        await page.waitForFunction(() => !document.querySelector('.search-results .search-status')?.textContent?.includes('Searching'), null, { timeout: limit });
        assert.match(await statusText(page), /^0 results in 200 scanned messages$/);
        const coverage = await page.locator('.search-results .caption').innerText();
        assert.match(coverage, /Older history remains/);
        const older = page.locator('.search-older');
        await waitFor(older);
        await older.click();
        await page.waitForFunction(() => document.querySelector('.search-results .search-status')?.textContent?.match(/[1-9]\d* results?/), null, { timeout: limit });
        const ids = await resultIds(page);
        assert.ok(ids.slice(0, 3).includes(fixture.archiveReply), `top three ${JSON.stringify(ids.slice(0, 3))} did not include ${fixture.archiveReply}`);
        assert.match(await page.locator('.search-results .caption').innerText(), /All available history searched: 234 messages/);
      });

      await step('a scan records no visit and leaves no query behind', async () => {
        const stored = await page.evaluate(() => ({
          local: Object.fromEntries(Object.entries(localStorage)),
          session: Object.fromEntries(Object.entries(sessionStorage)),
          cookie: document.cookie,
          databases: undefined,
        }));
        const text = JSON.stringify(stored).toLowerCase();
        for (const term of ['false', 'badges', 'zebra', 'quokka']) assert.ok(!text.includes(term), `storage kept ${term}`);
        const visits = stored.local['omp-board:visits'] ?? '';
        assert.ok(visits.length > 0, 'no visit record was written');
        assert.ok(!visits.includes(`"${fixture.archiveReply}"`), 'the archive scan was recorded as a visit');
        assert.ok(!visits.includes(`"${fixture.archiveRoot}"`), 'the archive thread root was recorded as a visit');
        await page.reload();
        await waitFor(page.locator('.search'));
        assert.equal(await page.locator('#search-input').inputValue(), '');
        assert.equal(await page.locator('.search-results').count(), 0, 'the query survived a reload');
      });

      await step('search stays usable on a phone: no overflow, readable targets', async () => {
        await submitQuery(page, phrase);
        await waitFor(page.locator('.search-results'));
        await page.waitForFunction(() => !document.querySelector('.search-results .search-status')?.textContent?.includes('Searching'), null, { timeout: limit });
        for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }]) {
          await page.setViewportSize(viewport);
          await page.waitForTimeout(50);
          const measured = await page.evaluate(() => ({
            clientWidth: document.documentElement.clientWidth,
            scrollWidth: document.documentElement.scrollWidth,
            small: [...document.querySelectorAll('.search input, .search button, .search-results .result-link, .search-older, .search-clear')]
              .filter(element => element.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
              .flatMap(element => [...element.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0 && (rect.width < 24 || rect.height < 24))
                .map(rect => `${element.id || element.className}: ${rect.width.toFixed(1)}×${rect.height.toFixed(1)}`)),
          }));
          assert.equal(measured.scrollWidth, measured.clientWidth, `horizontal overflow at ${viewport.width}px`);
          assert.deepEqual(measured.small, [], `targets below 24×24 CSS px at ${viewport.width}px`);
        }
      });
    } finally {
      await context.close();
    }
  } finally {
    try {
      const cleanup = await Promise.allSettled([browser?.close(), viewer?.stop(), board?.stop()]);
      const errors = cleanup.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Could not stop search test processes');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
});
