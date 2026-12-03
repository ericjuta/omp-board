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

type TaskState = 'input' | 'approval' | 'leased' | 'ready' | 'waiting' | 'completed' | 'failed' | 'canceled';
interface VisualTaskSpec { key: TaskState; text: string; needs?: { key: TaskState }[]; }
interface VisualFixture {
  title: string; root: string;
  replies: { id: string; text: string }[];
  gates: { id: string; kind: string; text: string }[];
  ids: Record<TaskState, string>;
  outcomes: Partial<Record<TaskState, string>>;
  specs: VisualTaskSpec[];
  now: number;
}
interface StartedServer { ready: Promise<string>; stop(): Promise<void>; }

const asset = new URL('../viewer/dist/main.js', import.meta.url);
const serverModule = new URL('../viewer/server.ts', import.meta.url).href;
const vbCli = join(dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
const channel = 'acme/widget';
const quiet = 'acme/quiet';
const viewports = [[320, 568], [390, 844], [640, 480], [1365, 768]];
const limit = 5_000;
// Optional: a directory that receives one full-page PNG per viewport and view, for a person to look at.
const shots = process.env.VIEWER_SCREENSHOTS;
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

async function seed(boardURL: string, cwd: string, env: NodeJS.ProcessEnv): Promise<VisualFixture> {
  // Freeze relative "ago" text at 0s: it is otherwise a growing, wrapping metadata line
  // whose height depends on how long seeding took, which moves the 320×568 fold.
  const now = Date.now();
  const vb = async (args: string[], stdin = '') => {
    const pending = exec(process.execPath, [vbCli, '--url', boardURL, '--as', 'visual-review', '--json', ...args], {
      cwd, env, timeout: limit, killSignal: 'SIGKILL',
    });
    // If the command fails before consuming stdin, execFile reports the exit error.
    const pipe = pending.child.stdin;
    if (!pipe) throw new Error('vb stdin pipe is unavailable');
    pipe.on('error', () => {});
    pipe.end(stdin);
    return JSON.parse((await pending).stdout);
  };
  const post = async (target: string, text: string): Promise<string> => (await vb(['post', target, '--no-sync', '--file', '-'], text)).message.id;
  for (const name of [channel, quiet]) await vb(['channels', 'create', name]);
  const title = 'Decide whether to roll out the checkout migration.';
  const root = await post(channel, title);
  const specs: VisualTaskSpec[] = [
    { key: 'input', text: 'Set checkout retention.' },
    { key: 'approval', text: 'Schedule the rollout.', needs: [{ key: 'completed' }] },
    { key: 'leased', text: 'Check compatibility on the staging worker. Record the runtime version and whether checkout still works after the migration.' },
    { key: 'ready', text: ['Write the rollout checklist.', ...Array.from({ length: 7 }, (_, n) => `Step ${n + 1}: record the next check in #${root}.`), `Ticket: ${'CHECKOUT'.repeat(32)}`].join('\n') },
    { key: 'waiting', text: 'Compare the results before rollout.', needs: [{ key: 'input' }, { key: 'leased' }] },
    { key: 'completed', text: 'Verify the dry-run database migration.' },
    { key: 'failed', text: 'Check the legacy import.' },
    { key: 'canceled', text: 'Try the superseded rollback plan.' },
  ];
  const { tasks } = await vb(['tasks', 'create', channel, '--file', '-'], JSON.stringify(specs.map(spec => ({
    ...spec, noSync: true, labels: { goal: root },
  }))));
  assert.deepEqual(tasks.map((task: { text: string }) => task.text), specs.map(spec => spec.text), 'vb plan did not return the seeded tasks in order');
  const ids = Object.fromEntries(specs.map(({ key }, i) => [key, tasks[i].id])) as Record<TaskState, string>;
  const gates = [
    { id: ids.input, kind: 'needs_input', text: 'How many days should we keep the old checkout data?' },
    { id: ids.approval, kind: 'awaiting_approval', text: 'Can we start the rollout after the Monday backup?' },
  ];
  const outcomes: Partial<Record<TaskState, string>> = {
    completed: 'Dry run reached schema revision 17.',
    failed: 'The legacy import did not preserve timestamps.',
    canceled: 'Replaced by the staged rollout plan.',
  };
  const claim = (id: string) => vb(['tasks', 'claim', id, '--lease', '600s']);
  const proof = ' [verification: process | vb tasks complete | 2026-11-28T14:00Z]';
  for (const action of ['complete', 'fail', 'cancel'] as const) {
    const key = ({ complete: 'completed', fail: 'failed', cancel: 'canceled' } as const)[action];
    if (action !== 'cancel') await claim(ids[key]);
    await vb(['tasks', action, ids[key], '--', outcomes[key] + (key === 'completed' ? proof : '')]);
  }
  for (const { id, kind, text } of gates) await vb(['tasks', 'block', id, '--kind', kind, '--', text]);
  // Twenty is the server's upstream reply page size. Exercise more than one page.
  const replies = [];
  for (let n = 1; n <= 24; n++) {
    const text = `Review note ${n}: recorded the checkout migration check.`;
    replies.push({ id: await post(root, text), text });
  }
  // Claim last so that the lease has ample time left throughout the matrix.
  await claim(ids.leased);
  return { title, root, replies, gates, ids, outcomes, specs, now };
}

async function measureLayout(page: Page) {
  return page.evaluate(() => {
    // Scan the entire document, including below the fold. Exclude text/targets
    // that the UI hides or fully clips (including unexpanded preview text).
    const styles = new WeakMap();
    function css(element: Element) {
      if (!styles.has(element)) styles.set(element, getComputedStyle(element));
      return styles.get(element);
    }
    function painted(element: Element, rect: DOMRect, target = false) {
      if (rect.width <= 0 || rect.height <= 0 || css(element).visibility !== 'visible') return false;
      let { left, right, top, bottom } = rect;
      for (let node: Element | null = element; node; node = node.parentElement) {
        const style = css(node);
        if (style.opacity === '0' || style.clipPath === 'inset(50%)' || style.contentVisibility === 'hidden') return false;
        if (node === document.documentElement || node === document.body || (target && node === element)) continue;
        if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
        const clip = node.getBoundingClientRect();
        if (style.overflowX !== 'visible') { left = Math.max(left, clip.left); right = Math.min(right, clip.right); }
        if (style.overflowY !== 'visible') { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); }
        if (right <= left || bottom <= top) return false;
      }
      return true;
    }
    const identify = (el: Element) => el.id ? `#${el.id}` : `${el.localName}${[...el.classList].map((name: string) => `.${name}`).join('')}`;
    const smallTargets = [];
    for (const element of document.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="link"], [role="tab"]')) {
      for (const rect of element.getClientRects()) {
        if ((rect.width < 24 || rect.height < 24) && painted(element, rect, true)) {
          smallTargets.push(`${identify(element)} ${JSON.stringify(element.textContent.trim())}: ${rect.width.toFixed(2)}×${rect.height.toFixed(2)} CSS px`);
        }
      }
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const smallText = new Set<string>();
    for (let node; (node = walker.nextNode());) {
      const element = node.parentElement!;
      const text = node.textContent!.trim();
      const size = parseFloat(css(element).fontSize);
      if (!text || size >= 12) continue;
      range.selectNodeContents(node);
      if ([...range.getClientRects()].some(rect => painted(element, rect))) {
        smallText.add(`${identify(element)} ${JSON.stringify(text.slice(0, 80))}: ${size} CSS px`);
      }
    }
    const { clientWidth, scrollWidth } = document.documentElement;
    return { smallTargets, smallText: [...smallText], clientWidth, scrollWidth };
  });
}

