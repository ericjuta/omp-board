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
import type { Browser, Locator, Page } from 'playwright-core';

const asset = new URL('../viewer/dist/main.js', import.meta.url);
const serverModule = new URL('../viewer/server.ts', import.meta.url).href;
const vbCli = join(dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
const channel = 'acme/polish';
const quiet = 'acme/quiet';
const limit = 5_000;
// Optional: a directory that receives light and dark pictures of the polished surface.
const shots = process.env.VIEWER_SCREENSHOTS;

interface StartedServer {
  ready: Promise<string>;
  stop: () => Promise<void>;
}

function startServer(args: string[], cwd: string, env: Record<string, string>, urlPattern: RegExp, name: string): StartedServer {
  const detached = process.platform !== 'win32';
  const child = spawn(process.execPath, args, { cwd, env, detached, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', () => resolve(undefined)));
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
    child.once('error', (error: Error) => { clearTimeout(timer); reject(error); });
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

interface SavedBoard {
  url?: string;
  token: string;
}

interface CreatedMessage {
  message: { id: number };
}

interface CreatedTask {
  id: number;
}

interface CreatedTasks {
  tasks: CreatedTask[];
}

interface SeedInput {
  channel?: string;
  re?: number;
  text: string;
  noSync?: boolean;
  labels?: Record<string, string>;
  needs?: number[];
}

/** Seed one disposable Board through the local credential vb serve writes. */
async function seed(boardURL: string, home: string) {
  const hash = createHash('sha256').update(boardURL).digest('hex').slice(0, 32);
  const tokenFile = join(home, 'config', 'board', 'local', `${hash}.json`);
  let saved: SavedBoard | undefined;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      saved = JSON.parse(await readFile(tokenFile, 'utf8')) as SavedBoard;
      break;
    } catch {
      await delay(50);
    }
  }
  assert.equal(saved?.url, boardURL, 'the seeded Board credential was not written');
  const call = async (method: string, path: string, body?: Record<string, unknown>): Promise<any> => {
    const response = await fetch(boardURL + path, {
      method,
      headers: {
        authorization: `Bearer ${saved.token}`,
        'x-board-profile': 'polish-e2e',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${await response.text()}`);
    return response.json();
  };
  const post = async (input: SeedInput) => ((await call('POST', '/messages', { ...input, noSync: true })) as CreatedMessage).message.id;
  for (const path of [channel, quiet]) await call('POST', '/channels', { path });
  const root = await post({ channel, text: 'Decide whether to ship the whole-app polish release.' });
  const replies = [];
  for (let n = 1; n <= 8; n++) replies.push(await post({ re: root, text: `Review note ${n}: the checkout migration check still passes on the staging worker.` }));
  await post({ channel: quiet, text: 'Quiet channel note: the polish review lives in acme/polish.' });
  const markdown = [
    'Write the rollout checklist.',
    '',
    '> Keep the human gate above the fold.',
    '',
    '```js',
    'const gate = await board.claim(taskId);',
    '```',
    '',
    '| Check | Owner |',
    '| --- | --- |',
    '| Scroll restoration | viewer |',
  ].join('\n');
  const specs: SeedInput[] = Array.from({ length: 16 }, (_, n) => ({
    text: n === 0 ? markdown : `Ready task ${n + 1}: record the next checkout check and keep the queue moving. Note every staging worker version, the dry-run result and the follow-up the operator owes before the rollout window closes.`,
    noSync: true,
    labels: { goal: String(root) },
  }));
  const { tasks } = (await call('POST', '/tasks/batch', { channel, tasks: specs })) as CreatedTasks;
  assert.equal(tasks.length, specs.length, 'the polish fixture tasks were not created');
  const [markdownTask, , gateTask, leasedTask] = tasks;
  const completedTask = tasks[15];
  await call('POST', `/tasks/${gateTask.id}/block`, { kind: 'needs_input', reason: 'How many days should we keep the old checkout data?' });
  await call('POST', `/tasks/${leasedTask.id}/claim`, { lease: 600 });
  const claimed = (await call('POST', `/tasks/${completedTask.id}/claim`, { lease: 600 })) as { claim: { epoch: number; token: string } };
  await call('POST', `/tasks/${completedTask.id}/complete`, {
    epoch: claimed.claim.epoch, token: claimed.claim.token,
    result: 'Dry run reached schema revision 17. [verification: process | npm run check | 2026-11-28T20:00Z]',
  });
  // Enough top-level open tasks to make the overview list scroll at desktop widths.
  const extra: SeedInput[] = Array.from({ length: 18 }, (_, n) => ({ text: `Queue note ${n + 1}: independent open task for the rail.`, noSync: true }));
  await call('POST', '/tasks/batch', { channel, tasks: extra });
  // A three-deep dependency chain, for the delegation tree on the overview card.
  const [chainLeaf] = ((await call('POST', '/tasks/batch', { channel, tasks: [
    { text: 'Leaf: import the legacy rows.', noSync: true },
  ] })) as CreatedTasks).tasks;
  const [chainMid] = ((await call('POST', '/tasks/batch', { channel, tasks: [
    { text: 'Mid: reconcile the imported rows.', noSync: true, needs: [chainLeaf.id] },
  ] })) as CreatedTasks).tasks;
  const [chainTop] = ((await call('POST', '/tasks/batch', { channel, tasks: [
    { text: 'Top: publish the reconciled totals.', noSync: true, needs: [chainMid.id] },
  ] })) as CreatedTasks).tasks;
  return { root, replies, tasks, markdownTask, gateTask, leasedTask, completedTask, chain: { top: chainTop, mid: chainMid, leaf: chainLeaf } };
}

async function waitFor(locator: Locator, state: 'attached' | 'detached' | 'visible' | 'hidden' = 'visible') {
  await locator.waitFor({ state, timeout: limit });
}

const readySelector = (id: number | string) => `#overview-link-${id}`;

async function readyIds(page: Page) {
  return page.locator('[data-list-view="overview"] .card:not(.gate) .primary').evaluateAll(links => links.map(link => link.id));
}

async function overflow(page: Page) {
  return page.evaluate(() => ({ clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
}

interface MeasuredLayout {
  smallTargets: string[];
  smallText: string[];
}

async function measureLayout(page: Page): Promise<MeasuredLayout> {
  return page.evaluate(() => {
    const styles = new WeakMap<Element, CSSStyleDeclaration>();
    function css(element: Element): CSSStyleDeclaration {
      let style = styles.get(element);
      if (!style) { style = getComputedStyle(element); styles.set(element, style); }
      return style;
    }
    function painted(element: Element, rect: DOMRect, target = false): boolean {
      if (rect.width <= 0 || rect.height <= 0 || css(element).visibility !== 'visible') return false;
      let { left, right, top, bottom } = rect;
      for (let node: HTMLElement | null = element as HTMLElement; node; node = node.parentElement) {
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
    // Layout returns fractional boxes, so a 24px minimum can measure 23.99997 at DPR 1.
    // Tolerate that float error only; a value a real font or padding produces is far larger.
    const epsilon = 0.01;
    const smallTargets: string[] = [];
    for (const element of document.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="link"], [role="tab"]')) {
      for (const rect of element.getClientRects()) {
        if ((rect.width < 24 - epsilon || rect.height < 24 - epsilon) && painted(element, rect, true)) {
          smallTargets.push(`${identify(element)} ${JSON.stringify(element.textContent?.trim())}: ${rect.width}×${rect.height} CSS px (lh=${css(element).lineHeight} min=${css(element).minBlockSize} fs=${css(element).fontSize} transform=${css(element).transform} dpr=${devicePixelRatio})`);
        }
      }
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const smallText = new Set<string>();
    for (let node; (node = walker.nextNode());) {
      const element: HTMLElement | null = node.parentElement;
      if (!element) continue;
      const text = node.textContent?.trim() ?? '';
      const size = parseFloat(css(element).fontSize);
      if (!text || size >= 12 - epsilon) continue;
      range.selectNodeContents(node);
      if ([...range.getClientRects()].some(rect => painted(element, rect))) {
        smallText.add(`${identify(element)} ${JSON.stringify(text.slice(0, 80))}: ${size} CSS px`);
      }
    }
    return { smallTargets, smallText: [...smallText] };
  });
}

async function checkLayout(page: Page, issues: Set<string>, phase: string) {
  const { smallTargets, smallText } = await measureLayout(page);
  if (smallTargets.length) issues.add(`${phase}: targets below 24×24 CSS px: ${smallTargets.join('; ')}`);
  if (smallText.length) issues.add(`${phase}: text below 12 CSS px: ${smallText.join('; ')}`);
  const { clientWidth, scrollWidth } = await overflow(page);
  if (scrollWidth > clientWidth) issues.add(`${phase}: horizontal overflow: scrollWidth ${scrollWidth} > clientWidth ${clientWidth}`);
}

/**
 * Contrast in the page's own resolved theme. Backgrounds composite up the ancestor
 * chain onto the document desk, so a selected row or a subtle code surface is
 * measured against the colour the browser actually paints.
 */
interface ParsedColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

interface ContrastPair {
  selector: string;
  missing?: boolean;
  ratio?: number;
}

async function contrastReport(page: Page, selectors: string[]): Promise<ContrastPair[]> {
  return page.evaluate(list => {
    const parse = (value: string): ParsedColor | null => {
      const match = value.match(/rgba?\(([^)]+)\)/);
      if (!match) return null;
      const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
    };
    const channel = (value: number) => {
      value /= 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    const luminance = ({ r, g, b }: ParsedColor) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    const blend = (top: ParsedColor, bottom: ParsedColor): ParsedColor => ({
      r: top.r * top.a + bottom.r * (1 - top.a),
      g: top.g * top.a + bottom.g * (1 - top.a),
      b: top.b * top.a + bottom.b * (1 - top.a),
      a: 1,
    });
    const ratio = (a: ParsedColor, b: ParsedColor) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    const background = (element: Element) => {
      const layers: ParsedColor[] = [];
      for (let node: HTMLElement | null = element as HTMLElement; node; node = node.parentElement) {
        const color = parse(getComputedStyle(node).backgroundColor);
        if (color && color.a > 0) {
          layers.push(color);
          if (color.a >= 1) break;
        }
      }
      const desk = parse(getComputedStyle(document.body).backgroundColor) ?? { r: 255, g: 255, b: 255, a: 1 };
      return layers.reduceRight((under, layer) => blend(layer, under), { ...desk, a: 1 });
    };
    return list.map(selector => {
      const element = [...document.querySelectorAll(selector)].find(node => (node as HTMLElement).checkVisibility({ opacityProperty: true, visibilityProperty: true }));
      if (!element) return { selector, missing: true };
      const color = parse(getComputedStyle(element).color)!;
      return { selector, ratio: Number(ratio(color, background(element)).toFixed(2)) };
    });
  }, selectors);
}

async function redOutsideGates(page: Page) {
  return page.evaluate(() => {
    const reds = new Set([
      'rgb(192, 40, 45)', 'rgb(255, 99, 105)',
      'rgb(122, 32, 36)', 'rgb(255, 180, 180)',
      'rgb(164, 14, 18)', 'rgb(255, 158, 161)',
    ]);
    const offenders: string[] = [];
    for (const element of document.querySelectorAll('body *')) {
      if (element.closest('.gate')) continue;
      const style = getComputedStyle(element);
      for (const property of ['color', 'backgroundColor', 'borderTopColor', 'borderLeftColor', 'borderRightColor', 'borderBottomColor'] as const) {
        if (reds.has(style[property])) offenders.push(`${element.localName}.${element.className} ${property}=${style[property]}`);
      }
    }
    return offenders;
  });
}

interface BlurReport {
  blurred: string[];
  nav: { position: string; background: string; filter: string } | null;
}

async function blurReport(page: Page): Promise<BlurReport> {
  return page.evaluate(() => {
    // Chrome still resolves the prefixed alias, which the DOM typings do not declare.
    const backdrop = (style: CSSStyleDeclaration) => style.backdropFilter || (style as unknown as { webkitBackdropFilter: string }).webkitBackdropFilter;
    const blurred: string[] = [];
    for (const element of document.querySelectorAll('body *')) {
      const filter = backdrop(getComputedStyle(element));
      if (filter && filter !== 'none') blurred.push(`${element.localName}${element.id ? `#${element.id}` : ''}${element.className ? `.${element.className}` : ''}`);
    }
    const nav = document.querySelector('ui-tabs-list');
    const style = nav ? getComputedStyle(nav) : null;
    return { blurred, nav: style ? { position: style.position, background: style.backgroundColor, filter: backdrop(style) } : null };
  });
}

interface GateRow {
  top: number;
  bottom: number;
  width: number;
  text: string;
  visible: boolean;
}

interface GateFold {
  scrollY: number;
  height: number;
  rows: (GateRow | null)[];
}

async function gateFold(page: Page, questions: string[]): Promise<GateFold> {
  return page.evaluate(expected => {
    const rows = [...document.querySelectorAll('.overview .holds .question')].map(element => {
      const { top, bottom, width } = element.getBoundingClientRect();
      return { top, bottom, width, text: (element as HTMLElement).innerText.trim(), visible: (element as HTMLElement).checkVisibility({ opacityProperty: true, visibilityProperty: true }) };
    });
    return { scrollY, height: innerHeight, rows: expected.map((text: string) => rows.find(row => row.text === text) ?? null) };
  }, questions);
}

/** Record every Web Animations call, so keyboard and reduced-motion opens can assert none. */
interface RecordedAnimation {
  tag: string;
  className: string;
  pane: boolean;
  thread: boolean;
  keyframes: string[][];
  duration: number | undefined;
  easing: unknown;
}

interface PolishWindow {
  __polishAnims: RecordedAnimation[];
  __polishNode?: Element | null;
}

const recordAnimations = () => {
  (window as unknown as PolishWindow).__polishAnims = [];
  const original = Element.prototype.animate;
  Element.prototype.animate = function (this: Element, input: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions): Animation {
    (window as unknown as PolishWindow).__polishAnims.push({
      tag: this.localName,
      className: String(this.className),
      pane: Boolean(this.closest('[data-pane]')),
      thread: Boolean(this.closest('[data-thread-route]')),
      keyframes: (Array.isArray(input) ? input as Keyframe[] : [input as PropertyIndexedKeyframes]).map(frame => Object.keys(frame).sort()),
      duration: typeof options === 'number' ? options : typeof options?.duration === 'number' ? options.duration : undefined,
      easing: typeof options === 'number' ? undefined : options?.easing,
    });
    return original.call(this, input as Keyframe[] | PropertyIndexedKeyframes, options);
  };
};

test('Board viewer polish: fold continuity, Back, motion, polls, contrast, sticky nav', { timeout: 150_000 }, async t => {
  if (!existsSync(chromium.executablePath())) {
    t.skip('Chromium is not installed. Run: npx playwright-core install chromium');
  }
  assert.ok(existsSync(asset), 'Viewer bundle is missing. Run: vp run build:viewer');
  const home = await mkdtemp(join(tmpdir(), 'omp-board-polish-'));
  const env = { PATH: dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'), TMPDIR: home };
  let browser: Browser | undefined, board: StartedServer | undefined, viewer: StartedServer | undefined;
  let viewerURL: string | undefined;
  const openPage = async (viewport: { width: number; height: number }, options: { colorScheme?: 'light' | 'dark'; reducedMotion?: 'reduce' | 'no-preference'; hasTouch?: boolean; isMobile?: boolean } = {}) => {
    const context = await browser!.newContext({ viewport, locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block', ...options });
    const origin = new URL(viewerURL!).origin;
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.addInitScript(recordAnimations);
    const page = await context.newPage();
    page.setDefaultTimeout(limit);
    return { context, page };
  };
  const load = async (page: Page, url: string = `${viewerURL}?view=overview`) => {
    const response = await page.goto(url);
    assert.ok(response?.ok(), `Viewer page returned HTTP ${response?.status()}`);
    await waitFor(page.locator('.search'));
    await page.waitForFunction(() => document.querySelector('.freshness #status')?.textContent === 'Live', null, { timeout: limit });
  };
  const shoot = async (page: Page, name: string, fullPage = true) => {
    if (shots) await page.screenshot({ path: join(shots, `${name}.png`), fullPage });
  };
  try {
    board = startServer([vbCli, 'serve', '--port', '0', '--dir', join(home, 'db'), '--no-inspect', '--no-open'],
      home, env, /http:\/\/127\.0\.0\.1:[1-9]\d*\/api\/board\b/, 'vb serve');
    const boardURL = await board.ready;
    const fixture = await seed(boardURL, home);
    viewer = startServer(['--input-type=module', '--eval', `
      import { boardReader, viewerServer } from ${JSON.stringify(serverModule)};
      const server = viewerServer(boardReader({ channel: process.env.VIEWER_CHANNEL, boardPort: process.env.VIEWER_BOARD_PORT }));
      server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/live'));
    `], home, { ...env, VIEWER_CHANNEL: `${channel},${quiet}`, VIEWER_BOARD_PORT: new URL(boardURL).port },
    /http:\/\/127\.0\.0\.1:[1-9]\d*\/live\b/, 'viewer server');
    viewerURL = await viewer.ready;
    browser = await chromium.launch({ channel: 'chromium', headless: true, env, timeout: limit });

    await step('folding keeps the same thread and selection, with no overflow', async () => {
      const { context, page } = await openPage({ width: 390, height: 844 });
      try {
        await load(page);
        await waitFor(page.locator('.overview'));
        const ids = await readyIds(page);
        assert.ok(ids.length > 3, 'the overview rail has no ready rows');
        const target = ids[2].replace('overview-link-', '');
        const link = page.locator(readySelector(target));
        await link.scrollIntoViewIfNeeded();
        await link.click();
        await waitFor(page.locator('.thread[data-thread-route]'));
        await page.evaluate(() => document.fonts.ready);
        const route = await page.locator('.thread[data-thread-route]').getAttribute('data-thread-route');
        assert.match(page.url(), new RegExp(`thread=${target}`));
        assert.equal(await page.locator('.pane-list').isVisible(), false, 'the list rail is visible on a phone');
        const folded = new Set<string>();
        await checkLayout(page, folded, '390 folded');
        assert.equal(folded.size, 0, [...folded].join('\n'));
        await shoot(page, 'thread-390x844-light', false);

        for (const [width, height] of [[755, 783], [1365, 768]]) {
          await page.setViewportSize({ width, height });
          await waitFor(page.locator('.pane-list'), 'visible');
          assert.equal(await page.locator('.thread[data-thread-route]').getAttribute('data-thread-route'), route, `the thread changed at ${width}px`);
          const selected = page.locator('[data-rail] [aria-current="true"]');
          assert.equal(await selected.count(), 1, `expected one selected rail row at ${width}px`);
          assert.equal(await selected.getAttribute('id'), `overview-card-${target}`, `the selected rail row is wrong at ${width}px`);
          assert.equal(await page.locator('.pane-detail').evaluate(node => getComputedStyle(node).position), 'sticky');
          assert.equal(await page.locator('.pane-detail .thread-nav a[data-back]').isVisible(), true, `Back is offscreen at ${width}px`);
          const issues = new Set<string>();
          await checkLayout(page, issues, `${width}×${height} split`);
          assert.equal(issues.size, 0, [...issues].join('\n'));
          await shoot(page, `thread-${width}x${height}-light`, false);
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForFunction(() => getComputedStyle(document.querySelector('.pane-list')!).display === 'none', null, { timeout: limit });
        assert.equal(await page.locator('.thread[data-thread-route]').getAttribute('data-thread-route'), route, 'folding back changed the thread');
        assert.match(page.url(), new RegExp(`thread=${target}`));
      } finally {
        await context.close();
      }
    });

    await step('Back restores the list scroll and focus after switching threads in the rail', async () => {
      const { context, page } = await openPage({ width: 1365, height: 768 });
      try {
        await load(page);
        await waitFor(page.locator('.overview'));
        const ids = await readyIds(page);
        const first = ids[5].replace('overview-link-', '');
        const link = page.locator(readySelector(first));
        await link.scrollIntoViewIfNeeded();
        const before = await page.evaluate(() => scrollY);
        assert.ok(before > 0, 'the list did not scroll before the thread opened');
        await link.click();
        await waitFor(page.locator('.thread[data-thread-route]'));
        await waitFor(page.locator('.pane-list'), 'visible');
        const rail = page.locator('[data-rail] [aria-current="true"]');
        assert.equal(await rail.getAttribute('id'), `overview-card-${first}`);

        const second = ids[7].replace('overview-link-', '');
        const next = page.locator(`[data-rail] ${readySelector(second)}`);
        // Center the row first: a row the reveal has to chase would legitimately move the page.
        await page.locator(`#overview-card-${second}`).evaluate(row => row.scrollIntoView({ block: 'center' }));
        const beforeSwitch = await page.evaluate(() => scrollY);
        await next.click();
        await page.waitForFunction(id => document.querySelector('.thread[data-thread-route]')?.getAttribute('data-thread-route')?.endsWith(`thread=${id}`) ?? false, second, { timeout: limit });
        const switched = await page.locator('.thread[data-thread-route]').getAttribute('data-thread-route');
        assert.ok(switched?.endsWith(`thread=${second}`), `the rail did not switch the thread (${switched})`);
        const duringSwitch = await page.evaluate(() => scrollY);
        assert.ok(Math.abs(duringSwitch - beforeSwitch) <= 48, `switching threads moved the document ${duringSwitch - beforeSwitch}px`);
        assert.equal(await page.locator('[data-rail] [aria-current="true"]').getAttribute('id'), `overview-card-${second}`);

        await page.locator('.pane-detail .thread-nav a[data-back]').click();
        await waitFor(page.locator('[data-list-view="overview"] .overview'));
        await page.waitForFunction(() => !document.querySelector('.thread[data-thread-route]'), null, { timeout: limit });
        assert.equal(new URL(page.url()).searchParams.get('thread'), null);
        // The reveal runs on a frame after the list renders; wait for the restored focus, then read scroll.
        await page.waitForFunction(id => document.activeElement?.id === id, `overview-link-${first}`, { timeout: limit });
        const after = await page.evaluate(() => scrollY);
        assert.ok(Math.abs(after - before) <= 4, `Back restored scrollY ${after}, not ${before}`);
      } finally {
        await context.close();
      }
    });

    await step('a thread opened from search keeps the results rail and Back returns to results', async () => {
      const { context, page } = await openPage({ width: 1365, height: 768 });
      try {
        await load(page);
        await waitFor(page.locator('.overview'));
        await page.locator('#search-input').fill('checkout migration check');
        await page.locator('.search .search-open').click();
        await waitFor(page.locator('.search-results'));
        await page.waitForFunction(() => !document.querySelector('.search-results .search-status')?.textContent?.includes('Searching'), null, { timeout: limit });
        const links = await page.locator('.search-results .result-link').evaluateAll(nodes => nodes.map(node => node.id));
        assert.ok(links.length > 0, 'the search returned no results');
        const chosen = links[0];
        await page.locator(`#${chosen}`).click();
        await waitFor(page.locator('.thread[data-thread-route]'));
        await waitFor(page.locator('.pane-list .search-results'), 'visible');
        assert.equal(await page.locator('.pane-list .result.is-selected').getAttribute('aria-current'), 'true');
        assert.deepEqual((await blurReport(page)).blurred, [], 'search mode painted a translucent surface');
        assert.match(await page.locator('.pane-detail .thread-nav a[data-back]').innerText(), /^Back to results$/);
        await shoot(page, 'search-thread-1365x768-light', false);
        await page.locator('.pane-detail .thread-nav a[data-back]').click();
        await waitFor(page.locator('.search-results'));
        await page.waitForFunction(() => !document.querySelector('.thread[data-thread-route]'), null, { timeout: limit });
        assert.deepEqual(await page.locator('.search-results .result-link').evaluateAll(nodes => nodes.map(node => node.id)), links, 'Back did not restore the results');
        await page.waitForFunction(id => document.activeElement?.id === id, chosen, { timeout: limit });
      } finally {
        await context.close();
      }
    });

    await step('pointer entry is short and compositor-only; keyboard and reduced motion never animate', async () => {
      const { context, page } = await openPage({ width: 1365, height: 768 });
      try {
        await load(page);
        await waitFor(page.locator('.overview'));
        const tab = page.locator('ui-tabs-tab a[aria-selected="true"]');
        const box = await tab.boundingBox();
        assert.ok(box, 'the active tab has no box');
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await delay(180);
        const pressed = await tab.evaluate(element => getComputedStyle(element).transform);
        await page.mouse.up();
        assert.match(pressed, /^matrix\(0\.97, 0, 0, 0\.97, 0, 0\)$/, `a pressed tab did not scale: ${pressed}`);

        const ids = await readyIds(page);
        await page.evaluate(() => { (window as unknown as PolishWindow).__polishAnims = []; });
        await page.locator(readySelector(ids[1].replace('overview-link-', ''))).click();
        await waitFor(page.locator('.thread[data-thread-route]'));
        await page.waitForFunction(() => (window as unknown as PolishWindow).__polishAnims.length > 0, null, { timeout: limit });
        const pointer = await page.evaluate(() => (window as unknown as PolishWindow).__polishAnims);
        const entrance = pointer.filter(animation => animation.pane || animation.thread);
        assert.ok(entrance.length >= 1, `a pointer open did not animate the pane: ${JSON.stringify(pointer)}`);
        for (const animation of entrance) {
          assert.ok((animation.duration ?? 0) <= 200, `entry animation lasted ${animation.duration}ms`);
          for (const keys of animation.keyframes) {
            for (const key of keys) assert.ok(['opacity', 'transform'].includes(key), `entry animated ${key}`);
          }
        }
        assert.match(String(entrance[0].easing), /cubic-bezier\(0\.23, 1, 0\.32, 1\)/);

        // A keyboard open (detail 0) renders in place.
        await page.locator('.pane-detail .thread-nav a[data-back]').click();
        await waitFor(page.locator('[data-list-view="overview"] .overview'));
        await page.evaluate(() => { (window as unknown as PolishWindow).__polishAnims = []; });
        const keyboardLink = page.locator(readySelector(ids[2].replace('overview-link-', '')));
        await keyboardLink.focus();
        await page.keyboard.press('Enter');
        await waitFor(page.locator('.thread[data-thread-route]'));
        await delay(250);
        assert.deepEqual(await page.evaluate(() => (window as unknown as PolishWindow).__polishAnims), [], 'a keyboard open animated the pane');
        assert.deepEqual(await page.evaluate(() => document.getAnimations().length), 0, 'a keyboard open left an animation running');
      } finally {
        await context.close();
      }

      const reduced = await openPage({ width: 1365, height: 768 }, { reducedMotion: 'reduce' });
      try {
        await load(reduced.page);
        await waitFor(reduced.page.locator('.overview'));
        const tab = reduced.page.locator('ui-tabs-tab a[aria-selected="true"]');
        const box = await tab.boundingBox();
        assert.ok(box, 'the reduced-motion active tab has no box');
        await reduced.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await reduced.page.mouse.down();
        await delay(180);
        assert.equal(await tab.evaluate(element => getComputedStyle(element).transform), 'none', 'reduced motion still scaled a pressed tab');
        await reduced.page.mouse.up();
        const ids = await readyIds(reduced.page);
        await reduced.page.evaluate(() => { (window as unknown as PolishWindow).__polishAnims = []; });
        await reduced.page.locator(readySelector(ids[1].replace('overview-link-', ''))).click();
        await waitFor(reduced.page.locator('.thread[data-thread-route]'));
        await delay(250);
        assert.deepEqual(await reduced.page.evaluate(() => (window as unknown as PolishWindow).__polishAnims), [], 'reduced motion still animated the pane');
        assert.deepEqual(await reduced.page.evaluate(() => document.getAnimations().length), 0, 'reduced motion left an animation running');
      } finally {
        await reduced.context.close();
      }
    });

    await step('a five-second poll and the lease tick keep the same thread DOM and animate nothing', async () => {
      const { context, page } = await openPage({ width: 1365, height: 768 });
      try {
        await load(page);
        await waitFor(page.locator('.overview'));
        const ids = await readyIds(page);
        await page.locator(readySelector(ids[1].replace('overview-link-', ''))).click();
        await waitFor(page.locator('.thread[data-thread-route]'));
        await page.evaluate(() => {
          (window as unknown as PolishWindow).__polishNode = document.querySelector('.thread[data-thread-route]');
          (window as unknown as PolishWindow).__polishAnims = [];
        });
        // Longer than one 5s read cycle and several 1s lease ticks.
        await delay(6_200);
        const stable = await page.evaluate(() => ({
          same: (window as unknown as PolishWindow).__polishNode === document.querySelector('.thread[data-thread-route]'),
          connected: (window as unknown as PolishWindow).__polishNode?.isConnected,
          anims: (window as unknown as PolishWindow).__polishAnims,
          running: document.getAnimations().length,
        }));
        assert.equal(stable.connected, true, 'the thread node was detached by a refresh');
        assert.equal(stable.same, true, 'a background refresh replaced the thread node');
        assert.deepEqual(stable.anims, [], 'a background refresh animated the pane');
        assert.equal(stable.running, 0, 'a background refresh left an animation running');
        assert.equal(await page.locator('.freshness #status').innerText(), 'Live');
      } finally {
        await context.close();
      }
    });

    await step('translucency is the single sticky nav bar; light and dark keep contrast and layout', async () => {
      for (const colorScheme of ['light', 'dark'] as const) {
        const { context, page } = await openPage({ width: 755, height: 783 }, { colorScheme });
        try {
          await load(page);
          await waitFor(page.locator('.overview'));
          // Open the markdown task from the rail, then expand it in place so its code
          // surface and metadata are painted beside the selected row.
          await page.locator(readySelector(fixture.markdownTask.id)).click();
          await waitFor(page.locator('.thread[data-thread-route]'));
          await waitFor(page.locator('.pane-list'), 'visible');
          const railCard = page.locator(`#overview-card-${fixture.markdownTask.id}`);
          await railCard.locator('button.disclosure').first().click();
          await railCard.locator('button.disclosure[aria-expanded="true"]').first().waitFor({ state: 'visible' });
          await page.evaluate(() => document.fonts.ready);

          const issues = new Set<string>();
          await checkLayout(page, issues, `${colorScheme} 755×783`);
          assert.equal(issues.size, 0, [...issues].join('\n'));

          const pairs = await contrastReport(page, [
            '[data-rail] .card.is-selected .task-title',
            '[data-rail] .card.is-selected .meta',
            '[data-rail] .card.is-selected .caption',
            '[data-rail] .card.is-selected .md-code',
            '.gate .question',
            '.gate .meta',
            'ui-tabs-tab a:not([aria-selected="true"])',
            '.freshness #status',
          ]);
          for (const pair of pairs) {
            if (pair.missing) continue;
            assert.ok((pair.ratio as number) >= 4.5, `${colorScheme}: ${pair.selector} contrast ${pair.ratio}:1`);
          }
          const selected = pairs.find(pair => pair.selector.includes('task-title'));
          assert.ok(selected && !selected.missing, 'no selected rail title was measured');

          const reds = await redOutsideGates(page);
          assert.deepEqual(reds, [], `${colorScheme}: red is used outside a human gate`);

          const solids = await page.evaluate(() => ['.card.is-selected', '.gate', '.pane-detail'].map(selector => {
            const element = document.querySelector(selector);
            if (!element) return { selector, missing: true } as const;
            const style = getComputedStyle(element);
            return { selector, background: style.backgroundColor, filter: style.backdropFilter || (style as unknown as { webkitBackdropFilter: string }).webkitBackdropFilter };
          }));
          for (const solid of solids) {
            if (solid.missing) continue;
            const alpha = solid.background.startsWith('rgba') ? Number(solid.background.slice(solid.background.lastIndexOf(',') + 1, -1)) : 1;
            assert.ok(alpha === 0 || alpha === 1, `${colorScheme}: ${solid.selector} has a translucent background ${solid.background}`);
            assert.ok(!solid.filter || solid.filter === 'none', `${colorScheme}: ${solid.selector} is blurred`);
          }

          const blur = await blurReport(page);
          assert.deepEqual(blur.blurred, ['ui-tabs-list'], `${colorScheme}: translucency outside the nav: ${JSON.stringify(blur.blurred)}`);
          assert.equal(blur.nav?.position, 'sticky');
          assert.match(blur.nav?.background ?? '', /0\.82/, `${colorScheme}: the sticky nav has no translucent fallback-gated background (${blur.nav?.background})`);
          assert.match(blur.nav?.filter ?? '', /blur\(12px\)/);

          await shoot(page, `thread-755x783-${colorScheme}`, false);
          await page.locator('.pane-detail .thread-nav a[data-back]').click();
          await waitFor(page.locator('.overview'));
          // Let the Back reveal finish restoring its own offset before taking the first-screen picture.
          await page.waitForTimeout(200);
          await page.evaluate(() => scrollTo(0, 0));
          await shoot(page, `overview-755x783-${colorScheme}`, false);
          await page.setViewportSize({ width: 1365, height: 768 });
          await page.waitForTimeout(50);
          await shoot(page, `overview-1365x768-${colorScheme}`, false);

          // A verified completion lives in the goal list, where the goal group paints it.
          await page.goto(new URL('?thread=' + fixture.root + '&channel=' + encodeURIComponent(channel), viewerURL!).href);
          await waitFor(page.locator('.thread[data-thread-route]'));
          await waitFor(page.locator('.pane-list'), 'visible');
          const goalPairs = await contrastReport(page, [
            '#goal-card-' + fixture.completedTask.id + ' .verified',
            '#goal-card-' + fixture.completedTask.id + ' .outcome',
            '#goal-card-' + fixture.markdownTask.id + ' .md-code',
          ]);
          for (const pair of goalPairs) {
            if (pair.missing) continue;
            assert.ok((pair.ratio as number) >= 4.5, `${colorScheme}: ${pair.selector} contrast ${pair.ratio}:1`);
          }
          await shoot(page, `goal-thread-1365x768-${colorScheme}`, false);

          // Activity rows share one scan line: the time column and body start at the same x on every row.
          await page.goto(new URL('?view=activity&channel=' + encodeURIComponent(channel), viewerURL!).href);
          await waitFor(page.locator('.activity'));
          const activity = await contrastReport(page, ['.activity-time .mono', '.activity-time .caption']);
          for (const pair of activity) {
            if (pair.missing) continue;
            assert.ok((pair.ratio as number) >= 4.5, `${colorScheme}: ${pair.selector} contrast ${pair.ratio}:1`);
          }
          const lines = await page.evaluate(() => {
            const rows = [...document.querySelectorAll('.activity-row')].slice(0, 6);
            return rows.map(row => {
              const time = row.querySelector('.activity-time')?.getBoundingClientRect();
              const body = row.querySelector('.activity-body')?.getBoundingClientRect();
              return time && body ? [Math.round(time.left), Math.round(body.left)] : null;
            }).filter((line): line is number[] => line !== null);
          });
          assert.ok(lines.length >= 2, 'the activity view has fewer than two rows');
          assert.equal(new Set(lines.map(line => line.join(','))).size, 1, `activity rows do not share a scan line: ${JSON.stringify(lines)}`);
        } finally {
          await context.close();
        }

        const phone = await openPage({ width: 390, height: 844 }, { colorScheme });
        try {
          await load(phone.page);
          await waitFor(phone.page.locator('.overview'));
          await shoot(phone.page, `overview-390x844-${colorScheme}`, false);
          await phone.page.locator(readySelector(fixture.markdownTask.id)).click();
          await waitFor(phone.page.locator('.thread[data-thread-route]'));
          await phone.page.waitForFunction(() => document.querySelector('.thread .board-text'), null, { timeout: limit });
          // Measure settled metrics: no entry animation in flight and the fonts loaded.
          await phone.page.evaluate(() => document.fonts.ready);
          await phone.page.waitForFunction(() => document.getAnimations().length === 0, null, { timeout: limit });
          const folded = new Set<string>();
          await checkLayout(phone.page, folded, `${colorScheme} 390×844 phone`);
          assert.equal(folded.size, 0, [...folded].join('\n'));
          await shoot(phone.page, `thread-390x844-${colorScheme}`, false);
        } finally {
          await phone.context.close();
        }
      }
    });

    await step('a dependency chain unfolds in place, bounded and without overflow', async () => {
      const { top, mid, leaf } = fixture.chain;
      for (const width of [1365, 390]) {
        const { context, page } = await openPage({ width, height: width === 390 ? 844 : 768 });
        try {
          await load(page);
          await waitFor(page.locator('.overview'));
          const card = page.locator(`#overview-card-${top.id}`);
          await card.scrollIntoViewIfNeeded();
          const toggle = page.locator(`#overview-dep-toggle-${top.id}`);
          assert.equal(await toggle.count(), 1, `${width}px: the chained task has no tree control`);
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
          // Collapsed, the card still shows its one-line dependency list.
          const summary = await card.locator('.needs').innerText();
          assert.ok(summary.includes(`#${mid.id}`), `${width}px: the collapsed card lost its dependency: ${JSON.stringify(summary)}`);
          const cards = await page.locator('[data-list-view="overview"] .card').count();

          await toggle.click();
          await page.waitForFunction(id => document.querySelector(`#overview-card-${id} .dep-branch`), top.id, { timeout: limit });
          const rows = await page.locator(`#overview-dep-${top.id} .dep-node`).allInnerTexts();
          assert.equal(rows.length, 2, `${width}px: expected two chain rows, got ${JSON.stringify(rows)}`);
          assert.ok(rows[0].includes(`#${mid.id}`) && rows[1].includes(`#${leaf.id}`), `${width}px: wrong chain: ${JSON.stringify(rows)}`);
          assert.equal(await page.locator(`#overview-dep-${top.id} .dep-branch .dep-branch > .dep-node`).count(), 1, `${width}px: the leaf is not indented under the middle task`);
          assert.equal(await page.locator('[data-list-view="overview"] .card').count(), cards, `${width}px: unfolding changed the card set`);
          const size = await overflow(page);
          assert.ok(size.scrollWidth <= size.clientWidth, `${width}px: the tree overflows horizontally (${JSON.stringify(size)})`);
          await shoot(page, `deptree-${width}`, false);

          await toggle.click();
          await page.waitForFunction(id => !document.querySelector(`#overview-dep-${id}`), top.id, { timeout: limit });
          assert.match(await toggle.innerText(), /Show dependency tree/);
        } finally {
          await context.close();
        }
      }
    });

    await step('320×568 keeps the human gate above the fold with distinct disclosure names', async () => {
      const { context, page } = await openPage({ width: 320, height: 568 });
      try {
        await load(page);
        await waitFor(page.locator('.overview'));
        const issues = new Set<string>();
        await checkLayout(page, issues, '320×568 overview');
        const fold = await gateFold(page, ['How many days should we keep the old checkout data?']);
        const gate = fold.rows[0];
        assert.ok(gate?.visible, 'the human gate question is not visible');
        assert.ok(gate.top >= 0 && gate.bottom <= fold.height, `the human gate sits at y=${gate.top.toFixed(1)}–${gate.bottom.toFixed(1)} of ${fold.height}`);
        assert.equal(fold.scrollY, 0, 'the overview was scrolled before the fold was measured');
        assert.equal(issues.size, 0, [...issues].join('\n'));
        await shoot(page, 'overview-320x568-light', false);

        // The same tasks appear in the rail and in the thread's goal list at split widths.
        await page.setViewportSize({ width: 1365, height: 768 });
        await page.goto(new URL('?thread=' + fixture.root + '&channel=' + encodeURIComponent(channel), viewerURL!).href);
        await waitFor(page.locator('.thread[data-thread-route]'));
        await waitFor(page.locator('.pane-list'), 'visible');
        const names = await page.locator('main .disclosure:visible').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
        assert.ok(names.length >= 4, `expected the same tasks in the rail and goal list, got ${names.length} disclosures`);
        assert.equal(new Set(names).size, names.length, `duplicate disclosure names: ${JSON.stringify(names)}`);
        assert.ok(names.some(name => name?.includes('goal tasks')), 'the goal list does not name its scope');
      } finally {
        await context.close();
      }
    });

    await step('the split workspace opens at the estimated 755px unfolded Fold viewport', async () => {
      // The Pixel 10 Pro Fold is estimated at 755×783 CSS px unfolded, with Chrome bars
      // taking it to about 755×663 on first load, so the split must appear at 750px.
      const { context, page } = await openPage({ width: 749, height: 663 });
      try {
        await load(page);
        await waitFor(page.locator('.overview'));
        const ids = await readyIds(page);
        assert.ok(ids.length > 2, 'the overview rail has no ready rows');
        const target = ids[2].replace('overview-link-', '');
        await page.locator(readySelector(target)).click();
        await waitFor(page.locator('.thread[data-thread-route]'));
        await page.evaluate(() => document.fonts.ready);
        const route = await page.locator('.thread[data-thread-route]').getAttribute('data-thread-route');
        const state = () => page.evaluate(() => {
          const workspace = getComputedStyle(document.querySelector('.workspace')!);
          return {
            list: getComputedStyle(document.querySelector('.pane-list')!).display,
            workspace: workspace.display,
            columns: workspace.gridTemplateColumns,
            detail: getComputedStyle(document.querySelector('.pane-detail')!).position,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });

        // One pixel below the breakpoint: the thread owns the whole column.
        const below = await state();
        assert.equal(below.list, 'none', 'the list rail is shown one pixel below the split breakpoint');
        assert.equal(below.workspace, 'block', 'the workspace splits below 750px');
        assert.equal(below.detail, 'static', 'the thread is sticky below 750px');
        assert.equal(below.overflow, 0, `749px overflows by ${below.overflow}px`);

        await page.setViewportSize({ width: 750, height: 663 });
        await page.waitForFunction(() => getComputedStyle(document.querySelector('.pane-list')!).display !== 'none', null, { timeout: limit });
        const at = await state();
        assert.equal(at.list, 'block', 'the list rail is missing exactly at 750px');
        assert.equal(at.workspace, 'grid', 'the workspace has not split exactly at 750px');
        assert.equal(at.columns.split(' ').length, 2, `expected two split columns at 750px, got ${at.columns}`);
        assert.equal(at.detail, 'sticky', 'the thread is not sticky exactly at 750px');
        assert.equal(at.overflow, 0, `750px overflows by ${at.overflow}px`);
        assert.equal(await page.locator('.thread[data-thread-route]').getAttribute('data-thread-route'), route, 'the thread changed when the split opened');
        assert.equal(await page.locator('[data-rail] [aria-current="true"]').getAttribute('id'), `overview-card-${target}`, 'the split lost the selected row');
        assert.equal(await page.locator('.pane-detail .thread-nav a[data-back]').isVisible(), true, 'Back is offscreen at 750px');
        const issues = new Set<string>();
        await checkLayout(page, issues, '750×663 split');
        assert.equal(issues.size, 0, [...issues].join('\n'));

        // The estimated unfolded viewport: 755×783, and 755×663 once Chrome's bars take their share.
        for (const [width, height, label] of [[755, 783, 'fold-full'], [755, 663, 'fold-chrome']] as const) {
          await page.setViewportSize({ width, height });
          await page.waitForFunction(() => getComputedStyle(document.querySelector('.pane-list')!).display !== 'none', null, { timeout: limit });
          const real = await state();
          assert.equal(real.workspace, 'grid', `the Pixel 10 Pro Fold does not split at ${label} ${width}×${height}`);
          assert.equal(real.overflow, 0, `${label} ${width}×${height} overflows by ${real.overflow}px`);
          const realIssues = new Set<string>();
          await checkLayout(page, realIssues, `${label} ${width}×${height}`);
          assert.equal(realIssues.size, 0, [...realIssues].join('\n'));
          assert.equal(await page.locator('.thread[data-thread-route]').getAttribute('data-thread-route'), route, `the thread changed at ${label}`);
          await shoot(page, `thread-${label}-${width}x${height}`, false);
        }

        await page.setViewportSize({ width: 749, height: 663 });
        await page.waitForFunction(() => getComputedStyle(document.querySelector('.pane-list')!).display === 'none', null, { timeout: limit });
        assert.equal(await page.locator('.thread[data-thread-route]').getAttribute('data-thread-route'), route, 'closing the split changed the thread');
        assert.equal((await state()).overflow, 0, 'closing the split introduced horizontal overflow');
      } finally {
        await context.close();
      }
    });

    await step('a 444×970 Fold cover screen keeps one column and the gate above the fold', async () => {
      const { context, page } = await openPage({ width: 444, height: 970 }, { hasTouch: true, isMobile: true });
      try {
        await load(page);
        await waitFor(page.locator('.overview'));
        assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true, 'the cover-screen context is not coarse');
        const issues = new Set<string>();
        await checkLayout(page, issues, '444×970 cover overview');
        const fold = await gateFold(page, ['How many days should we keep the old checkout data?']);
        const gate = fold.rows[0];
        assert.ok(gate?.visible, 'the human gate question is not visible on the cover screen');
        assert.ok(gate.top >= 0 && gate.bottom <= fold.height, `the cover-screen gate sits at y=${gate.top.toFixed(1)}–${gate.bottom.toFixed(1)} of ${fold.height}`);
        assert.equal(fold.scrollY, 0, 'the cover-screen overview was scrolled before the fold was measured');
        assert.equal(issues.size, 0, [...issues].join('\n'));
        const short = await page.evaluate(() => [...document.querySelectorAll('.search input, .search button, .thread-nav a, .channels a, button')]
          .filter(element => element.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
          .flatMap(element => [...element.getClientRects()].filter(rect => rect.height > 0 && rect.height < 44 - 0.01)
            .map(rect => `${element.id || element.className}: ${rect.height.toFixed(1)}px`)));
        assert.deepEqual(short, [], `cover-screen controls below 44px: ${JSON.stringify(short)}`);
        await shoot(page, 'overview-444x970-light', false);

        // Still the cover display: a thread keeps the whole column and never overflows.
        const ids = await readyIds(page);
        await page.locator(readySelector(ids[1].replace('overview-link-', ''))).click();
        await waitFor(page.locator('.thread[data-thread-route]'));
        assert.equal(await page.locator('.pane-list').isVisible(), false, 'the cover screen shows the split rail');
        const thread = new Set<string>();
        await checkLayout(page, thread, '444×970 cover thread');
        assert.equal(thread.size, 0, [...thread].join('\n'));
        await shoot(page, 'thread-444x970-light', false);
      } finally {
        await context.close();
      }
    });
    await step('a touch cover screen keeps the human gate above the fold with 44px targets', async () => {
      const { context, page } = await openPage({ width: 320, height: 568 }, { hasTouch: true, isMobile: true });
      try {
        await load(page);
        await waitFor(page.locator('.overview'));
        assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true, 'the touch context is not coarse');
        const issues = new Set<string>();
        await checkLayout(page, issues, '320×568 touch overview');
        const fold = await gateFold(page, ['How many days should we keep the old checkout data?']);
        const gate = fold.rows[0];
        assert.ok(gate?.visible, 'the human gate question is not visible on a touch cover screen');
        assert.ok(gate.top >= 0 && gate.bottom <= fold.height, `the touch gate sits at y=${gate.top.toFixed(1)}–${gate.bottom.toFixed(1)} of ${fold.height}`);
        assert.equal(fold.scrollY, 0, 'the touch overview was scrolled before the fold was measured');
        assert.equal(issues.size, 0, [...issues].join('\n'));
        const short = await page.evaluate(() => [...document.querySelectorAll('.search input, .search button, .thread-nav a, .channels a, button')]
          .filter(element => element.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
          .flatMap(element => [...element.getClientRects()].filter(rect => rect.height > 0 && rect.height < 44 - 0.01)
            .map(rect => `${element.id || element.className}: ${rect.height.toFixed(1)}px`)));
        assert.deepEqual(short, [], `coarse-pointer controls below 44px: ${JSON.stringify(short)}`);
        await shoot(page, 'overview-320x568-touch-light', false);
      } finally {
        await context.close();
      }
    });
  } finally {
    try {
      const cleanup = await Promise.allSettled([browser?.close(), viewer?.stop(), board?.stop()]);
      const errors = cleanup.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Could not stop polish test processes');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
});
