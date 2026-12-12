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
const channel = 'acme/stories';
const limit = 8_000;
const shotsDir = process.env.VIEWER_SCREENSHOTS || '';

interface SeedFixture {
  storyOneId: string;
  storyTwoId: string;
  gateId: string;
  leaseId: string;
}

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

async function seed(boardURL: string, home: string, env: NodeJS.ProcessEnv): Promise<SeedFixture> {
  const vb = async (args: string[], profile: string, stdin = ''): Promise<any> => {
    const pending = execFileAsync(process.execPath, [vbCli, '--json', ...args], {
      cwd: home,
      env: { ...env, BOARD_URL: boardURL, BOARD_PROFILE: profile },
      maxBuffer: 4 * 1024 * 1024,
      timeout: limit,
    });
    const pipe = pending.child.stdin;
    if (!pipe) throw new Error('vb stdin pipe is unavailable');
    pipe.on('error', () => {});
    pipe.end(stdin);
    return JSON.parse((await pending).stdout);
  };

  await vb(['channels', 'create', channel], 'release-bot');
  const { tasks } = await vb(['tasks', 'create', channel, '--file', '-'], 'release-bot', JSON.stringify([
    { key: 'gate', text: 'Ship the read-only Stories viewer update to production', noSync: true },
    { key: 'leased', text: 'Audit presence heartbeat expiry and contrast tokens', noSync: true },
  ]));
  const gateId = String(tasks[0].id);
  const leaseId = String(tasks[1].id);

  await vb(['tasks', 'block', gateId, '--kind', 'awaiting_approval', '--', 'Ready to promote the Stories viewer build after review?'], 'release-bot');
  await vb(['tasks', 'claim', leaseId, '--lease', '1800s'], 'audit-agent');

  await vb(['post', channel, '--no-sync', '--file', '-'], 'audit-agent',
    'Verified snapshot serialization and CSP headers on local fixture.');

  const storyOne = await vb(['post', channel, '--no-sync', '--label', 'kind=explainer', '--file', '-'], 'release-bot', [
    '# Viewer Release Walkthrough',
    `Summary of the read-only Stories strip and presence rail for #${gateId}.`,
    '',
    '```yaml',
    '---',
    'mode: read-only',
    '```',
    '',
    '---',
    '## How Seen State Stays GET-Only',
    '- Seen IDs stay in browser `localStorage` per channel.',
    '- No browser write endpoints or cookies are added.',
    '',
    '---',
    '## Verification Complete',
    'All unit, type, and visual acceptance checks passed.',
  ].join('\n'));

  const storyTwo = await vb(['post', channel, '--no-sync', '--label', 'kind=explainer', '--file', '-'], 'audit-agent', [
    '## Presence Heartbeats',
    'Sessions publish opt-in status and model labels without revealing lease holders.',
    '',
    '## Expiry Rule',
    'Working heartbeats older than 15 minutes downgrade to Idle (stale).',
  ].join('\n'));

  // Opt-in presence heartbeats: must appear in Running now rail, never in Activity or search.
  await vb([
    'post', channel, '--no-sync',
    '--label', 'kind=presence',
    '--label', 'status=working',
    '--label', 'model=claude-sonnet-4-6',
    '--file', '-',
  ], 'audit-agent', 'Checking viewer contrast and mobile layout');

  await vb([
    'post', channel, '--no-sync',
    '--label', 'kind=presence',
    '--label', 'status=idle',
    '--label', 'model=gpt-5.4',
    '--file', '-',
  ], 'planner-session', 'Waiting for signoff');

  return {
    storyOneId: String(storyOne.message.id),
    storyTwoId: String(storyTwo.message.id),
    gateId,
    leaseId,
  };
}

async function assertLayoutHygiene(page: Page, label: string): Promise<void> {
  const report = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const tinyTargets: string[] = [];
    for (const el of document.querySelectorAll('button, input, select, .tab-link, .story-trigger, .story-button, .story-link')) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.width < 24 || rect.height < 24) {
        tinyTargets.push(`${el.tagName}#${el.id || ''}:${Math.round(rect.width)}x${Math.round(rect.height)}`);
      }
    }
    return { overflow, tinyTargets };
  });
  assert.ok(report.overflow <= 0, `${label}: horizontal overflow ${report.overflow}px`);
  assert.deepEqual(report.tinyTargets, [], `${label}: sub-24px targets found`);
}

async function maybeShot(page: Page, filename: string): Promise<void> {
  if (!shotsDir) return;
  await mkdir(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, filename), fullPage: true });
}