async function checkLayout(page: Page, issues: Set<string>, phase: string) {
  const { smallTargets, smallText, clientWidth, scrollWidth } = await measureLayout(page);
  if (smallTargets.length) issues.add(`${phase}: targets below 24×24 CSS px: ${smallTargets.join('; ')}`);
  if (smallText.length) issues.add(`${phase}: text below 12 CSS px: ${smallText.join('; ')}`);
  if (scrollWidth > clientWidth) issues.add(`${phase}: horizontal overflow: scrollWidth ${scrollWidth} > clientWidth ${clientWidth}`);
}

async function visibleText(locator: Locator) {
  return locator.evaluateAll(elements => elements.filter((el): el is HTMLElement => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    .map(el => el.innerText.trim()).join('\n'));
}

async function measureGates(page: Page) {
  return page.locator('.overview .holds .question').evaluateAll(elements => ({
    scrollY, height: innerHeight, questions: elements.map(el => {
      const question = el as HTMLElement;
      const { top, bottom, width } = question.getBoundingClientRect();
      const visible = width > 0 && bottom > top && question.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      return { top, bottom, text: question.innerText.trim(), visible };
    }),
  }));
}

async function checkNames(controls: Locator, minimum: number, issues: Set<string>, phase: string) {
  const buttons = await controls.all();
  const names = await Promise.all(buttons.map(async button => {
    // Read the computed role/name, not aria-label alone. Playwright may quote
    // the YAML key when the snapshot includes both a name and visible text.
    const snapshot = await button.ariaSnapshot();
    const match = snapshot.match(/^\s*- ('?)button "((?:[^"\\]|\\.)*)"/);
    return match?.[1] ? match[2].replaceAll("''", "'") : match?.[2];
  }));
  if (names.length < minimum || names.some(name => !name?.trim()) || new Set(names).size !== names.length) {
    issues.add(`${phase}: expected at least ${minimum} distinct, nonempty accessible disclosure names, got ${JSON.stringify(names)}`);
  }
}

async function checkDisclosure(page: Page, scope: string, id: string, issues: Set<string>) {
  const controls = page.locator('main .disclosure:visible');
  const card = page.locator(`#${scope}-card-${id}`);
  const leading = card.locator('button.disclosure').first();
  await checkNames(controls, 2, issues, 'collapsed');
  await leading.click();
  const expanded = card.locator('button.disclosure[aria-expanded="true"]');
  await expanded.first().waitFor({ state: 'visible' });
  const count = await expanded.locator('visible=true').count();
  if (count !== 2) issues.add(`expanded: expected two visible collapse controls in the selected card, got ${count}`);
  await checkNames(controls, 3, issues, 'expanded');
  await checkLayout(page, issues, 'expanded');
  await expanded.last().click();
  await card.locator('button.disclosure[aria-expanded="false"]').waitFor({ state: 'visible' });
}

async function checkThread(page: Page, fixture: VisualFixture, issues: Set<string>) {
  const items = await page.locator('.thread .discussion > li:visible').evaluateAll(rows => rows.map(row => ({
    id: row.id, text: row.querySelector('.board-text')?.textContent,
  })));
  const expected = [
    { id: `message-${fixture.root}`, text: fixture.title },
    ...fixture.replies.map(({ id, text }) => ({ id: `reply-${id}`, text })),
  ];
  if (JSON.stringify(items) !== JSON.stringify(expected)) {
    const first = expected.findIndex((item, i) => JSON.stringify(item) !== JSON.stringify(items[i]));
    issues.add(`discussion: expected root + ${fixture.replies.length} exact replies in order, got ${items.length} rows${first < 0 ? '' : `; first mismatch at row ${first + 1}`}`);
  }
  const states: Record<TaskState, string> = { input: 'Needs a person', approval: 'Needs a person', leased: 'Leased', ready: 'Ready', waiting: 'Waiting', completed: 'Completed', failed: 'Failed', canceled: 'Canceled' };
  for (const { key, text, needs } of fixture.specs) {
    const card = page.locator(`#goal-card-${fixture.ids[key]}`);
    const heading = await visibleText(page.locator('.goal .group').filter({ has: card }).locator('h3'));
    if (!heading.startsWith(`${states[key]} (`) || await visibleText(card.locator('.task-title')) !== text) {
      issues.add(`task graph: missing ${states[key]} task ${JSON.stringify(text.split('\n')[0])} in its goal group`);
    }
    const dependencies = await visibleText(card.locator('.needs li'));
    if (needs?.some(need => !dependencies.includes(`#${fixture.ids[need.key]} (${states[need.key].toLowerCase()})`))) {
      issues.add(`task graph: ${key} is missing a dependency ID or state (shown: ${JSON.stringify(dependencies)})`);
    }
    const outcome = fixture.outcomes[key];
    if (outcome && await visibleText(card.locator('.outcome')) !== outcome) {
      issues.add(`task graph: missing ${key} outcome ${JSON.stringify(outcome)}`);
    }
    if (key === 'completed' && !(await visibleText(card.locator('.verified'))).startsWith('[process: vb tasks complete]')) {
      issues.add('task graph: a verified completion is missing its [process: …] chip');
    }
    if (key !== 'completed' && await card.locator('.verified').count()) {
      issues.add(`task graph: ${key} shows a verification chip it has no provenance for`);
    }
  }
}

async function checkView(page: Page, viewerURL: string, view: string, ready: string, fixture: VisualFixture, viewport: { width: number; height: number }) {
  const url = new URL(viewerURL);
  if (view === 'thread') url.searchParams.set('thread', fixture.root);
  else if (view !== 'overview') url.searchParams.set('view', view);
  await page.clock.setFixedTime(new Date(fixture.now));
  const response = await page.goto(url.href);
  assert.ok(response?.ok(), `Viewer page returned HTTP ${response?.status()}`);
  await page.locator(ready).waitFor({ state: 'visible' });
  // Layout bars measure final text metrics, not the fallback face during font loading.
  await page.evaluate(() => document.fonts.ready);
  if (shots) await page.screenshot({ path: join(shots, `${view}-${viewport.width}x${viewport.height}.png`), fullPage: true });
  const issues = new Set<string>();
  const status = await visibleText(page.locator('.freshness #status'));
  const lastRead = await visibleText(page.locator('.freshness time[datetime]'));
  if (status !== 'Live' || !lastRead) issues.add(`freshness: expected visible Live and last-read time, got ${JSON.stringify({ status, lastRead })}`);
  if (view !== 'settled') {
    const scope = view === 'thread' ? 'goal' : view;
    const countdown = await visibleText(page.locator(`#${scope}-card-${fixture.ids.leased} .lease-countdown`));
    if (!/^Time left: (?:\d+m )?\d+s$/.test(countdown)) issues.add(`lease: no visible countdown on the leased task (shown: ${JSON.stringify(countdown)})`);
  }
  await checkLayout(page, issues, 'initial');
  if (view === 'overview') {
    const nextExpiry = await visibleText(page.locator(`#overview-strip-lease-${fixture.ids.leased}`));
    if (!/ends in (?:\d+m )?\d+s$/.test(nextExpiry)) issues.add(`lease: no visible next expiry in Overview (shown: ${JSON.stringify(nextExpiry)})`);
    // The running rail: leased work and recent authors, bounded, from the same snapshot.
    if (!(await page.locator('.running').count())) {
      issues.add('running rail: the overview renders no rail');
    } else {
      const leaseRow = await visibleText(page.locator(`#running-lease-${fixture.ids.leased}`));
      if (!leaseRow.startsWith(`#${fixture.ids.leased} `)) issues.add(`running rail: leased task #${fixture.ids.leased} missing (shown: ${JSON.stringify(leaseRow)})`);
      const railBox = await page.locator('.running').boundingBox();
      const mainBox = await page.locator('main#main').boundingBox();
      if (railBox && mainBox && viewport.width >= 1140 && railBox.x <= mainBox.x + mainBox.width) {
        issues.add('running rail: the rail column overlaps the main content on a wide surface');
      }
      const row = page.locator(`#running-lease-${fixture.ids.leased}`).locator('..');
      if (!/\d+s left|lease time elapsed/.test(await visibleText(row.locator('.caption')))) issues.add('running rail: the lease row names no time left');
      const authors = await visibleText(page.locator('.running-name'));
      if (!authors.split('\n').includes('visual-review')) issues.add(`running rail: recent authors miss visual-review (shown: ${JSON.stringify(authors)})`);
      const caption = await visibleText(page.locator('.running > .section-heading .caption'));
      if (!/^This channel: 1 lease,/.test(caption) || !caption.includes('Board does not publish lease holders')) {
        issues.add(`running rail: the caption miscounts or hides the holder caveat (shown: ${JSON.stringify(caption)})`);
      }
      if (!/\d+ (?:message|messages)\b/.test(caption) || caption.includes('1 messages')) {
        issues.add(`running rail: the caption mispluralises the message count (shown: ${JSON.stringify(caption)})`);
      }
      const runningCount = await page.locator('.running').count();
      if (runningCount !== 1) issues.add(`running rail: expected exactly one .running landmark, found ${runningCount}`);
    }
    const gates = viewport.width === 320 ? await measureGates(page) : undefined;
    // The skip link has a target only in its keyboard-focused state.
    if (gates) {
      const scrolled = gates.scrollY;
      for (const { text } of fixture.gates) {
        const question = gates.questions.find((row: { text: string }) => row.text === text);
        if (!question?.visible || question.top < 0 || question.bottom > gates.height) {
          const position = question ? `y=${question.top.toFixed(1)}–${question.bottom.toFixed(1)}, visible=${question.visible}` : 'not found';
          issues.add(`human gate not fully above the fold: ${JSON.stringify(text)} (${position}; viewport 0–${gates.height})`);
        }
      }
      if (scrolled !== 0) issues.add(`human gates: Overview had scrolled to ${scrolled}px before measurement`);
    }
    await page.keyboard.press('Tab');
    if (await page.locator('.skip:focus').count()) await checkLayout(page, issues, 'skip link focused');
  }
  if (view === 'thread') {
    // A thread owns the full width: no rail column is reserved next to it.
    if (viewport.width >= 1140 && await page.locator('.page').count()) {
      issues.add('thread view: .page grid reserved a rail column with no rail in it');
    }
    await checkThread(page, fixture, issues);
  }
  if (view !== 'settled') {
    try {
      await checkDisclosure(page, view === 'thread' ? 'goal' : view, fixture.ids.ready, issues);
    } catch (error) {
      issues.add(`disclosure: ${(error as Error).message}`);
    }
  }
  assert.ok(!issues.size, [...issues].join('\n'));
}

test('Board viewer visual acceptance bars', { timeout: 55_000 }, async t => {
  // Use the full Chromium executable in headless mode, so the preflight checks
  // the same binary that launch uses (not the separate headless shell).
  if (!existsSync(chromium.executablePath())) {
    t.skip('Chromium is not installed. Run: npx playwright-core install chromium');
  }
  assert.ok(existsSync(asset), 'Viewer bundle is missing. Run: vp run build:viewer');
  const home = await mkdtemp(join(tmpdir(), 'omp-board-visual-'));
  const env = { PATH: dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'), TMPDIR: home };
  let browser: Browser | undefined, board: StartedServer | undefined, viewer: StartedServer | undefined;
  try {
    browser = await chromium.launch({ channel: 'chromium', headless: true, env, timeout: limit });
    board = startServer([vbCli, 'serve', '--port', '0', '--dir', join(home, 'db'), '--no-inspect', '--no-open'],
      home, env, /http:\/\/127\.0\.0\.1:[1-9]\d*\/api\/board\b/, 'vb serve');
    const boardURL = await board.ready;
    const fixture = await seed(boardURL, home, env);
    // The CLI rejects port 0. Use the same exported reader/server as the CLI,
    // but bind directly to an OS-assigned port so no reserve/rebind race exists.
    viewer = startServer(['--input-type=module', '--eval', `
      import { boardReader, viewerServer } from ${JSON.stringify(serverModule)};
      const server = viewerServer(boardReader({ channel: process.env.VIEWER_CHANNEL, boardPort: process.env.VIEWER_BOARD_PORT }));
      server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/live'));
    `], home, { ...env, VIEWER_CHANNEL: `${channel},${quiet}`, VIEWER_BOARD_PORT: new URL(boardURL).port },
    /http:\/\/127\.0\.0\.1:[1-9]\d*\/live\b/, 'viewer server');
    const viewerURL = await viewer.ready;
    const views = {
      overview: '[data-list-view="overview"] .overview',
      queue: '[data-list-view="queue"] .list-view',
      settled: '[data-list-view="settled"] .list-view',
      activity: '[data-list-view="activity"] .list-view',
      thread: '.thread[data-thread-route]',
    };
    for (const [width, height] of viewports) {
      const viewport = { width, height };
      // The skin has one palette; the system colour scheme does not change it.
      const context = await browser.newContext({ viewport, locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block' });
      try {
        const origin = new URL(viewerURL).origin;
        await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        const page = await context.newPage();
        page.setDefaultTimeout(limit);
        for (const [view, ready] of Object.entries(views)) {
          await step(`${width}×${height} / ${view}`, () => checkView(page, viewerURL, view, ready, fixture, viewport));
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    try {
      const cleanup = await Promise.allSettled([browser?.close(), viewer?.stop(), board?.stop()]);
      const errors = cleanup.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Could not stop visual test processes');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
});
