import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const FRONTEND_DIR = path.resolve(import.meta.dirname, '..');
const MIDDLEWARE_DIR = path.resolve(FRONTEND_DIR, '..', 'middleware');
const TMP_DB = path.join(os.tmpdir(), `bitbytes_e2e_${Date.now()}.db`);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function waitForOutput(proc, match, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${match}`)), timeoutMs);
    const onData = (chunk) => {
      const text = chunk.toString();
      if (text.includes(match)) {
        clearTimeout(timer);
        proc.stdout.off('data', onData);
        resolve();
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', (c) => {
      // ignore experimental sqlite warning
      const t = c.toString();
      if (t.includes('EADDRINUSE')) {
        clearTimeout(timer);
        reject(new Error(t));
      }
    });
  });
}

async function run() {
  if (!fs.existsSync(EDGE_PATH)) {
    throw new Error(`Edge executable not found at ${EDGE_PATH}`);
  }

  const MW_PORT = await getFreePort();
  const FE_PORT = await getFreePort();
  const FE_URL = `http://127.0.0.1:${FE_PORT}`;

  // Start middleware on MW_PORT with temp SQLite DB
  const mwProc = spawn('node', ['--experimental-sqlite', 'src/server.js'], {
    cwd: MIDDLEWARE_DIR,
    env: {
      ...process.env,
      PORT: String(MW_PORT),
      DATABASE_PATH: TMP_DB,
      OPERATOR_PASSCODE: 'test-op-pass',
      OPERATOR_TOKEN_SECRET: 'test-op-secret-at-least-32-chars-long',
      USER_TOKEN_SECRET: 'test-user-secret-at-least-32-chars-long',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForOutput(mwProc, `http://localhost:${MW_PORT}`);

  // Start Vite dev server directly via node (no shell wrapper so kill() terminates cleanly)
  const viteBin = path.join(FRONTEND_DIR, 'node_modules', 'vite', 'bin', 'vite.js');
  const viteProc = spawn(
    'node',
    [viteBin, '--port', String(FE_PORT), '--host', '127.0.0.1', '--strictPort'],
    {
      cwd: FRONTEND_DIR,
      env: { ...process.env, PORT: String(FE_PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  await waitForOutput(viteProc, String(FE_PORT));

  const browser = await chromium.launch({
    executablePath: EDGE_PATH,
    headless: true,
  });

  async function attachApiProxy(context, { apiDown = false, failDelete = false } = {}) {
    await context.route('**/api/**', async (route) => {
      if (apiDown) {
        return route.abort('connectionrefused');
      }
      const req = route.request();
      const url = new URL(req.url());
      if (failDelete && url.pathname === '/api/auth/delete-account' && req.method() === 'DELETE') {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Simulated delete failure' } }),
        });
      }
      const targetUrl = `http://127.0.0.1:${MW_PORT}${url.pathname}${url.search}`;
      return route.continue({ url: targetUrl });
    });
  }

  try {
    // ---------------------------------------------------------
    // TEST 1: Guest reading with API down
    // ---------------------------------------------------------
    {
      const ctx = await browser.newContext();
      await attachApiProxy(ctx, { apiDown: true });
      const page = await ctx.newPage();

      let progressRequests = 0;
      page.on('request', (r) => {
        if (r.url().includes('/api/progress')) progressRequests++;
      });

      await page.goto(FE_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.post-card');
      // Auth modal must NOT block guests on load
      assert.strictEqual(await page.locator('.reader-auth-overlay').count(), 0, 'Guest should not see blocking auth modal');
      // Feed posts load
      assert.ok((await page.locator('.post-card').count()) > 0, 'Guest sees feed posts');
      // Streak starts at 0
      const streakText = await page.locator('.streak-count-val').textContent();
      assert.strictEqual(streakText.trim(), '0', 'New guest starts with 0 streak');

      // Like and save stay on device without triggering /api/progress
      await page.locator('.post-card .btn-like').first().click();
      await page.locator('.post-card .btn-save').first().click();
      await page.waitForTimeout(300);
      assert.strictEqual(progressRequests, 0, 'Guests send zero sync requests');

      // Deep link #p/<id> works
      const firstId = await page.evaluate(async () => {
        const res = await fetch('/feed.json');
        const data = await res.json();
        return data.posts[0].id;
      });
      await page.goto(`${FE_URL}/#p/${firstId}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.post-modal-backdrop');
      assert.strictEqual(await page.locator('.post-modal-backdrop').count(), 1, 'Deep link opens post detail modal for guest');
      await page.keyboard.press('Escape');

      // "Sign in to sync" opens modal, has NO Operator Console link, and is closable
      await page.locator('button:has-text("Sign in to sync"):visible').first().click();
      assert.strictEqual(await page.locator('.reader-auth-overlay').count(), 1, 'Auth modal opens on click');
      assert.strictEqual(await page.locator('.auth-operator-link').count(), 0, 'Operator Console link removed from reader modal');
      await page.locator('button[aria-label="Close sign-in dialog"]').click();
      assert.strictEqual(await page.locator('.reader-auth-overlay').count(), 0, 'Auth modal is closable');

      await ctx.close();
      console.log('✅ Browser E2E 1: Guest reading with API down passed');
    }

    // ---------------------------------------------------------
    // TEST 2 & 3: Two devices sync (like, save, unlike, unsave) + Offline reconnect
    // ---------------------------------------------------------
    {
      const ctx1 = await browser.newContext();
      const ctx2 = await browser.newContext();
      await attachApiProxy(ctx1);
      await attachApiProxy(ctx2);
      const p1 = await ctx1.newPage();
      const p2 = await ctx2.newPage();

      // Device 1: Sign up account_a
      await p1.goto(FE_URL, { waitUntil: 'domcontentloaded' });
      await p1.waitForSelector('.post-card');
      await p1.locator('button:has-text("Sign in to sync"):visible').first().click();
      await p1.locator('button[role="tab"]:has-text("Create Account")').click();
      await p1.fill('#auth-username', 'e2e_alice');
      await p1.fill('#auth-password', 'password12345');
      await p1.check('#auth-dpdp-consent');
      await p1.click('.auth-submit-btn');
      await p1.waitForSelector('.reader-auth-overlay', { state: 'detached' });

      // Device 1: Like and Save first post
      await p1.locator('.post-card .btn-like').first().click();
      await p1.locator('.post-card .btn-save').first().click();
      // Wait for debounced flush (2s)
      await p1.waitForTimeout(2600);

      // Device 2: Log in as e2e_alice -> should see liked & saved immediately without reload
      await p2.goto(FE_URL, { waitUntil: 'domcontentloaded' });
      await p2.waitForSelector('.post-card');
      await p2.locator('button:has-text("Sign in to sync"):visible').first().click();
      await p2.fill('#auth-username', 'e2e_alice');
      await p2.fill('#auth-password', 'password12345');
      await p2.click('.auth-submit-btn');
      await p2.waitForSelector('.reader-auth-overlay', { state: 'detached' });
      await p2.waitForTimeout(500);

      const p2Liked = await p2.locator('.post-card .btn-like').first().evaluate((el) => el.classList.contains('active'));
      const p2Saved = await p2.locator('.post-card .btn-save').first().evaluate((el) => el.classList.contains('active'));
      assert.strictEqual(p2Liked, true, 'Device 2 sees like after login without reload');
      assert.strictEqual(p2Saved, true, 'Device 2 sees save after login without reload');

      // Device 2: Unlike and Unsave -> sync -> Device 1 reloads and stays unliked/unsaved
      await p2.locator('.post-card .btn-like').first().click();
      await p2.locator('.post-card .btn-save').first().click();
      await p2.waitForTimeout(2600);

      await p1.reload({ waitUntil: 'domcontentloaded' });
      await p1.waitForSelector('.post-card');
      await p1.waitForTimeout(500);
      const p1LikedAfter = await p1.locator('.post-card .btn-like').first().evaluate((el) => el.classList.contains('active'));
      const p1SavedAfter = await p1.locator('.post-card .btn-save').first().evaluate((el) => el.classList.contains('active'));
      assert.strictEqual(p1LikedAfter, false, 'Unlike persisted across devices');
      assert.strictEqual(p1SavedAfter, false, 'Unsave persisted across devices');

      // Offline then reconnect on Device 1
      await ctx1.setOffline(true);
      await p1.locator('.post-card .btn-like').first().click();
      await p1.waitForTimeout(300);
      await ctx1.setOffline(false);
      await p1.waitForTimeout(2600);

      await p2.reload({ waitUntil: 'domcontentloaded' });
      await p2.waitForSelector('.post-card');
      await p2.waitForTimeout(500);
      const p2LikedReconnect = await p2.locator('.post-card .btn-like').first().evaluate((el) => el.classList.contains('active'));
      assert.strictEqual(p2LikedReconnect, true, 'Offline like synced on reconnect');

      // ---------------------------------------------------------
      // TEST 4: Expired access token + automatic refresh
      // ---------------------------------------------------------
      const cookies = await ctx1.cookies();
      const remainingCookies = cookies.filter((c) => c.name !== 'bitbytes_access');
      await ctx1.clearCookies();
      await ctx1.addCookies(remainingCookies);

      await p1.reload({ waitUntil: 'domcontentloaded' });
      await p1.waitForSelector('.post-card');
      await p1.waitForTimeout(600);
      // Should still be logged in (no "Sign in to sync" button) because /api/auth/refresh ran once
      assert.strictEqual(await p1.locator('button:has-text("Sign in to sync")').count(), 0, 'Expired access token refreshed automatically');

      // ---------------------------------------------------------
      // TEST 5: Failed account deletion keeps user signed in and keeps data
      // ---------------------------------------------------------
      await ctx1.unroute('**/api/**');
      await attachApiProxy(ctx1, { failDelete: true });
      await p1.locator('.rail-nav-link:has-text("Your Stats")').click();
      await p1.locator('.btn-delete-account-trigger').click();
      await p1.fill('.delete-modal-input', 'e2e_alice');
      await p1.locator('.btn-confirm-delete').click();
      await p1.waitForSelector('.delete-modal-error');
      const errText = await p1.locator('.delete-modal-error').textContent();
      assert.ok(errText.includes('Simulated delete failure'), 'Delete failure shows error message');
      assert.strictEqual(await p1.locator('.delete-modal-card').count(), 1, 'Delete modal stays open and user remains signed in');
      await p1.locator('.btn-cancel-delete').click();

      // ---------------------------------------------------------
      // TEST 6: Account A logout (theme preserved) -> Account B login (isolated)
      // ---------------------------------------------------------
      const currentThemeBeforeToggle = await p1.evaluate(() => document.documentElement.getAttribute('data-theme'));
      await p1.locator('.btn-rail-theme').click();
      const toggledTheme = await p1.evaluate(() => document.documentElement.getAttribute('data-theme'));
      assert.notStrictEqual(toggledTheme, currentThemeBeforeToggle, 'Theme toggled before logout');
      await p1.locator('.btn-logout-reader').click();
      await p1.waitForTimeout(400);
      assert.strictEqual(await p1.evaluate(() => document.documentElement.getAttribute('data-theme')), toggledTheme, 'Theme preserved after logout');
      assert.strictEqual(await p1.locator('button:has-text("Sign in to sync")').count() > 0, true, 'Logged out cleanly');

      // Sign up Account B
      await p1.locator('button:has-text("Sign in to sync"):visible').first().click();
      await p1.locator('button[role="tab"]:has-text("Create Account")').click();
      await p1.fill('#auth-username', 'e2e_bob');
      await p1.fill('#auth-password', 'password12345');
      await p1.check('#auth-dpdp-consent');
      await p1.click('.auth-submit-btn');
      await p1.waitForSelector('.reader-auth-overlay', { state: 'detached' });
      await p1.waitForTimeout(500);

      await p1.locator('.rail-nav-link:has-text("Home Feed")').click();
      const bobLiked = await p1.locator('.post-card .btn-like').first().evaluate((el) => el.classList.contains('active'));
      assert.strictEqual(bobLiked, false, 'Account B does not inherit Account A likes');

      await ctx1.close();
      await ctx2.close();
      console.log('✅ Browser E2E 2-6: Multi-device sync, offline reconnect, token refresh, failed deletion, and account separation passed');
    }
  } finally {
    await browser.close();
    mwProc.kill();
    viteProc.kill();
    try { fs.unlinkSync(TMP_DB); } catch {}
  }
}

run().catch((err) => {
  console.error('❌ Browser E2E failed:', err);
  process.exit(1);
});