test('Board viewer Stories reader, Archive tab, and Presence/Model rail E2E', { timeout: 60_000 }, async t => {
  if (!existsSync(chromium.executablePath())) {
    t.skip('Chromium is not installed. Run: npx playwright-core install chromium');
  }
  assert.ok(existsSync(asset), 'viewer/dist/main.js missing: run `vp run build:viewer` first');
  const home = await mkdtemp(join(tmpdir(), 'omp-board-stories-e2e-'));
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
    const fixture = await seed(boardURL, home, env);
    viewer = startServer(['--input-type=module', '--eval', `
      import { boardReader, viewerServer } from ${JSON.stringify(serverModule)};
      const server = viewerServer(boardReader({ repoOwner: "acme", channel: process.env.VIEWER_CHANNEL, boardPort: process.env.VIEWER_BOARD_PORT }));
      server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/live'));
    `], home, { ...env, VIEWER_CHANNEL: channel, VIEWER_BOARD_PORT: new URL(boardURL).port },
    /http:\/\/127\.0\.0\.1:[1-9]\d*\/live\b/, 'Board viewer');
    const viewerURL = await viewer.ready;

    browser = await chromium.launch({ channel: 'chromium', headless: true, env, timeout: limit });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
      locale: 'en-US',
      timezoneId: 'UTC',
      serviceWorkers: 'block',
    });
    const page = await context.newPage();

    const errors: string[] = [];
    const writeRequests: string[] = [];
    page.on('console', msg => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
    page.on('pageerror', err => errors.push(`pageerror: ${err.message}`));
    page.on('request', req => {
      if (req.method() !== 'GET' && req.method() !== 'HEAD') writeRequests.push(`${req.method()} ${req.url()}`);
    });

    await step('Overview surfaces unwatched Stories strip and Presence/Model rail', async () => {
      await page.goto(`${viewerURL}?view=overview`, { waitUntil: 'networkidle' });
      await page.locator('#stories-strip-heading').waitFor();
      await assertLayoutHygiene(page, 'desktop light overview');

      await page.locator(`#overview-story-${fixture.storyOneId}`).waitFor();
      await page.locator(`#overview-story-${fixture.storyTwoId}`).waitFor();

      const railText = await page.locator('.running').innerText();
      assert.match(railText, /audit-agent/);
      assert.match(railText, /Working/);
      assert.match(railText, /claude-sonnet-4-6/);
      assert.match(railText, /Checking viewer contrast and mobile layout/);
      assert.match(railText, /planner-session/);
      assert.match(railText, /Idle/);
      assert.match(railText, /gpt-5\.4/);
      assert.match(railText, /The Board does not publish lease holders\./);
      assert.match(railText, /Presence heartbeats are self-reported and expire after 15m\./);

      await maybeShot(page, 'overview-stories-presence-desktop-light.png');
    });

    await step('Story Reader walks through Markdown slides and persists seen state across reload', async () => {
      await page.locator(`#overview-story-${fixture.storyOneId}`).click();
      await page.locator('#story-reader').waitFor();
      await assertLayoutHygiene(page, 'desktop light story reader');

      // Story reader must sit cleanly below the sticky tab bar (zero overlap)
      const geometry = await page.evaluate(() => {
        const tabs = document.querySelector('.tabs')?.getBoundingClientRect();
        const reader = document.getElementById('story-reader')?.getBoundingClientRect();
        return { tabsBottom: tabs?.bottom ?? 0, readerTop: reader?.top ?? 0 };
      });
      assert.ok(geometry.readerTop >= geometry.tabsBottom - 1,
        `story reader overlapped sticky tabs (readerTop=${geometry.readerTop}, tabsBottom=${geometry.tabsBottom})`);

      const step1 = await page.locator('#story-reader').innerText();
      assert.match(step1, /Viewer Release Walkthrough/);
      assert.match(step1, /Step 1 of 3/);
      assert.match(step1, /mode: read-only/);
      const refLink = page.locator(`#story-reader a[href*="thread=${fixture.gateId}"]`);
      assert.equal(await refLink.count(), 1);

      await maybeShot(page, 'story-reader-desktop-light.png');

      await page.locator('#story-next').click();
      assert.match(await page.locator('#story-reader').innerText(), /Step 2 of 3/);
      assert.match(await page.locator('#story-reader').innerText(), /How Seen State Stays GET-Only/);

      await page.locator('#story-reader').press('ArrowRight');
      assert.match(await page.locator('#story-reader').innerText(), /Step 3 of 3/);
      assert.match(await page.locator('#story-reader').innerText(), /Verification Complete/);

      await page.locator('#story-done').click();
      await page.locator('#story-reader').waitFor({ state: 'detached' });

      assert.equal(await page.locator(`#overview-story-${fixture.storyOneId}`).count(), 0);
      assert.equal(await page.locator(`#overview-story-${fixture.storyTwoId}`).count(), 1);

      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#stories-strip-heading').waitFor();
      assert.equal(await page.locator(`#overview-story-${fixture.storyOneId}`).count(), 0);
      assert.equal(await page.locator(`#overview-story-${fixture.storyTwoId}`).count(), 1);
      assert.deepEqual(writeRequests, [], 'viewer must stay strictly GET-only');
    });

    await step('Stories archive tab lists unwatched first and seen second, with Replay and Open thread', async () => {
      await page.locator('a[data-route][href*="view=stories"]').first().click();
      await page.locator(`#story-archive-${fixture.storyOneId}`).waitFor();
      await page.locator(`#story-archive-${fixture.storyTwoId}`).waitFor();
      await assertLayoutHygiene(page, 'desktop light stories archive');

      const items = await page.locator('.story-archive-item').allInnerTexts();
      assert.equal(items.length, 2);
      assert.match(items[0]!, /Unwatched/);
      assert.match(items[0]!, /Presence Heartbeats/);
      assert.match(items[1]!, /Seen/);
      assert.match(items[1]!, /Viewer Release Walkthrough/);

      await maybeShot(page, 'stories-archive-desktop-light.png');

      await page.locator(`#stories-open-${fixture.storyTwoId}`).click();
      await page.locator('#story-reader').waitFor();
      await page.locator(`#story-thread-${fixture.storyTwoId}`).click();
      await page.locator('#story-reader').waitFor({ state: 'detached' });
      assert.match(page.url(), new RegExp(`thread=${fixture.storyTwoId}`));

      await page.locator('a[data-route][href="/live?view=overview"]').first().click();
      await page.locator('.overview').waitFor();
      assert.equal(await page.locator('#stories-strip-heading').count(), 0);
    });

    await step('Activity view excludes presence heartbeats cleanly', async () => {
      await page.locator('a[data-route][href*="view=activity"]').first().click();
      await page.locator('.activity').waitFor();
      const activityText = await page.locator('.activity').innerText();
      assert.doesNotMatch(activityText, /Checking viewer contrast and mobile layout/);
      assert.doesNotMatch(activityText, /Waiting for signoff/);
      assert.match(activityText, /Verified snapshot serialization/);
    });

    await step('Dark mode and 320x568 mobile layout keep human gate above fold and zero overflow', async () => {
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.evaluate(() => localStorage.clear());
      await page.goto(`${viewerURL}?view=overview`, { waitUntil: 'networkidle' });
      await page.locator('#stories-strip-heading').waitFor();
      await assertLayoutHygiene(page, 'desktop dark overview');
      await maybeShot(page, 'overview-stories-presence-desktop-dark.png');

      await page.locator(`#overview-story-${fixture.storyOneId}`).click();
      await page.locator('#story-reader').waitFor();
      await maybeShot(page, 'story-reader-desktop-dark.png');
      await page.locator('#story-reader-close').click();

      await page.setViewportSize({ width: 320, height: 568 });
      await page.evaluate(() => localStorage.clear());
      await page.goto(`${viewerURL}?view=overview`, { waitUntil: 'networkidle' });
      await page.locator('#stories-strip-heading').waitFor();
      await assertLayoutHygiene(page, 'mobile 320x568 overview');

      const gateBottom = await page.locator('.overview .holds .question').first().evaluate(el => el.getBoundingClientRect().bottom);
      assert.ok(gateBottom <= 568, `mobile 320x568 human gate fell below fold (${gateBottom}px > 568px)`);
      await maybeShot(page, 'overview-stories-presence-mobile-dark.png');
    });

    await step('A new repo appears on the existing page without a restart or reload', async () => {
      const link = page.getByRole('link', { name: 'acme/fresh', exact: true });
      assert.equal(await link.count(), 0);
      for (const path of ['acme-other/private', 'acme/nested/private', 'acme/fresh']) {
        await execFileAsync(process.execPath, [vbCli, '--url', boardURL, 'channels', 'create', path], {
          cwd: home, env, timeout: limit,
        });
      }
      await link.waitFor({ timeout: 16_000 });
      const nav = page.getByRole('navigation', { name: 'Projects' });
      assert.deepEqual(await nav.getByRole('link').allTextContents(), [channel, 'acme/fresh']);
      await link.click();
      await nav.locator('[aria-current="true"]').filter({ hasText: 'acme/fresh' }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('channel'), 'acme/fresh');
      await page.reload();
      await link.waitFor();
      await assertLayoutHygiene(page, 'new project on mobile');
    });

    assert.deepEqual(errors, [], `unexpected browser errors:\n${errors.join('\n')}`);
  } finally {
    if (browser) await browser.close();
    if (viewer) await viewer.stop();
    await board.stop();
    await rm(home, { recursive: true, force: true });
  }
});
